-- ============================================================================
-- 00134: drop the forward_* columns and notification_url from endpoints
-- ============================================================================
-- Since 00063 an endpoint sends to rows of endpoint_destinations, and nothing
-- reads or writes these columns. Goes too: queue_capture_delivery(), which
-- read them and which nothing calls, and
-- settle_deliveries_when_forwarding_off(), whose trigger 00063 dropped.
--
-- ORDER: web 0.44.0 or newer must be live on every container. It came with
-- 00063 and was the first to leave the columns alone, so no release tagged
-- web-v* needs them. The API fields (forwardUrl, notificationUrl) stay: they
-- are kept in the destinations with a legacy_role.
--
-- DELETES DATA FOR GOOD: the forwarding URLs, encrypted secrets and encrypted
-- headers from before 00063. So this stops, with nothing changed, when it
-- finds one of two signs that an old value never reached a destination:
--   * any notification_url: 00063 emptied them all, so one was written later;
--   * a forward_url on an endpoint without a 'forward' destination, unless
--     audit_events shows that a destination of it was deleted, or got another
--     format, since. That is normal: 00063 left the old value in place, and
--     removing the destination does not clear it. A destination turned into a
--     spreadsheet or file drop gives up the role.
-- It does not compare values. A change that a web container from before
-- 0.44.0 made to these columns while 00063 was rolled out is not noticed when
-- the endpoint has its 'forward' destination, or when a removal or change of
-- format, even of another destination, explains the missing one.
--
-- Not touched: the forward_* columns that the claim functions return, which
-- are read from the destination, and the step in claim_due_email_deliveries()
-- that gives a delivery without a destination to the 'forward' one.
--
-- LOCKS: every capture uses endpoints, and dropping columns locks it against
-- all of them. The drop only changes the catalog, so it is short once it has
-- the lock, and it gives up after a second of waiting rather than the usual
-- five. The check runs before the lock. It is one transaction: after a
-- timeout nothing has changed. Safe to run again.
-- ============================================================================

begin;
set local lock_timeout = '1s';

do $$
declare
  v_notify  uuid[];
  v_forward uuid[];
begin
  if not exists (
    select 1 from pg_attribute
     where attrelid = 'public.endpoints'::regclass
       and attname = 'forward_url' and not attisdropped
  ) then
    return;
  end if;

  select array_agg(e.id) into v_notify
    from public.endpoints e
   where e.notification_url <> '';

  select array_agg(e.id) into v_forward
    from public.endpoints e
   where e.forward_url <> ''
     and not exists (
       select 1 from public.endpoint_destinations d
        where d.endpoint_id = e.id and d.legacy_role = 'forward'
     )
     and not exists (
       select 1 from public.audit_events a
        where lower(a.target_id) = e.slug
          and a.outcome = 'ok'
          and (a.action = 'endpoint.destination_deleted'
               or (a.action = 'endpoint.destination_updated'
                   and a.metadata -> 'fields' ? 'format'))
     );

  if v_notify is not null or v_forward is not null then
    raise exception 'old forwarding values without a destination: % notification_url, % forward_url',
      coalesce(cardinality(v_notify), 0), coalesce(cardinality(v_forward), 0)
      using
        detail = format('Endpoint ids, at most 20 of each: notification_url %s; forward_url %s',
                        coalesce(v_notify[1:20], '{}'), coalesce(v_forward[1:20], '{}')),
        hint = 'Give the endpoint a destination only if its owner still wants one, set forward_enabled to false and the old value to null, then run this again.';
  end if;
end;
$$;

drop function if exists public.queue_capture_delivery(uuid, uuid, text, integer);
drop function if exists public.settle_deliveries_when_forwarding_off();

-- The four forward_* check constraints go with their columns.
alter table public.endpoints
  drop column if exists forward_enabled,
  drop column if exists forward_url,
  drop column if exists forward_secret_encrypted,
  drop column if exists forward_http,
  drop column if exists forward_email,
  drop column if exists forward_format,
  drop column if exists forward_headers_encrypted,
  drop column if exists forward_append_path,
  drop column if exists forward_retry_seconds,
  drop column if exists forward_keep_order,
  drop column if exists forward_sent_field,
  drop column if exists notification_url;

commit;

notify pgrst, 'reload schema';
