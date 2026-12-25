-- 00127_cron_history.sql
--
-- pg_cron's run history (cron.job_run_details) kept every run for 14 days
-- (00118): about 105,000 rows, nearly all successes of jobs that run every
-- minute, and about a seventh of the whole database. What reads it needs
-- far less:
--  * ops_cron_jobs() (00118, system health in /ops): the runs of the last
--    24 hours, and each job's last run and last failure in the 14 days
--    kept;
--  * the weekly restore drill (the operations repository): the newest run.
--
-- So prune_cron_run_details() now also deletes successes older than 2 days,
-- except each job's newest 14 started runs (two weeks of a daily job).
-- Nothing changes for the rest: a started run that failed or never finished
-- is kept 14 days, and a run without a start_time (one pg_cron marked
-- 'server restarted', say) until 20,000 newer runs follow it, under 3 days
-- at 7,500 runs a day. ops_cron_jobs() answers the same before and after.
--
-- DELETES ROWS FOR GOOD: applying this file deletes nothing itself, but the
-- hourly job (minute 53, unchanged) then removes the older successes, at
-- most 20,000 a run, so a 14-day history is down to size within hours.
--
-- The deletes free space inside the file. Autovacuum hands the end of the
-- file back once the runs left there have aged out, about two weeks later.
--
-- Safe to run again. No table lock: it only replaces a function.

create or replace function public.prune_cron_run_details()
returns integer
language plpgsql
security definer set search_path = ''
as $$
declare
  deleted integer;
begin
  delete from cron.job_run_details
   where runid in (
     select r.runid
       from (select d.runid, d.status, d.start_time,
                    -- The job's newest runs that started, 1 the last. A run
                    -- without a start_time never counts as one of them.
                    row_number() over (partition by d.jobid, d.start_time is null
                                       order by d.runid desc) as newest
               from cron.job_run_details d) r
      where r.start_time < now() - interval '14 days'
         -- A run that never started goes once 20,000 newer runs follow it.
         or (r.start_time is null
             and r.runid < (select coalesce(max(x.runid), 0) - 20000 from cron.job_run_details x))
         -- Two days, not one: ops_cron_jobs() counts the last 24 hours.
         or (r.status = 'succeeded'
             and r.start_time < now() - interval '2 days'
             and r.newest > 14)
      order by r.runid
      limit 20000
   );
  get diagnostics deleted = row_count;
  return deleted;
end;
$$;

-- create or replace keeps the grants; repeated so the file stands alone.
revoke all on function public.prune_cron_run_details() from public, anon, authenticated;
grant execute on function public.prune_cron_run_details() to service_role;
