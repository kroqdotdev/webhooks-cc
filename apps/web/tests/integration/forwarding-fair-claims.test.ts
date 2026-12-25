import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { CONCURRENCY } from "@/lib/forwarding/worker";

/**
 * How claim_due_email_deliveries() shares the worker's slots between accounts
 * (migration 00129): an account never holds more than it leaves free, so one
 * whose destinations all hang cannot hold up the others.
 *
 * Each case fills the queue and claims eight at a time, as the worker does,
 * until nothing more comes, in a transaction that is rolled back. Whatever
 * else the queue holds is put aside in it, and a lock keeps other writers off
 * for the moment it takes. Needs psql on PATH and SUPABASE_DB_URL.
 */

const DB_URL = process.env.SUPABASE_DB_URL;
if (!DB_URL) throw new Error("SUPABASE_DB_URL env var required");

const SETUP = `
set lock_timeout = '10s';
begin;
lock table public.email_deliveries in share row exclusive mode;
update public.email_deliveries set status = 'failed' where status = 'pending';

create function pg_temp.account(p_n integer) returns uuid language sql immutable as
  $f$ select md5('fair-claims-account-' || p_n)::uuid $f$;

-- Accounts p_from to p_to, each with p_destinations destinations (ten to an
-- endpoint) and p_due deliveries due on each.
create function pg_temp.fill(
  p_from integer, p_to integer, p_destinations integer, p_due integer, p_format text default null
) returns void language plpgsql as $f$
begin
  insert into auth.users (id, email, aud, role, created_at, updated_at)
    select pg_temp.account(a), 'fair-claims-' || a || '@webhooks-test.local',
           'authenticated', 'authenticated', now(), now()
      from generate_series(p_from, p_to) a
    on conflict do nothing;
  insert into public.users (id, email)
    select pg_temp.account(a), 'fair-claims-' || a || '@webhooks-test.local'
      from generate_series(p_from, p_to) a
    on conflict do nothing;
  with e as (
    insert into public.endpoints (id, slug, user_id)
      select id, 'fair' || replace(id::text, '-', ''), pg_temp.account(a)
        from (select a, gen_random_uuid() as id
                from generate_series(p_from, p_to) a,
                     generate_series(1, (p_destinations + 9) / 10)) x
    returning id, user_id
  ), d as (
    insert into public.endpoint_destinations (endpoint_id, position, url, secret_encrypted, format)
      select id, position, 'https://example.test/' || position, '\\x01', p_format
        from (select e.id, position,
                     row_number() over (partition by e.user_id order by e.id, position) as nth
                from e, generate_series(1, 10) position) x
       where nth <= p_destinations
    returning id, endpoint_id
  )
  insert into public.email_deliveries
    (request_id, endpoint_id, destination_id, kind, created_at, next_attempt_at)
    select md5('fair-claims-request')::uuid, d.endpoint_id, d.id, 'http',
           now() - interval '1 hour' + i * interval '1 ms',
           now() - interval '1 hour' + i * interval '1 ms'
      from d, generate_series(1, p_due) i;
end $f$;

create function pg_temp.held(p_account integer) returns integer language sql as $f$
  select count(*)::integer from public.email_deliveries d
    join public.endpoints e on e.id = d.endpoint_id
   where d.status = 'pending' and d.locked_until > now() and e.user_id = pg_temp.account(p_account)
$f$;

-- Claims eight at a time until nothing more comes; how many came in all.
create function pg_temp.claim_all() returns integer language plpgsql as $f$
declare v_all integer := 0; v_got integer;
begin
  loop
    select count(*) into v_got from public.claim_email_deliveries(8, 2, 60, true);
    exit when v_got = 0;
    v_all := v_all + v_got;
  end loop;
  return v_all;
end $f$;

-- The request the deliveries are of.
insert into public.endpoints (id, slug) values (md5('fair-claims-endpoint')::uuid, 'fairclaimsrequest');
insert into public.requests (id, endpoint_id, method, path, headers, ip, size)
  values (md5('fair-claims-request')::uuid, md5('fair-claims-endpoint')::uuid, 'POST', '/', '{}', '192.0.2.10', 0);
`;

