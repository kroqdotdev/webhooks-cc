-- ============================================================================
-- 00132: drop agent_claims, the v0.1 email-code registration
-- ============================================================================
-- ORDER: apply this only once web 0.86.9 or newer, the first without that
-- flow, is live on every container. An older one still reads and writes the
-- table, and would answer such a registration with an error. Rolling the web
-- back past that release brings the flow back without its table.
--
-- DELETES DATA FOR GOOD: the claims still in the table. The keys they led to
-- are rows in api_keys and stay. Registrations of today's flow are in
-- agent_registrations, which this does not touch.
--
-- cleanup_expired_agent_claims() (00029) also deleted expired rows of
-- agent_idjag_jti, the store that keeps an ID-JAG from being used twice. That
-- goes on, every 10 minutes as before, as a job of its own. It deleted the
-- ownerless keys of expired anonymous claims as well, but no release tagged
-- web-v* makes such a claim.
--
-- LOCKS: dropping the table briefly locks users and api_keys too, which its
-- foreign keys point at. Every capture waits behind those locks, so this
-- gives up after a second per lock rather than the usual five. It is one
-- transaction: after a timeout nothing has changed. Safe to run again.
-- ============================================================================

begin;
set local lock_timeout = '1s';

select cron.unschedule(jobid) from cron.job
 where jobname = 'cleanup-expired-agent-claims-every-10-minutes';
select cron.schedule(
  'cleanup-agent-idjag-jti',
  '*/10 * * * *',
  'delete from public.agent_idjag_jti where expires_at <= now();'
);

drop function if exists public.cleanup_expired_agent_claims();
drop function if exists public.increment_agent_claim_attempts(uuid);
drop table if exists public.agent_claims;

commit;

notify pgrst, 'reload schema';
