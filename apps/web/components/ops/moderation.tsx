"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import type { AccountModeration, ModerationEntry } from "@/lib/moderation/accounts";
import {
  isModerationCategory,
  MODERATION_CATEGORIES,
  type ModerationCategory,
} from "@/lib/moderation/categories";
import type { AccountNote } from "@/lib/moderation/notes";
import { apiFetch, shortDateTime } from "@/lib/support/client";
import { cn } from "@/lib/utils";
import { endLabel, ModerationDialog, type DialogSpec } from "./moderation-dialog";
import { useOps } from "./ops-shell";

/*
 * Moderation on an account's ops page (migration 00116): its state at the
 * top (suspended, timed out until, banned, or out of step with GoTrue), the
 * account actions in one row, the history, the per-endpoint actions in the
 * endpoints table, and staff notes in the aside.
 */

export const ACTION_LABELS: Record<string, string> = {
  suspend: "Suspended",
  timeout: "Timed out",
  ban: "Banned",
  change: "Changed the suspension",
  lift: "Lifted the suspension",
  unban: "Lifted the ban",
  timeout_ended: "Timeout ended",
  turn_off: "Turned off",
  turn_on: "Turned back on",
  delete_endpoint: "Deleted",
  delete_account: "Deleted the account",
  repair: "Repaired",
};

export function categoryLabel(category: string | null): string | null {
  if (!category) return null;
  return (MODERATION_CATEGORIES as Record<string, string>)[category] ?? category;
}

/** "3 days left", "5 hours left", "1 minute left". */
export function timeLeft(iso: string, now = Date.now()): string {
  const ms = Date.parse(iso) - now;
  if (ms <= 0) return "ending now";
  const hours = Math.round(ms / 3_600_000);
  if (hours < 1) {
    const minutes = Math.max(1, Math.round(ms / 60_000));
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"} left`;
  }
  if (hours < 48) return `${hours} ${hours === 1 ? "hour" : "hours"} left`;
  return `${Math.round(hours / 24)} days left`;
}

