import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

/**
 * Migration 00125: no scheduled job may delete a request its plan still keeps.
 * A daily job that deleted by age alone took Business and Team Business rows
 * at 31 days instead of 90, while cleanup_expired_requests() was right and
 * tested. So this runs what pg_cron has scheduled in the database, not a
 * function by name.
 *
 * Everything happens in one transaction that is rolled back, rows and jobs
 * included. Needs psql on PATH and SUPABASE_DB_URL, connecting as a role that
 * sees the jobs (pg_cron shows a role only its own).
 */

const DB_URL = process.env.SUPABASE_DB_URL;
if (!DB_URL) throw new Error("SUPABASE_DB_URL env var required");

/** Ages in days of the rows seeded for each kind of account, and those its retention keeps. */
const AGES = [5, 30, 32, 89, 91];
const KEPT: Record<string, number[]> = {
  free: [5],
  pro: [5, 30],
  business: [5, 30, 32, 89],
  // Billed to the team, whatever the plan of the endpoint's owner.
  team: [5, 30],
  team_business: [5, 30, 32, 89],
  // Business to Free: the old plan's days for a week, then Free's.
  downgraded: [5, 30, 32, 89],
  downgraded_long_ago: [5],
  guest: [5, 30],
  sandbox: [5, 30],
};

const SEED = `
create function pg_temp.seed(p_kind text, p_plan text, p_team boolean default null)
returns void language plpgsql as $$
declare
  v_user uuid;
  v_team uuid;
  v_agent uuid;
  v_endpoint uuid;
begin
  if p_plan is not null then
    v_user := gen_random_uuid();
    insert into auth.users (id, email, instance_id, aud, role)
    values (v_user, 'retention-jobs-' || v_user || '@webhooks-test.local',
            '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated');
    update public.users set plan = p_plan where id = v_user;
  end if;
  if p_team is not null then
    insert into public.teams (name, created_by, business)
    values ('Retention jobs', v_user, p_team) returning id into v_team;
  end if;
  if p_kind = 'sandbox' then
    insert into public.agent_registrations (kind, expires_at)
    values ('anonymous', now() + interval '1 day') returning id into v_agent;
  end if;
  insert into public.endpoints (slug, user_id, agent_registration_id, is_ephemeral, expires_at)
  values (left('rj' || replace(gen_random_uuid()::text, '-', ''), 20), v_user, v_agent,
          v_user is null, case when v_user is null then now() + interval '1 day' end)
  returning id into v_endpoint;
  if p_kind like 'downgraded%' then
    update public.users set plan = 'free' where id = v_user;
  end if;
  if p_kind = 'downgraded_long_ago' then
    update public.users set retention_floor_until = now() - interval '1 minute' where id = v_user;
  end if;
  with made as (
    insert into public.requests (endpoint_id, user_id, team_id, method, path, ip, received_at)
    select v_endpoint, v_user, v_team, 'POST', '/' || age, '127.0.0.1',
           now() - make_interval(days => age)
      from unnest(array[${AGES.join(",")}]) age
    returning id, path)
  insert into seeded select p_kind, substr(path, 2)::integer, id from made;
end;
$$;
create temp table seeded (kind text, age integer, id uuid);
select pg_temp.seed('free', 'free');
select pg_temp.seed('pro', 'pro');
select pg_temp.seed('business', 'business');
select pg_temp.seed('team', 'pro', false);
select pg_temp.seed('team_business', 'free', true);
select pg_temp.seed('downgraded', 'business');
select pg_temp.seed('downgraded_long_ago', 'business');
select pg_temp.seed('guest', null);
select pg_temp.seed('sandbox', null);
`;

/**
 * Runs, one after the other, every active job that deletes from requests, in
 * its command or in a function the command calls, and lists what is left.
 */
const RUN_JOBS = `
create temp table ran (jobname text);
do $$
declare
  v_job record;
  v_deletes constant text := 'delete\\s+from\\s+(only\\s+)?(public\\.)?requests\\M';
begin
  for v_job in
    select j.jobname, j.command
      from cron.job j
     where j.active
       and (j.command ~* v_deletes
            or exists (select 1 from pg_proc p
                        where p.pronamespace = 'public'::regnamespace
                          and j.command ~* ('\\m' || p.proname || '\\s*\\(')
                          and p.prosrc ~* v_deletes))
     order by j.jobid
  loop
    execute v_job.command;
    insert into ran values (v_job.jobname);
  end loop;
end;
$$;
select json_build_object(
  'ran', (select json_agg(jobname) from ran),
  'kept', (select json_object_agg(kind, ages) from (
     select s.kind, coalesce(json_agg(s.age order by s.age) filter (where r.id is not null), '[]') ages
       from seeded s left join public.requests r on r.id = s.id
      group by s.kind) k));
`;

/** Runs SQL in a transaction that is rolled back, and parses its last line. */
function rolledBack(sql: string) {
  const out = execFileSync("psql", [DB_URL!, "-qAt", "-v", "ON_ERROR_STOP=1"], {
    input: `begin;
set local client_min_messages = error;
set local lock_timeout = '10s';
${sql}
rollback;`,
    encoding: "utf8",
  });
  return JSON.parse(out.trim().split("\n").at(-1)!);
}

function runJobs(schedule = ""): { ran: string[]; kept: Record<string, number[]> } {
  return rolledBack(`${schedule}${SEED}${RUN_JOBS}`);
}

describe("scheduled jobs and retention", () => {
  it("keep each plan's days, and leave nothing past them", () => {
    const { ran, kept } = runJobs();
    expect(ran).toContain("cleanup-expired-requests");
    expect(kept).toEqual(KEPT);
  });

  it("would show a job that deletes by age alone", () => {
    const { ran, kept } = runJobs(`
create function public.retention_jobs_test_cleanup() returns void language sql as $$
  delete from public.requests where received_at < now() - interval '31 days'
$$;
select cron.schedule('retention-jobs-test', '0 0 1 1 *', 'SELECT public.retention_jobs_test_cleanup();');`);
    expect(ran).toContain("retention-jobs-test");
    expect(kept.business).toEqual([5, 30]);
    expect(kept.team_business).toEqual([5, 30]);
  });
});

describe("the job that deletes old abuse reports", () => {
  it("keeps one for its own suspension, not for another one of the account", () => {
    const kept = rolledBack(`
create temp table report as
  select gen_random_uuid() id, gen_random_uuid() user_id, made_by
    from unnest(array['this report', 'staff']) made_by;
insert into auth.users (id, email, instance_id, aud, role)
  select user_id, 'report-job-' || user_id || '@webhooks-test.local',
         '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated' from report;
insert into public.abuse_reports
    (id, source, kind, target, url, slug, user_id, details, good_faith, status, created_at, acted_at, resolved_at)
  select id, 'staff', 'phishing', 'endpoint', 'https://example.com', 'report-job', user_id, 'A test.',
         true, 'resolved', now() - interval '366 days', now() - interval '366 days', now() - interval '365 days'
    from report;
update public.users set suspended_at = now() where id in (select user_id from report);
insert into public.account_suspensions (user_id, category, report_id)
  select user_id, 'phishing', case made_by when 'this report' then id end from report;
do $$ begin
  execute (select command from cron.job where jobname = 'tunnel-reports-cleanup');
end $$;
select json_agg(made_by) from report join public.abuse_reports using (id);`);
    expect(kept).toEqual(["this report"]);
  });
});
