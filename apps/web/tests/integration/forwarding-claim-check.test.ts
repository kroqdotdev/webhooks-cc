import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

/**
 * claim_email_deliveries() asks whether the queue holds anything to do before
 * it calls claim_due_email_deliveries(), the function that does the work
 * (migration 00126). A question that is too narrow would leave deliveries
 * waiting without an error, so this compares the two on the same queue
 * states, every queue of one delivery and random larger ones: same rows returned, same rows left behind.
 *
 * Everything runs in one transaction that is rolled back, where now() stands
 * still, so results can be equal to the microsecond. The transaction holds a
 * lock that keeps other writers off the queue for the few seconds it takes.
 * Needs psql on PATH and SUPABASE_DB_URL.
 */

const DB_URL = process.env.SUPABASE_DB_URL;
if (!DB_URL) throw new Error("SUPABASE_DB_URL env var required");

// Every queue of one delivery (3 destinations x 3 attempts x 3 due times x 4
// leases), then random queues.
const SINGLE = 108;
const ROUNDS = SINGLE + 80;

const COMPARE = `
set lock_timeout = '10s';
begin;
lock table public.email_deliveries in share row exclusive mode;
select setseed(:seed);

create temp table t_endpoints on commit drop as
  select gen_random_uuid() as id, n from generate_series(1, 6) n;
insert into public.endpoints (id, slug, name)
  select id, 'claimcheck' || replace(id::text, '-', ''), 'claim check' from t_endpoints;
create temp table t_request on commit drop as select gen_random_uuid() as id;
insert into public.requests (id, endpoint_id, method, path, headers, ip, size)
  select r.id, e.id, 'POST', '/', '{}', '192.0.2.10', 0 from t_request r, t_endpoints e where e.n = 1;

-- One destination per way a delivery can be treated. Endpoint 1 has a forward
-- destination that adopts deliveries without one; the others have none.
insert into public.endpoint_destinations
  (endpoint_id, position, url, secret_encrypted, enabled, http, email, format, filter,
   message_template, keep_order, delay_seconds, legacy_role)
select e.id, v.position, 'https://example.test/' || v.position, v.secret, v.enabled, v.http, v.email,
       v.format, v.filter::jsonb, v.template, v.keep_order, v.delay, v.role
  from (values
    (1, 1, '\\x01'::bytea, true,  true,  true,  null,          null, null,  false, 0,  'forward'),
    (1, 2, '\\x01'::bytea, true,  true,  true,  'json',        null, null,  true,  0,  null),
    (2, 1, '\\x01'::bytea, false, true,  true,  null,          null, null,  false, 0,  null),
    (2, 2, '\\x01'::bytea, true,  true,  false, 'as_received', null, null,  false, 30, null),
    (3, 1, '\\x01'::bytea, true,  false, true,  'json',        null, null,  false, 0,  null),
    (3, 2, null,          true,  true,  true,  'chat',        null, 'Hi',  false, 0,  null),
    (4, 1, '\\x01'::bytea, true,  true,  true,  'sheets',      null, null,  false, 0,  null),
    (4, 2, '\\x01'::bytea, true,  true,  true,  'file_drop',   null, null,  false, 0,  null),
    (5, 1, '\\x01'::bytea, true,  true,  true,  null,          '{}', null,  false, 0,  null)
  ) as v(endpoint, position, secret, enabled, http, email, format, filter, template, keep_order, delay, role)
  join t_endpoints e on e.n = v.endpoint;

create temp table t_outcome (round integer, differs text, did_work boolean, returned integer) on commit drop;

do $do$
declare
  v_round integer;
  v_rows integer;
  v_grid integer;
  v_limit integer; v_per integer; v_lease integer; v_all boolean;
  v_old jsonb; v_new jsonb;
  v_before text; v_old_state text; v_new_state text;
begin
  for v_round in 1..${ROUNDS} loop
    delete from public.email_deliveries where endpoint_id in (select id from t_endpoints);
    v_rows := case when random() < 0.4 then floor(random() * 3) else floor(random() * 80) end;
    if v_round <= ${SINGLE} then
      v_rows := 0;
      v_grid := v_round - 1;
      insert into public.email_deliveries
        (request_id, endpoint_id, destination_id, kind, attempts, next_attempt_at, locked_until)
      select (select id from t_request), e.id,
             case v_grid % 3
               when 1 then (select x.id from public.endpoint_destinations x
                             where x.endpoint_id = e.id and x.position = 1)
             end,
             'http',
             (array[0, 11, 12])[1 + v_grid / 3 % 3],
             now() + (array[-1, 0, 1])[1 + v_grid / 9 % 3] * interval '1 hour',
             now() + (array[null, -1, 0, 1])[1 + v_grid / 27] * interval '1 minute'
        -- Without a destination on an endpoint that has a forward destination
        -- to adopt it (1) or none at all (6).
        from t_endpoints e where e.n = case v_grid % 3 when 2 then 6 else 1 end;
    end if;
    insert into public.email_deliveries
      (request_id, endpoint_id, destination_id, status, kind, attempts, created_at,
       next_attempt_at, locked_until, bypass_filter)
    select (select id from t_request), e.id, d.id,
           case when r.a < 0.9 then 'pending' when r.a < 0.95 then 'failed' else 'succeeded' end,
           case when r.b < 0.5 then 'http' else 'email' end,
           (array[0, 0, 1, 5, 11, 12, 13])[1 + floor(r.c * 7)::integer],
           now() - interval '2 hours' * r.d - r.i * interval '1 microsecond',
           -- One row a round sits exactly on the boundary; more would tie.
           case when r.i = 1 and r.e < 0.2 then now()
                when r.e < 0.6 then now() - interval '1 hour' * r.f - r.i * interval '1 microsecond'
                else now() + interval '1 hour' * r.f + r.i * interval '1 microsecond' end,
           case when r.g < 0.4 then null
                when r.g < 0.65 then now() - interval '5 minutes' * r.f
                when r.g < 0.7 then now()
                else now() + interval '1 minute' end,
           r.a < 0.2
      from (select i, 1 + floor(random() * 6)::integer as n, random() as p, random() as a, random() as b,
                   random() as c, random() as d, random() as e, random() as f, random() as g
              from generate_series(1, v_rows) i) r
      join t_endpoints e on e.n = r.n
      left join lateral (
        select x.id from public.endpoint_destinations x
         where x.endpoint_id = e.id and r.p < 0.85
         order by x.position = 1 + floor(r.p * 100)::integer % 2 desc
         limit 1) d on true;

    v_limit := (array[0, 1, 3, 16, 100])[1 + floor(random() * 5)::integer];
    v_per := floor(random() * 5);
    v_lease := (array[0, 30, 60])[1 + floor(random() * 3)::integer];
    v_all := random() < 0.7;
    select md5(string_agg(d::text, '|' order by d.id)) into v_before
      from public.email_deliveries d where d.endpoint_id in (select id from t_endpoints);

    begin
      select jsonb_agg(to_jsonb(r) order by r.delivery_id) into v_old
        from public.claim_due_email_deliveries(v_limit, v_per, v_lease, v_all) r;
      select md5(string_agg(d::text, '|' order by d.id)) into v_old_state
        from public.email_deliveries d where d.endpoint_id in (select id from t_endpoints);
      raise exception using errcode = 'ZZ001';
    exception when sqlstate 'ZZ001' then null;
    end;
    begin
      select jsonb_agg(to_jsonb(r) order by r.delivery_id) into v_new
        from public.claim_email_deliveries(v_limit, v_per, v_lease, v_all) r;
      select md5(string_agg(d::text, '|' order by d.id)) into v_new_state
        from public.email_deliveries d where d.endpoint_id in (select id from t_endpoints);
      raise exception using errcode = 'ZZ001';
    exception when sqlstate 'ZZ001' then null;
    end;

    insert into t_outcome values (v_round,
      case when v_old is distinct from v_new then 'returned rows'
           when v_old_state is distinct from v_new_state then 'rows left behind' end,
      v_old_state is distinct from v_before,
      coalesce(jsonb_array_length(v_old), 0));
  end loop;
end;
$do$;

select json_build_object(
  'rounds', count(*),
  'different', coalesce(json_agg(json_build_array(round, differs)) filter (where differs is not null), '[]'),
  'idle', count(*) filter (where not did_work),
  'settledOnly', count(*) filter (where did_work and returned = 0),
  'claimed', count(*) filter (where returned > 0))
  from t_outcome;
rollback;
`;

function compare(seed: number) {
  const out = execFileSync(
    "psql",
    [DB_URL!, "-qAt", "-v", "ON_ERROR_STOP=1", "-v", `seed=${seed}`, "-f", "-"],
    { input: COMPARE, encoding: "utf8" }
  );
  return JSON.parse(out.trim().split("\n").at(-1)!) as {
    rounds: number;
    different: [number, string][];
    idle: number;
    settledOnly: number;
    claimed: number;
  };
}

describe("claim_email_deliveries", () => {
  it("does what claim_due_email_deliveries does, whatever the queue holds", () => {
    // Printed on failure, so a state that differs can be made again.
    const seed = Math.round(Math.random() * 1e6) / 1e6;
    const result = compare(seed);
    expect(result, `seed ${seed}`).toMatchObject({ rounds: ROUNDS, different: [] });
    // The states must cover all three answers, or equality says nothing.
    expect(result.idle).toBeGreaterThan(10);
    expect(result.settledOnly).toBeGreaterThan(10);
    expect(result.claimed).toBeGreaterThan(10);
  });
});
