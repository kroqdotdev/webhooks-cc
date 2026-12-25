-- 00125: stop the daily job that deletes every request older than 31 days.
--
-- cleanup_old_requests() (00001) predates plans with a longer retention: it
-- deletes by age alone, so Business and Team Business rows, sold with 90 days
-- (plan_entitlements), went at 31. 00067 replaced it with
-- cleanup_expired_requests(), which keeps each plan's own days, and
-- unscheduled the daily job by the name 00009 gave it. A job made by hand
-- under another name survives that, and production had one. So this looks for
-- the call in the job's command, not for a job name or id. The other daily
-- cleanup 00067 retired, cleanup_free_user_requests(), ignores the week a
-- downgrade keeps the old plan's days; a job calling it goes the same way.
--
-- cleanup_old_requests() is dropped, since nothing else calls it: a job that
-- comes back some other way then fails, and shows under system health,
-- instead of deleting. Only a job's owner (or a superuser) may unschedule it,
-- so a job of another role stops this file before it changes anything.
--
-- This deletes no request and brings none back. cleanup_expired_requests()
-- already covers the rows the old job took: other plans' at their own days,
-- those without an owner at 31, and anything else at the longest retention.
--
-- Every statement can be run again. Apply in autocommit mode (see AGENTS.md).

do $$
begin
  -- A database without pg_cron has no jobs.
  if to_regclass('cron.job') is not null then
    perform cron.unschedule(jobid)
       from cron.job
      where command ~* '\mcleanup_(old|free_user)_requests\M';
  end if;
end;
$$;

drop function if exists public.cleanup_old_requests();

notify pgrst, 'reload schema';
