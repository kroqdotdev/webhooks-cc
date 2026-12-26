"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { BLOCK_PAGES, BLOCK_REQUESTS } from "@/lib/capacity";
import type { CompGrant } from "@/lib/ops/comp-grants";
import { apiFetch, shortDateTime } from "@/lib/support/client";
import { cn } from "@/lib/utils";
import {
  ActionResult,
  ConfirmDialog,
  count,
  planLabel,
  useActionNotice,
  type Confirmation,
} from "./admin-parts";
import { useOps } from "./ops-shell";

/*
 * Comp grants on an account or a team page: what it holds now, the form to
 * give one-time request blocks, parsed-page credits or a complimentary plan
 * without Polar, and every grant with who gave it, why and how it ended.
 */

/** Grants end at the end of a UTC day, so their dates read in UTC everywhere. */
export function longDay(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function inDays(days: number, from: number): string {
  return new Date(from + days * 86_400_000).toISOString().slice(0, 10);
}

/** The end of the chosen day in UTC, so a grant "until Mar 4" lasts all of Mar 4. */
function endOfDay(date: string): string {
  return `${date}T23:59:59Z`;
}

export interface GrantOwner {
  kind: "account" | "team";
  id: string;
  /** How staff know it: an email address or a team name. */
  label: string;
  /** The plan it is on, for the confirmation's words ("free", "pro", or a team's). */
  plan: string;
  /** For a team: how many members it has (the seats must cover them). */
  members?: number;
  /** For a team: invites not yet answered, which take a seat each when accepted. */
  invites?: number;
  /** Staff own it: complimentary already, so no plan grant. */
  staff: boolean;
  /** A Polar subscription is stored: it wins over any plan grant. */
  subscribed: boolean;
}

function grantSummary(grant: CompGrant): string {
  if (grant.kind === "plan") {
    const seats = grant.seats ? ` with ${grant.seats} seats` : "";
    return `${planLabel(grant.plan ?? "")}${seats} until ${grant.endsAt ? longDay(grant.endsAt) : "?"}`;
  }
  const noun = grant.kind === "pages" ? "parsed pages" : "requests";
  return `${count.format(grant.amount ?? 0)} ${noun} (${grant.units} ${grant.units === 1 ? "block" : "blocks"})`;
}

function grantState(grant: CompGrant): { live: boolean; text: string } {
  if (!grant.endedAt) {
    return { live: true, text: grant.kind === "plan" ? "Live" : "Given" };
  }
  const when = shortDateTime(grant.endedAt);
  switch (grant.endReason) {
    case "expired":
      return { live: false, text: `Ended on its date, ${when}` };
    case "subscription":
      return { live: false, text: `A Polar subscription took over, ${when}` };
    case "replaced":
      return { live: false, text: `Replaced by a later grant, ${when}` };
    default: {
      const back = grant.takenBack !== null ? `, ${count.format(grant.takenBack)} taken back` : "";
      return {
        live: false,
        text: `Revoked ${when}${grant.endedBy ? ` by ${grant.endedBy}` : ""}${back}`,
      };
    }
  }
}

export function CompGrantsPanel({
  owner,
  grants,
  current,
  credits,
  onChanged,
}: {
  owner: GrantOwner;
  grants: CompGrant[];
  /** The live complimentary plan, if any. */
  current: { plan: string; until: string; seats?: number } | null;
  credits: { requests: number; pages: number };
  onChanged: () => Promise<void>;
}) {
  const { token } = useOps();
  const n = useActionNotice();
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [giving, setGiving] = useState(false);
  const headingId = useId();

  const base =
    owner.kind === "account" ? `/api/ops/accounts/${owner.id}` : `/api/ops/teams/${owner.id}`;

  const revoke = (grant: CompGrant) => {
    const plan = grant.kind === "plan";
    setConfirmation({
      title: plan
        ? `End the complimentary ${planLabel(grant.plan ?? "")} now?`
        : `Take back ${grantSummary(grant)}?`,
      body: plan ? (
        <p>
          {owner.kind === "account"
            ? `${owner.label} goes back to Free now: the request allowance drops to Free's, and the plan's longer retention is kept for 7 days.`
            : `${owner.label} becomes inactive now, as a team whose subscription ended: members lose access to its shared endpoints, which keep capturing on their owners' own plans, until the owner subscribes.`}{" "}
          A Polar subscription, if one arrived meanwhile, is not touched. The owner is not emailed.
        </p>
      ) : (
        <p>
          What is left of these {grant.kind === "pages" ? "pages" : "requests"} is taken back, up to{" "}
          {count.format(grant.amount ?? 0)}. Credits bought or given since this grant stay with the
          owner, and what was already spent stays spent. The owner is not emailed.
        </p>
      ),
      button: plan ? "End it now" : "Take back",
      destructive: true,
      run: async () => {
        try {
          const result = await apiFetch<{ takenBack: number | null }>(
            token,
            `/api/ops/grants/${grant.id}?confirm=true`,
            { method: "DELETE" }
          );
          n.ok(
            plan
              ? `The complimentary ${planLabel(grant.plan ?? "")} ended.`
              : `Took back ${count.format(result.takenBack ?? 0)}.`
          );
          await onChanged();
          return true;
        } catch (error) {
          n.fail(error);
          await onChanged();
          return true;
        }
      },
    });
  };

  return (
    <Card className="space-y-4 text-sm" render={<section aria-labelledby={headingId} />}>
      <Collapsible open={giving} onOpenChange={setGiving} className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <h2 id={headingId} className="font-semibold">
              Comp grants
            </h2>
            <p className="text-muted-foreground">
              {current
                ? `Complimentary ${planLabel(current.plan)}${current.seats ? ` with ${current.seats} seats` : ""} until ${longDay(current.until)}.`
                : "No complimentary plan."}{" "}
              One-time balance: {count.format(credits.requests)} requests,{" "}
              {count.format(credits.pages)} parsed pages.
            </p>
          </div>
          <CollapsibleTrigger render={<Button size="sm" variant="outline" />}>
            {giving ? "Close" : "Give something"}
          </CollapsibleTrigger>
        </div>

        <CollapsiblePanel>
          <GrantForm
            owner={owner}
            current={current}
            onAsk={setConfirmation}
            onDone={async (text) => {
              setGiving(false);
              n.ok(text);
              await onChanged();
            }}
            onFail={n.fail}
            token={token}
            base={base}
          />
        </CollapsiblePanel>
      </Collapsible>

      <ActionResult notice={n.notice} />

      {grants.length === 0 ? (
        <p className="text-muted-foreground">Nothing given yet.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {grants.map((grant) => {
            const state = grantState(grant);
            return (
              <li key={grant.id} className="flex flex-wrap items-start justify-between gap-3 p-3">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="font-medium">{grantSummary(grant)}</p>
                  <p className="break-words text-muted-foreground">{grant.reason}</p>
                  <p className="text-xs text-muted-foreground">
                    Given {shortDateTime(grant.createdAt)}
                    {grant.grantedBy ? ` by ${grant.grantedBy}` : ""}.{" "}
                    <span className={cn(state.live && "font-medium text-foreground")}>
                      {state.text}.
                    </span>
                  </p>
                </div>
                {state.live && (
                  <Button size="sm" variant="ghost" onClick={() => revoke(grant)}>
                    {grant.kind === "plan" ? "End now" : "Take back"}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <ConfirmDialog confirmation={confirmation} onClose={() => setConfirmation(null)} />
    </Card>
  );
}

type Kind = "requests" | "pages" | "plan";

function GrantForm({
  owner,
  current,
  onAsk,
  onDone,
  onFail,
  token,
  base,
}: {
  owner: GrantOwner;
  current: { plan: string; until: string } | null;
  onAsk: (confirmation: Confirmation) => void;
  onDone: (text: string) => Promise<void>;
  onFail: (error: unknown) => void;
  token: string | null;
  base: string;
}) {
  const plans = owner.kind === "account" ? ["pro", "business"] : ["team", "team_business"];
  const planBlocked = owner.staff || owner.subscribed;
  const [kind, setKind] = useState<Kind>("requests");
  const [units, setUnits] = useState("1");
  const [plan, setPlan] = useState(plans[0]);
  const [seats, setSeats] = useState(
    String(Math.max((owner.members ?? 0) + (owner.invites ?? 0), 2))
  );
  // When the form opened: the date checks count from it, as render must not read the clock.
  const [openedAt] = useState(() => Date.now());
  const [until, setUntil] = useState(() => inDays(30, openedAt));
  const [reason, setReason] = useState("");

  const unitCount = Number(units);
  const unitsOk = Number.isInteger(unitCount) && unitCount >= 1 && unitCount <= 1000;
  const seatCount = Number(seats);
  const seatsOk =
    owner.kind === "account" ||
    (Number.isInteger(seatCount) &&
      seatCount >= Math.max(owner.members ?? 1, 1) &&
      seatCount <= 1000);
  const untilMs = Date.parse(endOfDay(until));
  const untilOk =
    Number.isFinite(untilMs) &&
    untilMs > openedAt + 3_600_000 &&
    untilMs < openedAt + 3 * 365 * 86_400_000;
  const reasonLength = [...reason.trim()].length;
  const reasonOk = reasonLength >= 3 && reasonLength <= 1000;
  const ready = reasonOk && (kind === "plan" ? !planBlocked && untilOk && seatsOk : unitsOk);

  const amount = unitsOk ? unitCount * (kind === "pages" ? BLOCK_PAGES : BLOCK_REQUESTS) : 0;
  const fromFree = owner.kind === "account" ? owner.plan === "free" : owner.plan === "suspended";

  const ask = () => {
    const what =
      kind === "plan"
        ? `${planLabel(plan)}${owner.kind === "team" ? ` with ${seatCount} seats` : ""} until ${longDay(endOfDay(until))}`
        : `${count.format(amount)} ${kind === "pages" ? "parsed pages" : "requests"}`;
    onAsk({
      title: kind === "plan" ? `Give ${owner.label} ${what}?` : `Give ${owner.label} ${what}?`,
      body:
        kind === "plan" ? (
          <>
            <p>
              {owner.kind === "account" ? "The account" : "The team"} is on {planLabel(plan)} at
              once, without Polar
              {fromFree ? ", with a fresh 30-day request period starting now" : ""}
              {current ? `, in place of the complimentary ${planLabel(current.plan)}` : ""}. Add-ons
              cannot be bought on it.
            </p>
            <p>
              It ends by itself at the end of {longDay(endOfDay(until))} (UTC), and{" "}
              {owner.kind === "account"
                ? "the account goes back to Free"
                : "the team becomes inactive until its owner subscribes"}
              . If {owner.kind === "account" ? "they buy a plan" : "the owner subscribes"} before
              then, the subscription takes over and this ends. The owner is not emailed; tell them
              on the ticket.
            </p>
          </>
        ) : (
          <p>
            {count.format(amount)} {kind === "pages" ? "parsed pages are" : "requests are"} added to
            the one-time balance, spent after the plan&rsquo;s allowance and kept until used,
            exactly like blocks bought in Polar. Revoking takes back what is left of them. The owner
            is not emailed; tell them on the ticket.
          </p>
        ),
      button: "Give it",
      run: async () => {
        try {
          await apiFetch(token, `${base}/grants`, {
            method: "POST",
            json:
              kind === "plan"
                ? {
                    kind,
                    plan,
                    ...(owner.kind === "team" ? { seats: seatCount } : {}),
                    until: endOfDay(until),
                    reason,
                    confirm: true,
                  }
                : { kind, units: unitCount, reason, confirm: true },
          });
          await onDone(`Gave ${what}.`);
          return true;
        } catch (error) {
          onFail(error);
          return true;
        }
      },
    });
  };

  return (
    <div className="space-y-4 rounded-md border p-4">
      <RadioGroup
        value={kind}
        onValueChange={(next) => setKind(next as Kind)}
        aria-label="What to give"
        className="flex flex-wrap gap-2"
      >
        {(
          [
            ["requests", "Requests"],
            ["pages", "Parsed pages"],
            ["plan", "A plan"],
          ] as const
        ).map(([value, label]) => (
          <Radio
            key={value}
            value={value}
            className={cn(
              "rounded-md border px-3 py-1.5 text-sm focus-visible:outline-offset-2",
              kind === value
                ? "border-primary bg-selected font-medium text-selected-foreground"
                : "text-muted-foreground hover:bg-muted"
            )}
          >
            {label}
          </Radio>
        ))}
      </RadioGroup>

      {kind !== "plan" ? (
        <div className="space-y-1.5">
          <Label htmlFor="grant-units">Blocks</Label>
          <div className="flex flex-wrap items-center gap-3">
            <Input
              id="grant-units"
              field
              type="number"
              inputMode="numeric"
              min={1}
              max={1000}
              value={units}
              onChange={(event) => setUnits(event.target.value)}
              className="w-28"
              aria-describedby="grant-units-help"
            />
            <p id="grant-units-help" className="text-muted-foreground">
              {unitsOk
                ? `${count.format(amount)} ${kind === "pages" ? "parsed pages" : "requests"}, ${count.format(kind === "pages" ? BLOCK_PAGES : BLOCK_REQUESTS)} a block`
                : "1 to 1,000 blocks"}
            </p>
          </div>
          {kind === "pages" && (
            <p className="text-xs text-muted-foreground">
              Pages are only spent by layouts, which need Business or Team Business.
            </p>
          )}
        </div>
      ) : planBlocked ? (
        <p className="text-muted-foreground">
          {owner.staff
            ? owner.kind === "account"
              ? "Staff accounts are on Business already."
              : "Staff own this team, so it is complimentary already."
            : "It pays through Polar, and a subscription always wins over a complimentary plan. Change it in Polar, or give a plan once it has ended."}
        </p>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <span className="text-sm font-medium" id="grant-plan-label">
              Plan
            </span>
            <RadioGroup
              value={plan}
              onValueChange={(next) => setPlan(next as string)}
              aria-labelledby="grant-plan-label"
              className="flex flex-wrap gap-2"
            >
              {plans.map((value) => (
                <Radio
                  key={value}
                  value={value}
                  className={cn(
                    "rounded-md border px-3 py-1.5 text-sm focus-visible:outline-offset-2",
                    plan === value
                      ? "border-primary bg-selected font-medium text-selected-foreground"
                      : "text-muted-foreground hover:bg-muted"
                  )}
                >
                  {planLabel(value)}
                </Radio>
              ))}
            </RadioGroup>
          </div>
          {owner.kind === "team" && (
            <div className="space-y-1.5">
              <Label htmlFor="grant-seats">Seats</Label>
              <Input
                id="grant-seats"
                field
                type="number"
                inputMode="numeric"
                min={Math.max(owner.members ?? 1, 1)}
                max={1000}
                value={seats}
                onChange={(event) => setSeats(event.target.value)}
                className="w-28"
                aria-describedby="grant-seats-help"
              />
              <p id="grant-seats-help" className="text-xs text-muted-foreground">
                At least its {owner.members ?? 1} {owner.members === 1 ? "member" : "members"}.
                {owner.invites
                  ? ` ${owner.invites} pending ${owner.invites === 1 ? "invite needs" : "invites need"} a seat too, or ${owner.invites === 1 ? "it" : "they"} cannot be accepted.`
                  : null}
              </p>
            </div>
          )}
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="grant-until">Until the end of</Label>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id="grant-until"
                field
                type="date"
                value={until}
                min={inDays(1, openedAt)}
                onChange={(event) => setUntil(event.target.value)}
                className="w-44"
              />
              {(
                [
                  [30, "1 month"],
                  [91, "3 months"],
                  [365, "1 year"],
                ] as const
              ).map(([days, label]) => (
                <Button
                  key={days}
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setUntil(inDays(days, Date.now()))}
                >
                  {label}
                </Button>
              ))}
            </div>
            {!untilOk && (
              <p className="text-xs text-destructive-ink">
                Pick a day from tomorrow to three years ahead.
              </p>
            )}
          </div>
        </div>
      )}

      <div className="space-y-1.5">
        <Label htmlFor="grant-reason">Why</Label>
        <Textarea
          id="grant-reason"
          field
          rows={2}
          maxLength={1000}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          placeholder="Ticket #123: captures were refused for two days during the outage."
          aria-describedby="grant-reason-help"
        />
        <p id="grant-reason-help" className="text-xs text-muted-foreground">
          Kept with the grant for staff. The owner never sees it.
        </p>
      </div>
      <Button size="sm" disabled={!ready} onClick={ask}>
        Review the grant
      </Button>
    </div>
  );
}