/** The time now, moved on every `everyMs`, so "5 hours left" stays true on an open page. */
export function useNow(everyMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

/** Who acted and why, in one line. */
export function ByLine({
  entry,
  reportId,
}: {
  entry: ModerationEntry | null;
  reportId: string | null;
}) {
  return (
    <>
      {entry ? (
        <>
          <span className="ph-no-capture">
            {entry.staff
              ? `by ${entry.staff}`
              : entry.action === "timeout_ended"
                ? ""
                : "by former staff"}
          </span>
          {categoryLabel(entry.category) ? `, ${categoryLabel(entry.category)}` : ""}
        </>
      ) : (
        "no record of who"
      )}
      {reportId && (
        <>
          {", "}
          <Link href={`/ops/reports?report=${reportId}`} className="text-primary hover:underline">
            report
          </Link>
        </>
      )}
    </>
  );
}

const STATEMENT_HINT =
  "Sent to the owner as the statement of reasons, with the rule in the terms and how to contest it. Describe what you found; never quote what was captured.";
const INTERNAL_HINT = "Kept in the moderation log for staff. Never shown to the owner.";

const SUSPENDED_EFFECTS = [
  "The owner is signed out everywhere and cannot sign in; API keys and agent connections are refused.",
  "Every endpoint of theirs is turned off: requests get 410, mail is refused with 550, destinations stop, share links show nothing.",
  "Live shares and tunnels stop. Billing is not touched.",
];

async function post<T>(token: string | null, path: string, json: Record<string, unknown>) {
  return apiFetch<T & { message: string }>(token, path, { method: "POST", json });
}

/** A failed action's message, for the dialog. */
export function failureText(error: unknown): string {
  return error instanceof Error ? error.message : "The action failed.";
}

/** The category the account's current suspension holds, if any. */
function heldCategory(current: AccountModeration | null): ModerationCategory | null {
  const value = current?.category ?? current?.current?.category ?? null;
  return isModerationCategory(value) ? value : null;
}

/**
 * A restriction for child sexual abuse keeps that category through changes
 * and a ban (the server keeps it and withholds every email too), since the
 * person was never told of it.
 */
const KEPT_CSAM = {
  email: {
    unavailable:
      "The owner is not emailed: the person is never told of a restriction for child sexual abuse, so not of a change to it either.",
  },
  note: "It stays recorded as child sexual abuse, whatever category you pick here.",
};

/**
 * The account or the endpoint is restricted or reported for child sexual
 * abuse (ops_child_abuse_hold()): the server withholds every statement of
 * reasons about it, whatever category staff pick, so none is offered.
 */
const HELD_FOR_CSAM = {
  unavailable:
    "The owner is not emailed: the account or this endpoint is restricted or reported for child sexual abuse, which the person is never told of.",
};
/** The same on the account's own dialogs. */
const HELD_FOR_CSAM_ACCOUNT = {
  unavailable:
    "The owner is not emailed: the account or one of its endpoints is restricted or reported for child sexual abuse, which the person is never told of.",
};

/** The specs of the account actions; shared with the Moderation page's quick lifts. */
export function accountSpecs(input: {
  userId: string;
  email: string;
  token: string | null;
  /** Statements are held back for child sexual abuse (AccountModeration.childAbuseHold). */
  childAbuseHeld?: boolean | null;
  done: (message: string, extra?: { deleted?: boolean }) => void;
  fail: (error: unknown) => void;
}) {
  const path = `/api/ops/accounts/${input.userId}/moderation`;
  const run =
    (action: string, extra: Record<string, unknown> = {}) =>
    async (values: Parameters<DialogSpec["submit"]>[0], until: Date | null) => {
      try {
        const result = await post<{ deleted?: boolean }>(input.token, path, {
          action,
          confirm: true,
          category: values.category,
          reason: values.reason,
          email: values.email,
          until: until?.toISOString() ?? null,
          deleteAccount: values.deleteAccount,
          confirmEmail: values.confirmEmail,
          ...extra,
        });
        input.done(result.message, { deleted: result.deleted });
        return null;
      } catch (error) {
        input.fail(error);
        return failureText(error);
      }
    };
  const email = input.childAbuseHeld
    ? HELD_FOR_CSAM_ACCOUNT
    : { label: "Email the owner a statement of reasons", defaultOn: true };

  const suspend: DialogSpec = {
    title: "Suspend the account?",
    intro: input.childAbuseHeld
      ? "Until someone lifts it."
      : `Until someone lifts it. ${input.email} is told why, unless you untick it.`,
    button: "Suspend account",
    destructive: true,
    category: true,
    reasonLabel: "Why",
    reasonPlaceholder: "The account sent phishing pages' logins to three endpoints over two days.",
    reasonHint: (v) => (v.email ? STATEMENT_HINT : INTERNAL_HINT),
    email,
    consequences: () => SUSPENDED_EFFECTS,
    submit: run("suspend"),
  };
  const timeout: DialogSpec = {
    ...suspend,
    title: "Time the account out?",
    intro: `A suspension that ends by itself. When it ends, everything it turned off comes back, and the owner is emailed that access is back (never for child sexual abuse).${
      input.childAbuseHeld ? "" : " That notice is apart from the statement of reasons below."
    }`,
    button: "Time out",
    until: "required",
    untilDefault: "7d",
    consequences: (v) => [
      ...SUSPENDED_EFFECTS,
      v.until === "custom" && !v.customUntil
        ? "It ends at the date you pick."
        : "It ends on its own at the end you picked.",
    ],
    submit: run("timeout"),
  };
  const ban = (current: AccountModeration | null): DialogSpec => ({
    ...suspend,
    title: "Ban the account?",
    intro:
      "A suspension until lifted that also stops this person signing up again with the same address.",
    button: "Ban",
    categoryDefault: heldCategory(current),
    ...(heldCategory(current) === "csam" ? { email: KEPT_CSAM.email } : {}),
    deleteAccount: true,
    confirmEmail: { email: input.email, always: false },
    consequences: (v) => [
      ...SUSPENDED_EFFECTS,
      "A keyed hash of the address goes on the ban list: sign-ups, email changes and agent registrations with it are refused.",
      ...(v.deleteAccount
        ? [
            "Then the account is deleted as if its owner did it: subscriptions revoked, endpoints, captures and owned teams gone. This cannot be undone.",
          ]
        : []),
      ...(heldCategory(current) === "csam" ? [KEPT_CSAM.note] : []),
    ],
    submit: run("ban"),
  });
  const change = (current: AccountModeration): DialogSpec => ({
    title: current.status === "timeout" ? "Change the end?" : "Give the suspension an end?",
    intro:
      current.status === "timeout"
        ? `It ends ${endLabel(new Date(current.suspendedUntil!))} now. Pick a new end, or make it last until lifted.`
        : "It lasts until lifted now. Pick when it should end by itself.",
    button: "Change",
    destructive: false,
    category: true,
    categoryDefault: heldCategory(current),
    until: current.status === "timeout" ? "optional" : "required",
    untilDefault: current.status === "timeout" ? "none" : "7d",
    reasonLabel: "Why",
    reasonPlaceholder: "The owner answered and removed the forms; shortened to a day.",
    reasonHint: (v) => (v.email ? STATEMENT_HINT : INTERNAL_HINT),
    email:
      heldCategory(current) === "csam"
        ? KEPT_CSAM.email
        : input.childAbuseHeld
          ? HELD_FOR_CSAM_ACCOUNT
          : { label: "Email the owner the new terms", defaultOn: false },
    consequences: (v) => [
      v.until === "none"
        ? "The suspension lasts until someone lifts it."
        : "The suspension ends by itself at the new end, and GoTrue's ban with it.",
      "Nothing else changes: the account stays suspended until then.",
      ...(heldCategory(current) === "csam" ? [KEPT_CSAM.note] : []),
    ],
    submit: async (values, until) =>
      run(values.until === "none" ? "suspend" : "timeout")(values, until),
  });
  const lift = (current: AccountModeration): DialogSpec => ({
    title: current.status === "banned" ? "Lift the ban?" : "Lift the suspension?",
    intro: "The account works again from now.",
    button: current.status === "banned" ? "Lift ban" : "Lift suspension",
    destructive: false,
    category: false,
    reasonLabel: "Why",
    reasonPlaceholder: "The owner contested it and showed the endpoint was their own test page.",
    reasonHint: () => INTERNAL_HINT,
    // Never for child sexual abuse, where the person was never told (the
    // server withholds it too, whatever is sent).
    email:
      heldCategory(current) === "csam"
        ? {
            unavailable:
              "The owner is not emailed: the person is never told of a restriction for child sexual abuse, so not of its end either.",
          }
        : { label: "Email the owner that their account works again", defaultOn: true },
    consequences: () => [
      "The owner can sign in; API keys and agent connections work again.",
      "Endpoints the suspension turned off come back on. Endpoints staff turned off on their own stay off.",
      ...(current.status === "banned"
        ? ["The address's hash leaves the ban list, so it can sign up again."]
        : []),
    ],
    submit: run("lift"),
  });
  const del: DialogSpec = {
    title: "Delete the account?",
    intro:
      "For an erasure request that came by email. It is the owner's own deletion, done by staff.",
    button: "Delete account",
    destructive: true,
    category: false,
    reasonLabel: "Why",
    reasonPlaceholder: "Erasure request by email from the account's address, ticket #1234.",
    reasonHint: () =>
      "Kept in the moderation log for staff for a year after the deletion. Never sent to the person.",
    email: { label: "Email the person that the account was deleted", defaultOn: true },
    confirmEmail: { email: input.email, always: true },
    consequences: () => [
      "Its Polar subscriptions and add-ons are revoked first; if Polar refuses, nothing is deleted.",
      "Its endpoints, captured requests and emails, API keys, agents and the teams it owns are deleted. This cannot be undone.",
      "The address can sign up again unless it is banned.",
    ],
    submit: run("delete"),
  };
  return { suspend, timeout, ban, change, lift, del };
}

export const REPAIR_SUSPEND =
  "Suspend the account here too? Every endpoint of it is turned off and its keys are refused until someone lifts it. The owner is not emailed.";

const STATUS_TEXT: Record<AccountModeration["status"], string> = {
  active: "Active",
  suspended: "Suspended",
  timeout: "Timed out",
  banned: "Banned",
};

/** The moderation block at the top of an account's ops page. */
export function AccountModerationPanel({
  userId,
  email,
  onChanged,
  onDeleted,
}: {
  userId: string;
  email: string;
  /** The account page reloads (endpoints, state) after an action. */
  onChanged: () => Promise<void> | void;
  /** The account was deleted: the page retires everything it showed, with this message. */
  onDeleted?: (message: string) => void;
}) {
  const { token } = useOps();
  const [state, setState] = useState<AccountModeration | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [dialog, setDialog] = useState<DialogSpec | null>(null);
  const [gone, setGone] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const now = useNow();

  const load = useCallback(async () => {
    try {
      const data = await apiFetch<{ moderation: AccountModeration }>(
        token,
        `/api/ops/accounts/${userId}/moderation`
      );
      setState(data.moderation);
    } catch (error) {
      setNotice({
        ok: false,
        text: error instanceof Error ? error.message : "The moderation state did not load.",
      });
    }
  }, [token, userId]);

  useEffect(() => {
    void load();
  }, [load]);

  const specs = accountSpecs({
    userId,
    email,
    token,
    childAbuseHeld: state?.childAbuseHold,
    done: (message, extra) => {
      if (extra?.deleted) {
        if (onDeleted) {
          onDeleted(message);
          return;
        }
        setNotice({ ok: true, text: message });
        setGone(true);
        return;
      }
      setNotice({ ok: true, text: message });
      void load();
      void onChanged();
    },
    fail: (error) =>
      setNotice({
        ok: false,
        text: error instanceof Error ? error.message : "The action failed.",
      }),
  });

  const repair = async (how: "suspend" | "unban" | "reban") => {
    if (how === "suspend" && !window.confirm(REPAIR_SUSPEND)) return;
    setRepairing(true);
    try {
      const result = await post<object>(token, `/api/ops/accounts/${userId}/moderation`, {
        action: "repair",
        how,
        confirm: true,
      });
      setNotice({ ok: true, text: result.message });
      await load();
      await onChanged();
    } catch (error) {
      setNotice({ ok: false, text: error instanceof Error ? error.message : "Not repaired." });
    } finally {
      setRepairing(false);
    }
  };

  if (gone) {
    return (
      <Card className="mt-4 space-y-2 text-sm" data-testid="account-moderation">
        <p role="status">{notice?.text}</p>
        <Button size="sm" variant="outline" render={<Link href="/ops/accounts" />}>
          Back to accounts
        </Button>
      </Card>
    );
  }
  if (!state) {
    return notice ? (
      <p role="alert" className="mt-4 text-sm text-destructive-ink">
        {notice.text}
      </p>
    ) : (
      <Skeleton className="mt-4 h-12 w-full rounded-md" />
    );
  }

  const restricted = state.status !== "active";
  return (
    <section className="mt-4 space-y-3" aria-label="Moderation" data-testid="account-moderation">
      {restricted && (
        <div
          className="rounded-md border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm"
          data-testid="moderation-state"
        >
          <p className="font-semibold text-destructive-ink">
            {STATUS_TEXT[state.status]}
            {state.status === "timeout" && state.suspendedUntil
              ? ` until ${endLabel(new Date(state.suspendedUntil))}, ${timeLeft(state.suspendedUntil, now)}`
              : ""}
          </p>
          <p className="mt-0.5 text-muted-foreground">
            Since {state.suspendedAt ? shortDateTime(state.suspendedAt) : "a date not recorded"},{" "}
            <ByLine entry={state.current} reportId={state.reportId} />.
            {state.status === "banned" && " Its address cannot sign up again."}
            {state.deleting &&
              " Its deletion is under way; the ban cannot be lifted until it ends."}
          </p>
          {state.current?.reason && (
            <p className="ph-no-capture mt-1.5 whitespace-pre-line">{state.current.reason}</p>
          )}
        </div>
      )}

      {state.mismatch && (
        <div
          className="rounded-md border border-dashed border-destructive/50 px-4 py-3 text-sm"
          role="alert"
          data-testid="moderation-mismatch"
        >
          <p className="font-semibold text-destructive-ink">Out of step with GoTrue</p>
          {state.mismatch === "banned_not_suspended" ? (
            <>
              <p className="mt-0.5 text-muted-foreground">
                GoTrue bans this account
                {state.authBannedUntil ? ` until ${shortDateTime(state.authBannedUntil)}` : ""}, but
                it is not suspended here, so its API keys still work and its endpoints still
                capture.
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" disabled={repairing} onClick={() => void repair("suspend")}>
                  Suspend here too
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={repairing}
                  onClick={() => void repair("unban")}
                >
                  Lift GoTrue&rsquo;s ban
                </Button>
              </div>
            </>
          ) : state.mismatch === "ban_end_differs" ? (
            <>
              <p className="mt-0.5 text-muted-foreground">
                GoTrue&rsquo;s ban ends{" "}
                {state.authBannedUntil ? shortDateTime(state.authBannedUntil) : "at another time"},
                but the {state.suspendedUntil ? "timeout" : "suspension"} here{" "}
                {state.suspendedUntil
                  ? `ends ${shortDateTime(state.suspendedUntil)}`
                  : "lasts until lifted"}
                , so sign-in comes back at the wrong time.
              </p>
              <div className="mt-2">
                <Button size="sm" disabled={repairing} onClick={() => void repair("reban")}>
                  Set GoTrue&rsquo;s ban to match
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="mt-0.5 text-muted-foreground">
                The account is suspended here, but GoTrue lets it sign in and refresh its session.
              </p>
              <div className="mt-2">
                <Button size="sm" disabled={repairing} onClick={() => void repair("reban")}>
                  Ban in GoTrue again
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {!state.staff && (
        <div className="flex flex-wrap items-center gap-2" data-testid="moderation-actions">
          {state.status === "active" ? (
            <>
              <Button size="sm" variant="outline" onClick={() => setDialog(specs.suspend)}>
                Suspend
              </Button>
              <Button size="sm" variant="outline" onClick={() => setDialog(specs.timeout)}>
                Time out
              </Button>
              <Button size="sm" variant="outline" onClick={() => setDialog(specs.ban(state))}>
                Ban
              </Button>
            </>
          ) : (
            <>
              <Button
                size="sm"
                disabled={state.deleting}
                onClick={() => setDialog(specs.lift(state))}
              >
                {state.status === "banned" ? "Lift ban" : "Lift suspension"}
              </Button>
              {state.status !== "banned" && (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setDialog(specs.change(state))}
                  >
                    {state.status === "timeout" ? "Change end" : "Add an end"}
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => setDialog(specs.ban(state))}>
                    Ban
                  </Button>
                </>
              )}
            </>
          )}
          <Button
            size="sm"
            variant="ghost"
            className="text-destructive-ink"
            onClick={() => setDialog(specs.del)}
          >
            Delete account
          </Button>
        </div>
      )}
      {state.staff && (
        <p className="text-xs text-muted-foreground">
          Staff accounts are never suspended, banned or deleted from here.
        </p>
      )}

      {notice && (
        <p
          role={notice.ok ? "status" : "alert"}
          className={cn("text-sm", notice.ok ? "text-muted-foreground" : "text-destructive-ink")}
          data-testid="moderation-notice"
        >
          {notice.text}
        </p>
      )}

      {state.history.length > 0 && <ModerationHistory entries={state.history} />}

      <ModerationDialog spec={dialog} onClose={() => setDialog(null)} />
    </section>
  );
}

export function ModerationHistory({ entries }: { entries: ModerationEntry[] }) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="group text-xs text-primary hover:underline">
        <span className="group-data-panel-open:hidden">Show</span>
        <span className="hidden group-data-panel-open:inline">Hide</span> moderation history (
        {entries.length})
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <ul className="ph-no-capture mt-2 space-y-2 border-l pl-3 text-sm">
          {entries.map((entry) => (
            <li key={entry.id}>
              <p>
                <span className="font-medium">
                  {ACTION_LABELS[entry.action] ?? entry.action}
                  {entry.slug ? ` ${entry.slug}` : ""}
                </span>{" "}
                <span className="text-xs text-muted-foreground">
                  {shortDateTime(entry.createdAt)}
                  {entry.until && entry.action !== "timeout_ended"
                    ? `, until ${shortDateTime(entry.until)}`
                    : ""}
                  {", "}
                  <ByLine entry={entry} reportId={entry.reportId} />
                  {entry.ownerEmailed ? ", owner emailed" : ""}
                </span>
              </p>
              {entry.reason && (
                <p className="whitespace-pre-line text-xs text-muted-foreground">{entry.reason}</p>
              )}
            </li>
          ))}
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  );
}

/** The endpoint actions' specs; shared with the endpoint page and the Moderation page. */
export function endpointSpecs(input: {
  slug: string;
  hasOwner: boolean;
  token: string | null;
  /**
   * Statements about it are held back for child sexual abuse
   * (ops_child_abuse_hold(), read with the endpoint or its account).
   */
  childAbuseHeld?: boolean | null;
  done: (message: string, extra: { deleted?: boolean }) => void;
  fail: (error: unknown) => void;
}) {
  const run = (action: string) => async (values: Parameters<DialogSpec["submit"]>[0]) => {
    try {
      const result = await post<{ deleted?: boolean }>(
        input.token,
        `/api/ops/endpoints/${encodeURIComponent(input.slug)}`,
        {
          action,
          confirm: true,
          category: values.category,
          reason: values.reason,
          email: values.email,
          keepEvidence: values.keepEvidence,
        }
      );
      input.done(result.message, { deleted: result.deleted });
      return null;
    } catch (error) {
      input.fail(error);
      return failureText(error);
    }
  };
  const email = !input.hasOwner
    ? { unavailable: "No account is behind this endpoint, so nobody is emailed." }
    : input.childAbuseHeld
      ? HELD_FOR_CSAM
      : { label: "Email the owner a statement of reasons", defaultOn: true };
  const turnOff: DialogSpec = {
    title: `Turn off ${input.slug}?`,
    intro:
      "It stays off until staff turn it back on, even if its account is suspended and lifted meanwhile.",
    button: "Turn off",
    destructive: true,
    category: true,
    reasonLabel: "Why",
    reasonPlaceholder: "It receives logins copied from a game's sign-in page by a userscript.",
    reasonHint: (v) => (v.email && input.hasOwner ? STATEMENT_HINT : INTERNAL_HINT),
    email,
    consequences: () => [
      "Captures are refused: requests get 410, mail is refused with 550.",
      "Its pending deliveries are skipped and its destinations stop. Its share links show nothing.",
      "What it captured stays, readable and deletable by the owner.",
    ],
    submit: run("turn_off"),
  };
  const turnOn: DialogSpec = {
    title: `Turn ${input.slug} back on?`,
    intro:
      "It captures and delivers again, unless its account is suspended: then it stays off until the suspension is lifted.",
    button: "Turn on",
    destructive: false,
    category: false,
    reasonLabel: "Why",
    reasonPlaceholder: "The owner removed the forms that sent the logins.",
    reasonHint: () => INTERNAL_HINT,
    consequences: () => [
      "Captures are accepted again from now; what was refused meanwhile is not recovered.",
      "Tell the owner yourself if they wrote to us.",
    ],
    submit: run("turn_on"),
  };
  const remove: DialogSpec = {
    title: `Delete ${input.slug}?`,
    intro: "The endpoint and everything it captured are deleted now and cannot be brought back.",
    button: "Delete endpoint",
    destructive: true,
    category: true,
    reasonLabel: "Why",
    reasonPlaceholder: "It collected stolen passwords; the captures themselves do harm.",
    reasonHint: (v) => (v.email && input.hasOwner ? STATEMENT_HINT : INTERNAL_HINT),
    email,
    keepEvidence: true,
    consequences: (v) => [
      ...(v.keepEvidence
        ? ["Its latest 200 requests are copied into evidence under a new report first."]
        : ["Nothing is kept: tick the evidence box if the police may need it."]),
      "Captures are refused at once, then the endpoint and its requests are deleted.",
    ],
    submit: run("delete"),
  };
  return { turnOff, turnOn, remove };
}

/** The actions menu on one endpoint row of the account page. */
export function EndpointModerationMenu({
  slug,
  disabledReason,
  childAbuseHeld,
  onChanged,
}: {
  slug: string;
  disabledReason: "abuse" | "staff" | "suspended" | null;
  /**
   * The account's statements are held back for child sexual abuse
   * (AccountDetail.childAbuseHold). Read for the account, so a report that
   * names only this endpoint (made while it was a guest's) is not in it; the
   * endpoint page reads the endpoint's own, and the server decides either way.
   */
  childAbuseHeld: boolean | null;
  onChanged: () => Promise<void> | void;
}) {
  const { token } = useOps();
  const [dialog, setDialog] = useState<DialogSpec | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const specs = endpointSpecs({
    slug,
    hasOwner: true,
    token,
    childAbuseHeld,
    done: (message) => {
      setNotice({ ok: true, text: message });
      void onChanged();
    },
    fail: (error) => {
      setNotice({ ok: false, text: error instanceof Error ? error.message : "The action failed." });
      // A delete that failed partway left the endpoint off: show that.
      void onChanged();
    },
  });
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2"
              aria-label={`Moderate ${slug}`}
            />
          }
        >
          Moderate
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem render={<Link href={`/ops/endpoints/${encodeURIComponent(slug)}`} />}>
            Open endpoint page
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {disabledReason === "staff" ? (
            <DropdownMenuItem onClick={() => setDialog(specs.turnOn)}>
              Turn back on
            </DropdownMenuItem>
          ) : disabledReason === "abuse" ? (
            // A report's takedown is undone from its report, listed on the endpoint page.
            <DropdownMenuItem disabled>Off after a report: turn on there</DropdownMenuItem>
          ) : (
            <DropdownMenuItem onClick={() => setDialog(specs.turnOff)}>
              {disabledReason === "suspended" ? "Keep off after the suspension" : "Turn off"}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            className="text-destructive-ink"
            onClick={() => setDialog(specs.remove)}
          >
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {notice && (
        <span
          role={notice.ok ? "status" : "alert"}
          className={cn(
            "mt-1 block max-w-xs text-left text-xs",
            notice.ok ? "text-muted-foreground" : "text-destructive-ink"
          )}
        >
          {notice.text}
        </span>
      )}
      <ModerationDialog spec={dialog} onClose={() => setDialog(null)} />
    </>
  );
}

/** Staff notes on the account, in the aside. */
export function AccountNotes({ userId }: { userId: string }) {
  const { token } = useOps();
  const [notes, setNotes] = useState<AccountNote[] | null>(null);
  const [me, setMe] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<{ id: string; body: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const path = `/api/ops/accounts/${userId}/notes`;
  // Counts writes, so a read that started before one never replaces its result.
  const writes = useRef(0);

  const take = (data: { notes: AccountNote[]; me: string }) => {
    setNotes(data.notes);
    setMe(data.me);
    setError(null);
  };
  const read = useCallback(async () => {
    const before = writes.current;
    try {
      const data = await apiFetch<{ notes: AccountNote[]; me: string }>(token, path);
      if (writes.current === before) take(data);
    } catch (loadError) {
      if (writes.current === before)
        setError(loadError instanceof Error ? loadError.message : "Notes did not load.");
    }
  }, [token, path]);
  useEffect(() => {
    void read();
  }, [read]);

  /** Runs a write; whether it was done (the list may still be reloading). */
  const act = async (run: () => Promise<{ notes: AccountNote[] | null; me: string }>) => {
    setBusy(true);
    try {
      const result = await run();
      writes.current += 1;
      if (result.notes) take({ notes: result.notes, me: result.me });
      // Done, but the list did not come back with it: read it again.
      else void read();
      return true;
    } catch (actError) {
      setError(actError instanceof Error ? actError.message : "The note was not saved.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="space-y-3 text-sm" data-testid="account-notes">
      <div>
        <h2 className="font-semibold">Staff notes</h2>
        <p className="text-xs text-muted-foreground">Only staff see these, never the account.</p>
      </div>
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          const submitted = draft;
          // Cleared only when nothing was typed since it was sent.
          void act(() => post(token, path, { body: submitted })).then(
            (ok) => ok && setDraft((now) => (now === submitted ? "" : now))
          );
        }}
      >
        <Textarea
          field
          aria-label="New note"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          rows={3}
          maxLength={4000}
          placeholder="Wrote from their address on Dec 3 asking for an invoice copy."
          className="ph-no-capture"
        />
        <Button size="sm" type="submit" disabled={busy || draft.trim().length === 0}>
          Add note
        </Button>
      </form>
      {error && (
        <p role="alert" className="text-xs text-destructive-ink">
          {error}
        </p>
      )}
      {notes === null ? (
        <Skeleton className="h-10 w-full rounded-md" />
      ) : notes.length === 0 ? (
        <p className="text-xs text-muted-foreground">No notes yet.</p>
      ) : (
        <ul className="ph-no-capture space-y-3">
          {notes.map((note) => (
            <li key={note.id} className="border-t pt-2 first:border-t-0 first:pt-0">
              <p className="text-xs text-muted-foreground">
                {note.author ?? "Former staff"}, {shortDateTime(note.createdAt)}
                {note.updatedAt !== note.createdAt ? ", edited" : ""}
              </p>
              {editing?.id === note.id ? (
                <div className="mt-1 space-y-2">
                  <Textarea
                    field
                    aria-label="Edit note"
                    value={editing.body}
                    onChange={(event) => setEditing({ id: note.id, body: event.target.value })}
                    rows={3}
                    maxLength={4000}
                  />
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      disabled={busy || editing.body.trim().length === 0}
                      onClick={() => {
                        const submitted = editing;
                        void act(() =>
                          apiFetch(token, `${path}/${note.id}`, {
                            method: "PATCH",
                            json: { body: submitted.body },
                          })
                        ).then(
                          (ok) =>
                            ok &&
                            // Closed only when nothing was typed since it was sent.
                            setEditing((now) =>
                              now?.id === submitted.id && now.body === submitted.body ? null : now
                            )
                        );
                      }}
                    >
                      Save
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <p className="mt-0.5 whitespace-pre-line break-words">{note.body}</p>
                  {note.authorId === me && (
                    <div className="mt-1 flex gap-3 text-xs">
                      <button
                        type="button"
                        className="text-primary hover:underline"
                        onClick={() => setEditing({ id: note.id, body: note.body })}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="text-destructive-ink hover:underline"
                        disabled={busy}
                        onClick={() => {
                          if (window.confirm("Delete this note? It cannot be brought back."))
                            void act(() =>
                              apiFetch(token, `${path}/${note.id}`, { method: "DELETE" })
                            );
                        }}
                      >
                        Delete
                      </button>
                    </div>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
