-- ============================================================================
-- 00131: drop the functions, indexes and extension nothing uses
-- ============================================================================
-- No query, function or foreign key needs any of these. Production's scan
-- counts for the indexes in section 2 are zero, and for those in section 3
-- the planner takes the index named beside each once they are gone.
--
-- Safe to run again. Run outside a transaction (plain psql autocommit): DROP
-- INDEX CONCURRENTLY refuses to run inside one. It waits for the queries
-- under way on the table and blocks none. One that hits the lock_timeout
-- leaves its index marked invalid; running the file again drops it.
-- ============================================================================

-- 1. Functions ---------------------------------------------------------------

-- From before capture_webhook() counted by itself (since 00069).
drop function if exists public.increment_user_requests_used(uuid, integer);
drop function if exists public.increment_endpoint_request_count(uuid, integer);
-- The app decides this itself (grantActive() in lib/support/shared.ts).
drop function if exists public.support_grant_active(public.support_tickets);
-- The free plan's daily cleanup, which 00067 replaced. 00125 removes any job
-- that still calls it.
drop function if exists public.cleanup_free_user_requests();
-- Never called: the app and the triggers read the staff table themselves.
drop function if exists public.is_staff(uuid);

-- 2. Indexes no query uses ---------------------------------------------------

-- Nothing filters or sorts by the verdict. It is written after the insert, so
-- this index also made each verified capture rewrite its other index entries.
drop index concurrently if exists public.idx_requests_signature_verified;
-- The audit log is read by person, action and time, never by team.
drop index concurrently if exists public.audit_events_team;
-- Posts are read by slug, or listed by date (blog_posts_status_published_at).
drop index concurrently if exists public.blog_posts_status;
drop index concurrently if exists public.blog_posts_status_featured;
-- The log is read by account, endpoint or id.
drop index concurrently if exists public.moderation_actions_slug;
-- Only cleanup_oauth() asks for the age, in an OR that scans the table anyway.
drop index concurrently if exists public.oauth_clients_created;
-- The period jobs ask for plan <> 'free', which users_period_end serves.
drop index concurrently if exists public.users_plan_period_end;

-- 3. Indexes another one covers ----------------------------------------------

-- endpoints_expires: is_ephemeral is always true in here, so it adds nothing.
drop index concurrently if exists public.endpoints_ephemeral_expires;
-- The rest are the first column of a longer index:
-- inbound_domains_team_domain (team_id, domain)
drop index concurrently if exists public.inbound_domains_team;
-- unique (user_id, code_hash)
drop index concurrently if exists public.mfa_recovery_codes_user;
-- unique (team_id, endpoint_id)
drop index concurrently if exists public.team_endpoints_team;
-- unique (team_id, invited_email)
drop index concurrently if exists public.team_invites_team;
-- team_invites_user_status (invited_user_id, status)
drop index concurrently if exists public.team_invites_user;
-- unique (team_id, user_id)
drop index concurrently if exists public.team_members_team;

-- 4. pg_trgm -----------------------------------------------------------------

-- 00044 dropped its indexes; ILIKE does not need it. Without cascade, so an
-- index made by hand stops this instead of going with it.
drop extension if exists pg_trgm;

notify pgrst, 'reload schema';