/** Runs one case; the numbers its `select`s print, in order. */
function claims(body: string): number[] {
  const run = spawnSync("psql", [DB_URL!, "-qAt", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
    input: `${SETUP}\n${body}\nrollback;`,
    encoding: "utf8",
  });
  // Not the command itself: its address holds the password.
  if (run.status !== 0) throw new Error(`psql failed: ${run.stderr || run.error?.message}`);
  return run.stdout
    .split("\n")
    .filter((line) => /^\d+$/.test(line))
    .map(Number);
}

describe("claim_due_email_deliveries, between accounts", () => {
  it("leaves an account half the slots, and the other half to everyone else", () => {
    const [first, again, other] = claims(`
      select pg_temp.fill(1, 1, 60, 3);
      select pg_temp.claim_all();
      select pg_temp.claim_all();
      select pg_temp.fill(2, 2, 1, 1);
      select pg_temp.claim_all();`);
    expect(first).toBe(CONCURRENCY / 2);
    expect(again).toBe(0);
    expect(other).toBe(1);
  });

  it("keeps slots free while ten accounts hang, whoever was first", () => {
    const [taken, most, other] = claims(`
      select pg_temp.fill(1, 10, 16, 3);
      -- The first account's deliveries are the oldest, then the second's.
      update public.email_deliveries d set next_attempt_at = now() - interval '1 day' + a * interval '1 hour'
        from public.endpoints e, generate_series(1, 10) a
       where e.id = d.endpoint_id and e.user_id = pg_temp.account(a) and d.status = 'pending';
      select pg_temp.claim_all();
      select max(pg_temp.held(a)) from generate_series(1, 10) a;
      select pg_temp.fill(11, 11, 1, 1);
      select pg_temp.claim_all();`);
    // As many are free as any of them holds.
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(CONCURRENCY - taken!);
    expect(other).toBe(1);
  });

  it("always lets an account start one, even past the last slot", () => {
    const [taken] = claims(`
      select pg_temp.fill(1, ${CONCURRENCY + 6}, 3, 1);
      select pg_temp.claim_all();`);
    expect(taken).toBeGreaterThanOrEqual(CONCURRENCY + 6);
  });

  it("gives an account's own destination its turn beside those that hang", () => {
    const [taken, next] = claims(`
      select pg_temp.fill(1, 1, ${CONCURRENCY / 4}, 10);
      select pg_temp.claim_all();
      create temp table hanging as select id from public.endpoint_destinations d
        where exists (select from public.email_deliveries e where e.destination_id = d.id and e.status = 'pending');
      -- One that was never slow, its delivery the newest of all.
      select pg_temp.fill(1, 1, 1, 1);
      update public.email_deliveries set next_attempt_at = now() where destination_id not in (select id from hanging) and status = 'pending';
      -- A send to one that hangs ends.
      update public.email_deliveries set status = 'failed', locked_until = null
       where id = (select id from public.email_deliveries where locked_until > now() limit 1);
      select count(*) from public.claim_email_deliveries(8, 2, 60, true) c
       where c.destination_id not in (select id from hanging);`);
    expect(taken).toBe(CONCURRENCY / 2);
    expect(next).toBe(1);
  });

  it("counts a Sheets batch as one send, however many deliveries it holds", () => {
    const [taken] = claims(`
      select pg_temp.fill(1, 1, 1, 50, 'sheets');
      update public.email_deliveries set locked_until = now() + interval '3 minutes', attempts = 1
       where status = 'pending';
      select pg_temp.fill(1, 1, 60, 3);
      select pg_temp.claim_all();`);
    expect(taken).toBe(CONCURRENCY / 2 - 1);
  });

  it("gives the slots back when leases run out", () => {
    const [first, again] = claims(`
      select pg_temp.fill(1, 1, 60, 3);
      select pg_temp.claim_all();
      update public.email_deliveries set locked_until = now() where locked_until > now();
      select pg_temp.claim_all();`);
    expect(again).toBe(first);
  });
});
