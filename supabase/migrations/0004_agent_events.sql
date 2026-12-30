-- Wayfound — optimization plan item 1 (event log) + item 8 (call/result pairing)
--
-- Every generation / replan / photo identification is one row in agent_runs,
-- and everything the model saw or did during it is an ordered, append-only
-- list of rows in agent_events. The model's input must be rebuildable from
-- these rows alone, so a run can be replayed, resumed and evaluated.
--
-- Writes come only from the server, with the service-role key (which bypasses
-- RLS). Signed-in users can read the events of their own runs; anonymous runs
-- have user_id null and are readable by nobody but the server.
--
-- Privacy: images are stored as a hash in payload, never the bytes; no IP is
-- stored; deleting the account deletes its runs and events (cascade); runs
-- expire after 30 days by default (expires_at), a null expires_at keeps a run
-- (meant for runs kept as eval material).

create table if not exists public.agent_runs (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('generate', 'replan', 'parse_edit', 'identify_photo', 'extract_preferences', 'clarify')),
  user_id uuid references auth.users(id) on delete cascade,
  -- Which server configuration produced it (item 3): online / demo / eval.
  config text not null default 'online' check (config in ('online', 'demo', 'eval')),
  destination text,
  status text not null default 'running' check (status in ('running', 'ok', 'error', 'cancelled')),
  -- A replay or a resumed run points at the run it came from.
  parent_run_id uuid references public.agent_runs(id) on delete set null,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  expires_at timestamptz default (now() + interval '30 days')
);

create index if not exists agent_runs_user_idx on public.agent_runs (user_id, created_at desc);
create index if not exists agent_runs_expires_idx on public.agent_runs (expires_at) where expires_at is not null;

create table if not exists public.agent_events (
  run_id uuid not null references public.agent_runs(id) on delete cascade,
  seq integer not null check (seq >= 0),
  type text not null check (type in (
    'user_input',        -- form fields / edit message / photo hash
    'model_request',     -- the messages added since the previous request, tools, params
    'model_response',    -- text and tool calls as returned
    'tool_call',         -- one per call, tool_call_id set
    'tool_result',       -- the result the model was shown, tool_call_id set
    'tool_cancelled',    -- the call was abandoned (user edited mid-run, timeout)
    'validation',        -- a validation pass and its issues
    'itinerary_change',  -- a change applied to the itinerary
    'error',
    'final_output'
  )),
  at timestamptz not null default now(),
  payload jsonb not null default '{}'::jsonb,
  tool_call_id text,
  prompt_tokens integer,
  cached_prompt_tokens integer,
  completion_tokens integer,
  duration_ms integer,
  cost_usd numeric(12, 6),
  primary key (run_id, seq),
  check ((type in ('tool_call', 'tool_result', 'tool_cancelled')) = (tool_call_id is not null))
);

-- Item 8: a tool call has at most one outcome — a result or a cancellation,
-- never both, never two. A result arriving after a cancellation is refused here.
create unique index if not exists agent_events_one_outcome_per_call
  on public.agent_events (run_id, tool_call_id)
  where type in ('tool_result', 'tool_cancelled');

create unique index if not exists agent_events_one_call_per_id
  on public.agent_events (run_id, tool_call_id)
  where type = 'tool_call';

-- Append-only: rows can be added and deleted (expiry, account deletion), never changed.
create or replace function public.agent_events_no_update()
returns trigger language plpgsql as $$
begin
  raise exception 'agent_events is append-only';
end;
$$;

drop trigger if exists agent_events_append_only on public.agent_events;
create trigger agent_events_append_only
  before update on public.agent_events
  for each row execute function public.agent_events_no_update();

alter table public.agent_runs enable row level security;
alter table public.agent_events enable row level security;

drop policy if exists "owners can read own runs" on public.agent_runs;
create policy "owners can read own runs"
  on public.agent_runs for select
  using (user_id is not null and auth.uid() = user_id);

drop policy if exists "owners can read own run events" on public.agent_events;
create policy "owners can read own run events"
  on public.agent_events for select
  using (exists (
    select 1 from public.agent_runs r
    where r.id = agent_events.run_id and r.user_id is not null and r.user_id = auth.uid()
  ));
-- No insert/update/delete policies: only the server (service role) writes.

-- Retention: delete expired runs (their events go with them).
create or replace function public.purge_expired_agent_runs()
returns integer language sql security definer set search_path = public as $$
  with gone as (
    delete from public.agent_runs where expires_at is not null and expires_at < now() returning 1
  )
  select count(*)::integer from gone;
$$;

revoke all on function public.purge_expired_agent_runs() from public, anon, authenticated;

-- Run the purge daily at 03:00 UTC if pg_cron is enabled
-- (Dashboard → Database → Extensions → pg_cron). Without it, the server
-- calls purge_expired_agent_runs() itself.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'purge-expired-agent-runs';
    perform cron.schedule('purge-expired-agent-runs', '0 3 * * *', 'select public.purge_expired_agent_runs()');
  end if;
end;
$$;
