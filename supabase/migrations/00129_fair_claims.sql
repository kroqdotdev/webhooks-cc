-- ============================================================================
-- 00129: one account's hanging destinations never stop the others' forwarding
-- ============================================================================
-- A destination that does not answer holds its two sends for the 15 s
-- timeout, so an account with enough of them (ten fit on one endpoint) held
-- every send the worker makes at once, and everybody's deliveries waited.
--
-- claim_due_email_deliveries() (00074's body, renamed by 00126) now counts
-- the sends under way per account, from the leases, so over every process,
-- and gives an account no more than it leaves free of the worker's 32. An
-- account on its own gets up to 16. When several hang they share what is left
-- the same way, and an account with nothing under way may always start one.
-- Within an account the destinations with the fewest sends under way go first,
-- so one that answers gets its turn beside those that hang.
--
-- An account is the endpoint's owner. Destinations need one; an endpoint
-- without counts for itself.
--
-- The signature and the columns are unchanged, and so are the rules per
-- destination (two at a time, one with Keep order, one batch for Sheets and
-- file drops), so web releases from before and after both work.
--
-- PL/pgSQL rather than SQL, whose statements Postgres plans again on every
-- call: for the queue sizes of a normal day that was most of a claim's cost.
--
-- Runs only on the function it was written for, in one transaction, with no
-- more than a read's locks on the tables: a second run, or one before 00126 or
-- after a later migration changed the function, stops with an error and
-- changes nothing.
-- ============================================================================

begin;

do $$
begin
  -- The hash is of the body from 00074.
  if not exists (
    select 1
      from pg_catalog.pg_proc p
     where p.oid = to_regprocedure('public.claim_due_email_deliveries(integer, integer, integer, boolean)')
       and md5(p.prosrc) = '15306117e81981500b99c5b5f5f80e09'
  ) then
    raise exception 'claim_due_email_deliveries() is not the version 00129 was written for (00126 comes first)';
  end if;
end;
$$;

create or replace function public.claim_due_email_deliveries(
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
security definer set search_path = ''
as $$
#variable_conflict use_column
begin
  -- A delivery the old capture_webhook() queued while this migration ran
  -- has no destination: it belongs to the endpoint's forward destination.
  -- (Removing a destination settles what of it is waiting first, so no other
  -- pending delivery lacks one.) Goes with the forward_* columns.
  update public.email_deliveries d
     set destination_id = dest.id
    from public.endpoint_destinations dest
   where d.destination_id is null
     and d.status = 'pending'
     and dest.endpoint_id = d.endpoint_id
     and dest.legacy_role = 'forward';

  -- Backstops: a delivery whose sends keep being interrupted before a result
  -- is recorded fails instead of being claimed forever; one whose
  -- destination went, was switched off or no longer takes its kind (a
  -- capture that raced the change) is settled.
  update public.email_deliveries
     set status = 'failed',
         last_error = 'The delivery was interrupted too many times.',
         finished_at = now(),
         locked_until = null
   where status = 'pending'
     and attempts >= 12
     and (locked_until is null or locked_until <= now());

  update public.email_deliveries d
     set status = 'failed',
         last_error = case
           when dest.id is null then 'The destination was removed.'
           when not dest.enabled then 'The destination was switched off.'
           when d.kind = 'http' then 'The destination no longer takes HTTP requests.'
           else 'The destination no longer takes emails.'
         end,
         finished_at = now(),
         locked_until = null
    from public.email_deliveries pending
    left join public.endpoint_destinations dest on dest.id = pending.destination_id
   where d.id = pending.id
     and pending.status = 'pending'
     and (pending.locked_until is null or pending.locked_until <= now())
     and pending.next_attempt_at <= now()
     and (dest.id is null
          or not dest.enabled
          or not case pending.kind when 'email' then dest.email else dest.http end);

  return query
  with in_flight as (
    select d.destination_id, d.endpoint_id, count(*)::integer as n
      from public.email_deliveries d
     where d.status = 'pending'
       and d.locked_until > now()
     group by d.destination_id, d.endpoint_id
  ),
  -- The sends each account has under way. A Sheets or file drop batch leases
  -- many deliveries for one send, and Keep order never has more than one.
  held as (
    select coalesce(e.user_id, e.id) as account,
           sum(case
                 when dest.keep_order or dest.format in ('sheets', 'file_drop') then 1
                 else least(f.n, greatest(p_per_endpoint, 1))
               end) as n
      from in_flight f
      join public.endpoints e on e.id = f.endpoint_id
      left join public.endpoint_destinations dest on dest.id = f.destination_id
     group by 1
  ),
  pending as (
    select d.id, d.destination_id, d.endpoint_id, d.created_at, d.next_attempt_at, d.locked_until,
           -- Sheets and file drops go one claim at a time: that claim takes
           -- the rest of what is due in the same call
           -- (claim_destination_deliveries, claim_drop_batch).
           dest.keep_order or dest.format in ('sheets', 'file_drop') as keep_order,
           row_number() over (
             partition by d.destination_id order by d.created_at, d.id
           ) as rn_order
      from public.email_deliveries d
      join public.endpoint_destinations dest on dest.id = d.destination_id
     where d.status = 'pending'
       and d.attempts < 12
       and dest.enabled
       and case d.kind when 'email' then dest.email else dest.http end
       and (p_all
            or (dest.secret_encrypted is not null
                and coalesce(dest.format, '') not in
                    ('template', 'postmark', 'sendgrid', 'mailgun', 'cloudmailin', 'sheets',
                     'file_drop')
                and dest.filter is null
                and dest.message_template is null))
  ),
  due as (
    select p.id, p.destination_id, p.endpoint_id, p.next_attempt_at, p.keep_order, p.rn_order,
           row_number() over (
             partition by p.destination_id order by p.next_attempt_at, p.created_at
           ) as rn
      from pending p
     where p.next_attempt_at <= now()
       and (p.locked_until is null or p.locked_until <= now())
  ),
  -- What its destination has room for, numbered within its account.
  ready as (
    select d.id, d.next_attempt_at, coalesce(e.user_id, e.id) as account,
           -- Destinations with fewer sends under way first, so one that
           -- answers gets its turn beside the account's own that hang.
           row_number() over (
             partition by coalesce(e.user_id, e.id)
                 order by case when d.keep_order then 1 else d.rn + coalesce(f.n, 0) end,
                          d.next_attempt_at
           ) as rn_account
      from due d
      join public.endpoints e on e.id = d.endpoint_id
      left join in_flight f on f.destination_id = d.destination_id
     where case
             when d.keep_order then d.rn_order = 1 and coalesce(f.n, 0) = 0
             else d.rn + coalesce(f.n, 0) <= greatest(p_per_endpoint, 1)
           end
  ),
  -- The account with the fewest sends goes first; "nth" is the pick's place
  -- in this call, over all accounts.
  fair as (
    select r.id, coalesce(h.n, 0) + r.rn_account as holds, r.next_attempt_at,
           row_number() over (
             order by coalesce(h.n, 0) + r.rn_account, r.next_attempt_at
           ) as nth
      from ready r
      left join held h on h.account = r.account
  ),
  candidates as (
    select f.id
      from fair f
     -- No account holds more than is left free, except that it may always
     -- have one: alone it stops at half, two stop at a third each. 32 is the
     -- worker's CONCURRENCY (lib/forwarding/worker.ts).
     where f.holds <= greatest(
             32 - coalesce((select sum(h.n) from held h), 0) - f.nth, 1)
     order by f.nth
     limit greatest(least(p_limit, 100), 1)
  ),
  locked as (
    select d.id
      from public.email_deliveries d
     where d.id in (select c.id from candidates c)
       and d.status = 'pending'
       and (d.locked_until is null or d.locked_until <= now())
       for update skip locked
  )
  update public.email_deliveries d
     set locked_until = now() + make_interval(secs => greatest(p_lease_seconds, 5)),
         attempts = d.attempts + 1
    from public.endpoint_destinations dest, public.endpoints e
   where d.id in (select l.id from locked l)
     and dest.id = d.destination_id
     and e.id = d.endpoint_id
  returning d.id, d.request_id, d.endpoint_id, d.attempts, d.kind,
            -- The retry window counts from the first try, after any delay.
            d.created_at + make_interval(secs => dest.delay_seconds),
            dest.url, encode(dest.secret_encrypted, 'base64'), dest.format,
            encode(dest.headers_encrypted, 'base64'), dest.append_path,
            dest.retry_seconds, dest.sent_field, e.show_email_extracts, e.slug, e.name,
            dest.id, dest.name, dest.filter, dest.body_template, dest.message_template,
            e.signing_provider, d.bypass_filter, dest.throttle_seconds,
            e.email_fields, encode(dest.mailgun_key_encrypted, 'base64'),
            dest.attachments, dest.config;
end;
$$;

revoke all on function public.claim_due_email_deliveries(integer, integer, integer, boolean)
  from public, anon, authenticated;
grant execute on function public.claim_due_email_deliveries(integer, integer, integer, boolean)
  to service_role;

commit;

notify pgrst, 'reload schema';
