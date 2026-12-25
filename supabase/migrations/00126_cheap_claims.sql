-- ============================================================================
-- 00126: an empty forwarding queue costs almost nothing to poll
-- ============================================================================
-- The forwarding worker calls claim_email_deliveries() about once a second,
-- and nearly every call finds nothing to do. The function is LANGUAGE sql,
-- whose statements Postgres plans again on every call, and planning its four
-- statements is most of what an empty poll costs.
--
-- The function keeps its body, word for word, under a new name,
-- claim_due_email_deliveries(). claim_email_deliveries() becomes a PL/pgSQL
-- function that asks one question first, with a plan the connection keeps,
-- and calls the old one only when the answer is yes.
--
-- The question must be yes whenever any of the four statements would touch a
-- row, not only when a delivery is due:
--   1. a pending delivery without a destination gets one, due or not;
--   2. one tried 12 times whose lease is over fails, due or not;
--   3. one that is due, its lease over, may be settled as undeliverable;
--   4. one that is due, its lease over, may be claimed.
-- "Lease over" includes a lease that ran out (locked_until in the past),
-- which is how a delivery whose worker died comes back. When a condition in
-- claim_due_email_deliveries() widens, widen the question with it. When its
-- columns change, change those of both functions: with different columns an
-- empty poll still works, and every poll that finds work fails.
--
-- The swap is one transaction, so no poll finds the function missing. It
-- takes no table locks. It runs only on the function it was written for, so
-- running it twice, or after a later migration changed the function, stops
-- with an error and changes nothing.
-- ============================================================================

begin;

do $$
begin
  if to_regprocedure('public.claim_due_email_deliveries(integer, integer, integer, boolean)') is not null then
    raise exception '00126 is already applied';
  end if;
  -- The hash is of the body from 00074.
  if not exists (
    select 1
      from pg_catalog.pg_proc p
     where p.oid = to_regprocedure('public.claim_email_deliveries(integer, integer, integer, boolean)')
       and md5(p.prosrc) = '15306117e81981500b99c5b5f5f80e09'
  ) then
    raise exception 'claim_email_deliveries() is not the version 00126 was written for';
  end if;
  alter function public.claim_email_deliveries(integer, integer, integer, boolean)
    rename to claim_due_email_deliveries;
end;
$$;

create function public.claim_email_deliveries(
  p_limit         integer default 16,
  p_per_endpoint  integer default 2,
  p_lease_seconds integer default 60,
  p_all           boolean default false
)
returns table (
  delivery_id               uuid,
  request_id                uuid,
  endpoint_id               uuid,
  attempt                   integer,
  kind                      text,
  queued_at                 timestamptz,
  forward_url               text,
  forward_secret_encrypted  text,
  forward_format            text,
  forward_headers_encrypted text,
  forward_append_path       boolean,
  forward_retry_seconds     integer,
  forward_sent_field        text,
  show_email_extracts       boolean,
  endpoint_slug             text,
  endpoint_name             text,
  destination_id            uuid,
  destination_name          text,
  destination_filter        jsonb,
  body_template             jsonb,
  message_template          text,
  signing_provider          text,
  bypass_filter             boolean,
  throttle_seconds          integer,
  email_fields              jsonb,
  mailgun_key_encrypted     text,
  attachments               text,
  destination_config        jsonb
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- The order is what keeps this on the index of pending deliveries
  -- (email_deliveries_due): with exists(), statistics gathered during a burst
  -- say nearly every row matches, and the planner reads the whole table until
  -- the next analyze.
  perform 1
     from public.email_deliveries d
    where d.status = 'pending'
      and (d.destination_id is null
           or ((d.locked_until is null or d.locked_until <= now())
               and (d.next_attempt_at <= now() or d.attempts >= 12)))
    order by d.next_attempt_at
    limit 1;
  if found then
    return query
    select *
      from public.claim_due_email_deliveries(p_limit, p_per_endpoint, p_lease_seconds, p_all);
  end if;
end;
$$;

revoke all on function public.claim_email_deliveries(integer, integer, integer, boolean)
  from public, anon, authenticated;
grant execute on function public.claim_email_deliveries(integer, integer, integer, boolean)
  to service_role;

commit;

notify pgrst, 'reload schema';
