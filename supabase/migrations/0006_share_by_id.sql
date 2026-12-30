-- Wayfound — plan Sprint 4: shared trips can only be read one at a time, by id
--
-- Before: the policy "anyone can read public" (using is_public = true) let
-- anyone with the public anon key list every shared trip without knowing
-- its id; "anyone can insert public" let anyone write public rows without
-- signing in or any rate limit.
--
-- After: both are gone. Sharing and opening a shared link go through the
-- server (POST /api/share, GET /api/shared/:id), which uses the secret key,
-- reads exactly one row by id, is rate-limited, stores only the fields a
-- shared trip needs (server/shares.ts), and for Google trips stores place
-- ids only (Google terms) and fetches names and coordinates when opened.
--
-- Owners keep reading, writing and deleting their own rows ("owners can …"
-- policies from 0001 are unchanged).

drop policy if exists "anyone can read public" on public.itineraries;
drop policy if exists "anyone can insert public" on public.itineraries;
