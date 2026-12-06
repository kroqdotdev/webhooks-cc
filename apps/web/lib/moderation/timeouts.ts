import { syncGoTrueBan } from "@/lib/abuse/actions";
import { reportError } from "@/lib/observability";
import { createAdminClient } from "@/lib/supabase/admin";
import { sendAccessRestored } from "./notices";

/*
 * Timeouts that ended (migration 00116). The account-timeouts job lifts
 * them in the database every minute (ops_end_timeouts()) and leaves a
 * 'timeout_ended' log row with owner_emailed null and the ended timeout's
 * category. Here the web app claims rows for a few minutes
 * (ops_claim_timeout_notices(), so a process that stops mid-way leaves them
 * to the next), sets GoTrue's ban to what the database holds now (it ends on
 * its own at the timeout's end; this covers one set a moment longer, a clock
 * apart, or a suspension made since), and emails the owner that access is
 * back. A row whose GoTrue change or email failed is put off for a few
 * minutes and tried again, for two days, while rows not tried yet go ahead
 * of it; a retry again reads the account rather than lifting a ban blindly.
 * No email goes when the account was suspended again (checked under the
 * account's lock as the send starts, ops_start_timeout_notice(), so a
 * suspension comes either before it or after it started), or, for good,
 * when it is withheld for child sexual abuse (migration 00121: the timeout
 * was for it, or ops_child_abuse_hold() stood when it ended or stands as
 * the send starts; the person is never told of a restriction for it, nor of
 * what follows from it), which the database decides and settles. An email is
 * sent at most once: a claim that ran out
 * after its send started is settled as not sent and reported, never sent
 * again. Every write made under a claim names the claim's end, so a process
 * that was too slow and lost its rows to another changes nothing of theirs;
 * only a sent email is recorded whoever holds the row by then.
 */

const POLL_MS = 60_000;
const FIRST_DELAY_MS = 30_000;
const BATCH = 50;
const CLAIM_SECONDS = 300;
/** How long a row whose GoTrue change or email failed waits before it is tried again. */
const RETRY_MS = 5 * 60_000;

type NoticeRow = {
  id: number;
  user_id: string | null;
  category: string | null;
  sending_at: string | null;
  claimed_until: string;
};

/** A row whose claim ends sooner than this is left for the next pass. */
const CLAIM_MARGIN_MS = 60_000;

/** Handles the timeouts that ended. How many owners were emailed. */
export async function notifyEndedTimeouts(): Promise<number> {
  const admin = createAdminClient();
  const { data, error } = await admin.rpc("ops_claim_timeout_notices", {
    p_limit: BATCH,
    p_claim_seconds: CLAIM_SECONDS,
  });
  if (error) throw error;
  const rows = (data ?? []) as NoticeRow[];

  /**
   * Gives the row back for a pass a few minutes on, while this claim still
   * holds it: the claim moves to then, so rows not tried yet are claimed
   * ahead of one that keeps failing.
   */
  const release = async (row: NoticeRow) => {
    const { error: releaseError } = await admin
      .from("moderation_actions")
      .update({
        notice_claimed_until: new Date(Date.now() + RETRY_MS).toISOString(),
        notice_sending_at: null,
      })
      .eq("id", row.id)
      .eq("notice_claimed_until", row.claimed_until)
      .is("owner_emailed", null);
    // The claim runs out on its own; this only sets when it is tried again.
    if (releaseError) reportError("[moderation] a timeout notice was not released", releaseError);
  };
  /** Settles the row as not emailed, for good, while this claim still holds it. */
  const settle = async (row: NoticeRow) => {
    const { error: settleError } = await admin
      .from("moderation_actions")
      .update({ owner_emailed: false })
      .eq("id", row.id)
      .eq("notice_claimed_until", row.claimed_until)
      .is("owner_emailed", null);
    if (settleError) reportError("[moderation] a timeout notice was not recorded", settleError);
  };

  let sent = 0;
  for (const row of rows) {
    // Too little of the claim is left to finish safely: the next pass has it.
    if (Date.parse(row.claimed_until) - Date.now() < CLAIM_MARGIN_MS) continue;
    if (!row.user_id) {
      await settle(row);
      continue;
    }
    if (row.sending_at) {
      // A process stopped between starting the email and recording it: the
      // email may have gone, so it is not sent again.
      reportError("[moderation] a timeout notice may not have been sent", undefined, {
        logId: row.id,
      });
      await settle(row);
      continue;
    }

    const sync = await syncGoTrueBan(row.user_id);
    if (!sync.ok) {
      await release(row);
      continue;
    }
    // Gone, or suspended again meanwhile: nothing to tell.
    if (!sync.state || sync.state.suspended || row.category === "csam") {
      await settle(row);
      continue;
    }

    const { data: user, error: userError } = await admin
      .from("users")
      .select("email")
      .eq("id", row.user_id)
      .maybeSingle();
    if (userError) {
      reportError("[moderation] reading an account after its timeout failed", userError);
      await release(row);
      continue;
    }
    if (!user?.email) {
      await settle(row);
      continue;
    }

    // Started under the claim only while the account is not suspended, read
    // under its lock, so a suspension made since GoTrue was set stops it.
    const { data: started, error: startError } = await admin.rpc("ops_start_timeout_notice", {
      p_id: row.id,
      p_claimed_until: row.claimed_until,
    });
    if (startError) {
      reportError("[moderation] a timeout notice was not started", startError);
      continue;
    }
    // Withheld ('held') is settled by the database under the claim already.
    if (started === "suspended" || started === "gone" || started === "held") {
      await settle(row);
      continue;
    }
    if (started !== "ok") continue;
    try {
      await sendAccessRestored(user.email, "timeout");
    } catch (sendError) {
      // Refused by the mailer: not sent, so it may be tried again.
      reportError("[moderation] the timeout-ended notice was not sent", sendError);
      await release(row);
      continue;
    }
    // Sent: recorded whoever holds the row now, so it is never sent again.
    const { error: sentError } = await admin
      .from("moderation_actions")
      .update({ owner_emailed: true })
      .eq("id", row.id);
    if (sentError) reportError("[moderation] a timeout notice was not recorded", sentError);
    sent++;
  }
  return sent;
}

const store = globalThis as unknown as { __moderationTimeouts?: ReturnType<typeof setInterval> };

/** Runs every minute from the web app's start (instrumentation.ts). */
export function startTimeoutNotifier(): void {
  if (store.__moderationTimeouts) return;
  let running = false;
  // A slow pass is never overlapped by the next one in the same process.
  const tick = () => {
    if (running) return;
    running = true;
    void notifyEndedTimeouts()
      .catch((error) => reportError("[moderation] ending timeouts failed", error))
      .finally(() => {
        running = false;
      });
  };
  const first = setTimeout(tick, FIRST_DELAY_MS);
  first.unref?.();
  store.__moderationTimeouts = setInterval(tick, POLL_MS);
  store.__moderationTimeouts.unref?.();
}
