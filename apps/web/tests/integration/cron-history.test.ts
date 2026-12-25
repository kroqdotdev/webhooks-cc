import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";

/*
 * Migration 00127: prune_cron_run_details() keeps two days of pg_cron's
 * successes, each job's newest 14 started runs and 14 days of the other
 * started runs, and ops_cron_jobs() answers the same before and after. The
 * cron schema is out of the API's reach, so this drives psql
 * (SUPABASE_DB_URL, psql on PATH).
 *
 * It runs the installed functions' own source as temporary functions over
 * temporary tables. Pruning the real history here, even rolled back, would
 * lock rows pg_cron is about to update and make its scheduler wait.
 */

const url = process.env.SUPABASE_DB_URL;

function psql(sql: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("psql", [url!, "-XqAt", "-v", "ON_ERROR_STOP=1"]);
    let out = "";
    let errors = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(errors))));
    child.stdin.end(sql);
  });
}

const run = (job: string, status: string, ago: string) => `
  insert into job_run_details (jobid, runid, status, return_message, start_time, end_time)
  select j.jobid, nextval('run_ids'), '${status}', '${status} ' || a, now() - a, now() - a
    from job j, (${ago}) x(a) where j.jobname = '${job}' order by a desc;`;
const every = (step: string, from: string, to: string) =>
  `select g * interval '1 minute' from generate_series(${from} * 1440, ${to} * 1440, ${step}) g`;

const kept = `
  select jsonb_object_agg(jobname, n) from (
    select j.jobname, count(r.runid) as n from job j
      left join job_run_details r using (jobid) group by 1) x;`;
const answers = (table: string) =>
  `create temp table ${table} on commit drop as select * from pg_temp.ops_cron_jobs();`;

describe.skipIf(!url)("prune_cron_run_details", () => {
  it("drops old successes, keeps what is read, and changes no answer in system health", async () => {
    const out = await psql(`
      begin;
      create temp table job on commit drop as
        select jobid, jobname, schedule, active from cron.job limit 0;
      create temp table job_run_details on commit drop as
        select * from cron.job_run_details limit 0;
      create temp sequence run_ids start 100000;
      do $$
      declare fn regprocedure;
      begin
        foreach fn in array array['public.prune_cron_run_details()', 'public.ops_cron_jobs()']::regprocedure[]
        loop
          execute replace(replace(pg_get_functiondef(fn),
            'FUNCTION public.', 'FUNCTION pg_temp.'), 'cron.job', 'pg_temp.job');
        end loop;
      end $$;
      insert into job
        select n, j, '0 0 1 1 *', true
          from unnest(array['often', 'daily', 'stopped', 'expired', 'unstarted', 'restarted', 'never'])
               with ordinality x(j, n);
      ${run("stopped", "succeeded", every("30", "9.5", "10"))}
      ${run("often", "failed", "select interval '10 days'")}
      ${run("often", "running", "select interval '5 days'")}
      ${run("daily", "succeeded", every("1440", "0.5", "12.5"))}
      ${run("often", "succeeded", every("30", "0.01", "13"))}
      -- Five old successes behind 14 runs that never started: those must not
      -- take the places of the newest 14.
      ${run("unstarted", "succeeded", every("1440", "3", "7"))}
      insert into job_run_details (jobid, runid, status)
        select jobid, nextval('run_ids'), 'starting' from job, generate_series(1, 14)
         where jobname = 'unstarted';
      ${answers("before")}
      ${run("expired", "failed", "select interval '15 days'")}
      -- Without a start_time, and more than 20,000 runs back.
      insert into job_run_details (jobid, runid, status, return_message)
        select jobid, 1, 'failed', 'server restarted' from job where jobname = 'restarted';
      ${kept}
      select pg_temp.prune_cron_run_details();
      select pg_temp.prune_cron_run_details();
      ${kept}
      ${answers("after")}
      select count(*) from (
        (select * from before except select * from after)
        union all (select * from after except select * from before)) d;
      select last_failure_message, last_status, runs_24h, counts_partial
        from after where jobname = 'often';
      rollback;`);
    const [before, deleted, again, after, changed, often] = out.trim().split("\n");
    expect(JSON.parse(before)).toEqual({
      often: 626,
      daily: 13,
      stopped: 25,
      expired: 1,
      unstarted: 19,
      restarted: 1,
      never: 0,
    });
    // Two days of the frequent job's successes with its failure and the run
    // that never finished; every run of the daily one; the stopped one's
    // newest 14; nothing past 14 days.
    expect(JSON.parse(after)).toEqual({
      often: 98,
      daily: 13,
      stopped: 14,
      expired: 0,
      unstarted: 19,
      restarted: 0,
      never: 0,
    });
    expect([deleted, again]).toEqual(["541", "0"]);
    expect(changed).toBe("0");
    expect(often).toBe("failed 10 days|succeeded|48|f");
  });
});
