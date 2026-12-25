import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";

/*
 * Migration 00127: prune_cron_run_details() keeps two days of pg_cron's
 * successes, each job's newest 14 runs and 14 days of everything else, and
 * ops_cron_jobs() answers the same before and after. The cron schema is out
 * of the API's reach, so this drives psql (SUPABASE_DB_URL, psql on PATH),
 * in one transaction that is rolled back: pg_cron never sees the jobs made
 * here, and the history it has written stays.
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
  insert into cron.job_run_details (jobid, runid, status, return_message, start_time, end_time)
  select j.jobid, nextval('itest_runid'), '${status}', '${status} ' || a, now() - a, now() - a
    from cron.job j, (${ago}) x(a) where j.jobname = 'itest-${job}' order by a desc;`;
const every = (step: string, from: string, to: string) =>
  `select g * interval '1 minute' from generate_series(${from} * 1440, ${to} * 1440, ${step}) g`;

const kept = `
  select jsonb_object_agg(jobname, n) from (
    select j.jobname, count(r.runid) as n from cron.job j
      left join cron.job_run_details r using (jobid)
     where j.jobname like 'itest-%' group by 1) x;`;
const answers = (table: string) =>
  `create temp table ${table} on commit drop as select * from public.ops_cron_jobs();`;

describe.skipIf(!url)("prune_cron_run_details", () => {
  it("drops old successes, keeps what is read, and changes no answer in system health", async () => {
    const out = await psql(`
      begin;
      -- Far past pg_cron's own run ids, so its inserts meanwhile never wait.
      create temp sequence itest_runid start 1000000000000;
      delete from cron.job_run_details;
      select cron.schedule('itest-' || j, '0 0 1 1 *', 'select 1') is null
        from unnest(array['often', 'daily', 'stopped', 'expired', 'never']) j;
      ${run("stopped", "succeeded", every("30", "9.5", "10"))}
      ${run("often", "failed", "select interval '10 days'")}
      ${run("often", "running", "select interval '5 days'")}
      ${run("daily", "succeeded", every("1440", "0.5", "12.5"))}
      ${run("often", "succeeded", every("30", "0.01", "13"))}
      ${answers("before")}
      ${run("expired", "failed", "select interval '15 days'")}
      ${kept}
      select public.prune_cron_run_details();
      select public.prune_cron_run_details();
      ${kept}
      ${answers("after")}
      select count(*) from (
        (select * from before except select * from after)
        union all (select * from after except select * from before)) d;
      select last_failure_message, last_status, runs_24h, counts_partial
        from after where jobname = 'itest-often';
      rollback;`);
    const [before, deleted, again, after, changed, often] = out
      .trim()
      .split("\n")
      .filter((line) => line !== "f");
    expect(JSON.parse(before)).toEqual({
      "itest-often": 626,
      "itest-daily": 13,
      "itest-stopped": 25,
      "itest-expired": 1,
      "itest-never": 0,
    });
    // Two days of the frequent job's successes with its failure and the run
    // that never finished; every run of the daily one; the stopped one's
    // newest 14; nothing past 14 days.
    expect(JSON.parse(after)).toEqual({
      "itest-often": 98,
      "itest-daily": 13,
      "itest-stopped": 14,
      "itest-expired": 0,
      "itest-never": 0,
    });
    expect([deleted, again]).toEqual(["540", "0"]);
    expect(changed).toBe("0");
    expect(often).toBe("failed 10 days|succeeded|48|f");
  });
});
