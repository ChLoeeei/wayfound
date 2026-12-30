-- Wayfound — optimization plan item 9: multi-level budgets and rate limits in the database
--
-- Counters used to live in the server's memory (a restart reset the day, and
-- a second instance would have counted separately). They now live here:
--
--   usage_counters  one row per (scope, subject, period, metric):
--                   scope   'client' (a visitor) | 'user' (signed in, later) | 'site' | 'provider'
--                   subject the visitor key (a keyed hash of the IP, never the IP itself),
--                           a user id, 'all' for the site, or a provider name
--                   period  'day:2026-12-30' or 'month:2026-12' (UTC)
--                   metric  'units' for request costs; provider billing items
--                           such as 'google:places_text_search' (plan item 41)
--   consume_usage() checks every requested increment against its cap and
--                   applies all of them, or none, in one transaction
--   run_locks       one generation per visitor at a time
--
-- Only the server writes (service-role key). RLS is on with no policies, and
-- the functions are not callable by anon / authenticated.

create table if not exists public.usage_counters (
  scope text not null check (scope in ('client', 'user', 'site', 'provider')),
  subject text not null,
  period text not null check (period ~ '^(day:\d{4}-\d{2}-\d{2}|month:\d{4}-\d{2})$'),
  metric text not null,
  count bigint not null default 0 check (count >= 0),
  updated_at timestamptz not null default now(),
  primary key (scope, subject, period, metric)
);

alter table public.usage_counters enable row level security;

-- p_items: [{ "scope", "subject", "period", "metric", "amount", "cap" }, ...]
-- cap null or 0 = no cap. Returns { "ok": true, "counts": [...] } or
-- { "ok": false, "scope", "subject", "period", "metric", "cap", "count" } for
-- the first increment that would exceed its cap (nothing is applied then).
create or replace function public.consume_usage(p_items jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  it jsonb;
  cur bigint;
  counts jsonb := '[]'::jsonb;
begin
  -- Lock every row first, in a fixed order, so concurrent calls cannot deadlock.
  for it in select value from jsonb_array_elements(p_items) order by value->>'scope', value->>'subject', value->>'period', value->>'metric' loop
    insert into usage_counters (scope, subject, period, metric)
    values (it->>'scope', it->>'subject', it->>'period', it->>'metric')
    on conflict do nothing;
    perform 1 from usage_counters
      where scope = it->>'scope' and subject = it->>'subject' and period = it->>'period' and metric = it->>'metric'
      for update;
  end loop;

  for it in select value from jsonb_array_elements(p_items) loop
    select count into cur from usage_counters
      where scope = it->>'scope' and subject = it->>'subject' and period = it->>'period' and metric = it->>'metric';
    if coalesce((it->>'cap')::bigint, 0) > 0 and cur + (it->>'amount')::bigint > (it->>'cap')::bigint then
      return jsonb_build_object('ok', false, 'scope', it->>'scope', 'subject', it->>'subject', 'period', it->>'period',
                                'metric', it->>'metric', 'cap', (it->>'cap')::bigint, 'count', cur);
    end if;
  end loop;

  for it in select value from jsonb_array_elements(p_items) loop
    update usage_counters set count = count + (it->>'amount')::bigint, updated_at = now()
      where scope = it->>'scope' and subject = it->>'subject' and period = it->>'period' and metric = it->>'metric'
      returning count into cur;
    counts := counts || jsonb_build_object('scope', it->>'scope', 'period', it->>'period', 'metric', it->>'metric', 'count', cur);
  end loop;
  return jsonb_build_object('ok', true, 'counts', counts);
end;
$$;

create table if not exists public.run_locks (
  subject text primary key,
  run_id uuid not null,
  acquired_at timestamptz not null default now(),
  expires_at timestamptz not null
);

alter table public.run_locks enable row level security;

-- Takes the lock for p_subject unless someone else holds an unexpired one.
create or replace function public.acquire_run_lock(p_subject text, p_run_id uuid, p_ttl_seconds integer)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  got uuid;
begin
  insert into run_locks (subject, run_id, expires_at)
  values (p_subject, p_run_id, now() + make_interval(secs => p_ttl_seconds))
  on conflict (subject) do update
    set run_id = excluded.run_id, acquired_at = now(), expires_at = excluded.expires_at
    where run_locks.expires_at < now() or run_locks.run_id = excluded.run_id
  returning run_id into got;
  return coalesce(got = p_run_id, false);
end;
$$;

create or replace function public.release_run_lock(p_subject text, p_run_id uuid)
returns void language sql security definer set search_path = public as $$
  delete from run_locks where subject = p_subject and run_id = p_run_id;
$$;

revoke all on function public.consume_usage(jsonb) from public, anon, authenticated;
revoke all on function public.acquire_run_lock(text, uuid, integer) from public, anon, authenticated;
revoke all on function public.release_run_lock(text, uuid) from public, anon, authenticated;

-- Old counters: daily rows after 40 days, monthly rows after 400 days; stale locks.
create or replace function public.purge_old_usage()
returns integer language sql security definer set search_path = public as $$
  with gone as (
    delete from usage_counters
    where (period like 'day:%' and to_date(substr(period, 5), 'YYYY-MM-DD') < current_date - 40)
       or (period like 'month:%' and to_date(substr(period, 7) || '-01', 'YYYY-MM-DD') < current_date - 400)
    returning 1
  ), locks as (
    delete from run_locks where expires_at < now() - interval '1 hour' returning 1
  )
  select (select count(*) from gone)::integer + (select count(*) from locks)::integer;
$$;

revoke all on function public.purge_old_usage() from public, anon, authenticated;
