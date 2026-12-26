-- 00130: new functions closed to clients, and three small fixes
--
-- 1. A function a later migration creates without its own revoke is no
--    longer callable with the published anon key.
-- 2. A staff reply to a ticket closed for 7 days or more no longer brings
--    back the account access that ran out with the close.
-- 3. The owner is not told a budget change "may have been made" once it is
--    known made, or known not to be.
-- 4. A resolved report is deleted after a year whatever else its account is
--    suspended for.
--
-- Works with web releases from before and after. No table locks. Safe to run
-- again. Apply as postgres, whose default privileges section 1 changes.
-- ============================================================================

-- 1. Default privileges ------------------------------------------------------
--
-- 00037 revoked EXECUTE from PUBLIC "in schema public". That changes nothing:
-- PUBLIC gets it from Postgres's global default, which a default for one
-- schema can only add to. So the global one goes, for postgres only. Existing
-- functions, extensions (supabase_admin owns them) and what Supabase's own
-- roles create keep their grants; service_role keeps its default from
-- 00037's schema entry.

alter default privileges for role postgres revoke execute on functions from public;

-- 2. Reopening a support ticket ----------------------------------------------
--
-- 00087's function: only a user's reply withdrew the expired access. The
-- reopening is now one block for both. The rest is unchanged.

create or replace function public.support_post_message(
  p_ticket_id uuid,
  p_author    text,
  p_author_id uuid,
  p_kind      text,
  p_body      text,
  p_close     boolean default false
)
returns table (message_id uuid, status text, waiting_on text)
language plpgsql
security definer set search_path = ''
as $$
declare
  v_ticket  public.support_tickets;
  v_message uuid;
  v_replies boolean;
begin
  select * into v_ticket from public.support_tickets t where t.id = p_ticket_id for update;
  if not found then
    raise exception 'ticket_not_found' using errcode = 'P0002';
  end if;

  if p_author = 'user' and v_ticket.status = 'closed'
     and v_ticket.closed_at < now() - interval '30 days' then
    raise exception 'ticket_closed' using errcode = 'P0001';
  end if;

  -- A note is no reply. A bare close writes no message; anything else from
  -- staff does, even without text (screenshots only).
  v_replies := p_author = 'user'
    or (p_kind is distinct from 'note'
        and (char_length(coalesce(p_body, '')) > 0 or not coalesce(p_close, false)));

  -- Answering a closed ticket opens it again, and the timeline says so.
  if v_ticket.status = 'closed' and v_replies then
    insert into public.support_messages (ticket_id, author, author_id, kind, event)
    values (p_ticket_id, p_author, p_author_id, 'event', 'reopened');
    -- Access that ran out with the close does not come back with the
    -- reopening: the user gives it again if they want to.
    if v_ticket.access_granted and v_ticket.closed_at <= now() - interval '7 days' then
      update public.support_tickets t
         set access_granted = false, access_changed_at = now()
       where t.id = p_ticket_id;
      insert into public.support_messages (ticket_id, author, author_id, kind, event)
      values (p_ticket_id, 'system', null, 'event', 'access_withdrawn');
    end if;
  end if;

  if p_author = 'user' then
    insert into public.support_messages (ticket_id, author, author_id, kind, body)
    values (p_ticket_id, 'user', p_author_id, 'message', p_body)
    returning id into v_message;
    update public.support_tickets t
       set status = 'open',
           closed_at = null,
           closed_by = null,
           waiting_since = case
             when t.waiting_on = 'support' and t.status = 'open' then t.waiting_since
             else now()
           end,
           waiting_on = 'support',
           snoozed_until = null,
           reminder_sent_at = null,
           last_message_at = now()
     where t.id = p_ticket_id;
    perform public.support_queue_notification(p_ticket_id, 'staff_reply');

  elsif p_kind = 'note' then
    insert into public.support_messages (ticket_id, author, author_id, kind, body)
    values (p_ticket_id, 'staff', p_author_id, 'note', p_body)
    returning id into v_message;

  else
    if v_replies then
      insert into public.support_messages (ticket_id, author, author_id, kind, body)
      values (p_ticket_id, 'staff', p_author_id, 'message', coalesce(p_body, ''))
      returning id into v_message;
      update public.support_tickets t
         set status = 'open',
             closed_at = null,
             closed_by = null,
             waiting_on = 'user',
             waiting_since = now(),
             snoozed_until = null,
             reminder_sent_at = null,
             last_message_at = now()
       where t.id = p_ticket_id;
      if v_ticket.notify_email and not coalesce(p_close, false) then
        perform public.support_queue_notification(p_ticket_id, 'reply');
      end if;
    end if;
    if coalesce(p_close, false) then
      perform public.support_close_ticket(p_ticket_id, 'staff', p_author_id);
    end if;
  end if;

  return query
    select v_message, t.status, t.waiting_on
      from public.support_tickets t where t.id = p_ticket_id;
end;
$$;

-- 3. The budget's "may have been made" email ----------------------------------
--
-- 00107's function, plus a status check: 'unknown' is not claimed for a spend
-- known made (its comment promised that) or given back.

create or replace function public.claim_agent_budget_email(p_id uuid, p_kind text)
returns boolean
language sql
security definer set search_path = ''
as $$
  with claimed as (
    update public.agent_budget_spends s
       set email_claimed_at = now(),
           email_attempts = s.email_attempts + 1
     where s.id = p_id
       and s.emailed_at is null
       and not s.email_undeliverable
       and s.email_attempts < 30
       and (p_kind = 'spent'
            or (p_kind = 'unknown' and s.unknown_emailed_at is null
                and s.status not in ('applied', 'returned')))
       and s.email_next_at <= now()
       and (s.email_claimed_at is null or s.email_claimed_at < now() - interval '5 minutes')
    returning 1
  )
  select exists (select 1 from claimed);
$$;

-- 4. Deleting old reports -----------------------------------------------------
--
-- 00114's job (scheduling under the same name replaces it) kept a report
-- while its account was suspended for any reason. Only a suspension the
-- report made counts, as in 00116 section 8.

select cron.schedule(
  'tunnel-reports-cleanup',
  '41 4 * * *',
  $$update public.abuse_reports r
       set reporter_name = null, reporter_email = null
     where (r.reporter_name is not null or r.reporter_email is not null)
       and r.status = 'resolved'
       and r.resolved_at < now() - interval '90 days';
    delete from public.abuse_reports r
     where r.status = 'resolved'
       and r.created_at < now() - interval '365 days'
       and not exists (select 1 from public.abuse_evidence e where e.report_id = r.id)
       and not (r.acted_at is not null and (
             exists (select 1 from public.endpoints e
                      where e.id = r.endpoint_id and e.disabled_reason = 'abuse')
          or exists (select 1 from public.users u
                       join public.account_suspensions s on s.user_id = u.id
                      where u.id = r.user_id and u.suspended_at is not null
                        and s.report_id = r.id)))$$
);

notify pgrst, 'reload schema';
