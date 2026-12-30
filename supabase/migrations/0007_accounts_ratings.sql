-- Wayfound — Sprint 6: accounts, "my trips", ratings, feedback queue, product events
-- (plan items 15, 17, 18, 19, 39). Run in the Supabase SQL editor after 0006.
--
-- Principles (plan "登录和用户数据"): store only what a feature needs; the
-- user can see and delete it; every table has row-level security.
-- Ratings and product events are written only by the server (secret key):
-- they must work without an account, and the anon key must not be able to
-- write or list them.

-- 1. My trips (item 15): owner rows already exist in `itineraries` (0001);
--    a name the user can change, kept apart from the trip content.
alter table public.itineraries add column if not exists name text;

-- 2. Ratings (item 39). One per trip per rater: `rater` is the user id when
--    signed in, else a random id the browser keeps (never an IP).
create table if not exists public.trip_ratings (
  id uuid primary key default gen_random_uuid(),
  trip_key text not null,
  rater text not null,
  user_id uuid references auth.users(id) on delete cascade,
  stars smallint not null check (stars between 1 and 5),
  reasons text[] not null default '{}',
  comment text check (char_length(comment) <= 500),
  -- "Allow this trip to help improve Wayfound (account details removed)", unticked by default.
  consent boolean not null default false,
  -- The trip as rated, kept only when consent is given (feeds item 17); never account data.
  trip_snapshot jsonb,
  -- Item 17: pending → reviewed / turned into a case / dismissed (by Chloe, with the secret key).
  review_status text not null default 'none' check (review_status in ('none', 'pending', 'reviewed', 'case', 'dismissed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (trip_key, rater)
);
create index if not exists trip_ratings_review_idx on public.trip_ratings (review_status, created_at desc);
create index if not exists trip_ratings_user_idx on public.trip_ratings (user_id);

alter table public.trip_ratings enable row level security;
drop policy if exists "owners read own ratings" on public.trip_ratings;
create policy "owners read own ratings"
  on public.trip_ratings for select
  using (user_id is not null and auth.uid() = user_id);
-- No insert / update / delete policy: only the server writes.

drop trigger if exists trip_ratings_set_updated_at on public.trip_ratings;
create trigger trip_ratings_set_updated_at
  before update on public.trip_ratings
  for each row execute function public.set_updated_at();

-- Item 17's queue: low ratings with consent.
create or replace view public.feedback_queue
  with (security_invoker = true) as
  select id, stars, reasons, comment, trip_snapshot, created_at
  from public.trip_ratings
  where review_status = 'pending'
  order by created_at;

-- 3. Product events (item 18): event name, time, a random anonymous session id.
--    No account, no IP. Kept 180 days.
create table if not exists public.product_events (
  id bigint generated always as identity primary key,
  name text not null check (name in ('generate_start', 'generate_done', 'generate_failed', 'edit', 'export', 'share', 'rate', 'return_visit')),
  session text not null check (char_length(session) <= 64),
  at timestamptz not null default now()
);
create index if not exists product_events_name_at_idx on public.product_events (name, at desc);
alter table public.product_events enable row level security;
-- No policies: server only.

create or replace function public.purge_product_events() returns void
language sql security definer set search_path = public as $$
  delete from public.product_events where at < now() - interval '180 days';
$$;
revoke all on function public.purge_product_events() from public, anon, authenticated;
