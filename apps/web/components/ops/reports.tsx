"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CodeBox } from "@/components/ui/code";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import type {
  EvidenceDetail,
  OpsEndpointReport,
  OpsEndpointReportDetail,
} from "@/lib/abuse/reports";
import { apiFetch, shortDateTime, timeAgo } from "@/lib/support/client";
import { REPORT_KINDS, type ReportKind } from "@/lib/tunnels/report-kinds";
import { cn } from "@/lib/utils";
import { useOps } from "./ops-shell";

/*
 * Operations > Reports: reports about capture endpoints (migration 00114).
 * A report opens a read-only review of the account behind the endpoint, and
 * staff can turn the endpoint off, delete it or suspend the account, each
 * confirmed here and audited by the route, with a statement of reasons to
 * the owner in staff's own words. What was captured is kept as evidence from
 * the review. Preview reports stay under Sharing.
 */

const SOURCES: Record<OpsEndpointReport["source"], string> = {
  form: "From the report form",
  email: "Reported by email",
  flag: "Flagged",
  reputation: "Reputation check",
  staff: "Recorded by staff for kept evidence",
};

const LOG_ACTIONS: Record<string, string> = {
  view_started: "Opened a review",
  view_endpoint: "Read the requests of",
  view_request: "Read request",
  view_ended: "Ended the review",
  evidence_kept: "Kept as evidence",
  evidence_viewed: "Read evidence",
  evidence_released: "Released the evidence hold",
};

function useNotice() {
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  return {
    notice,
    ok: (text: string) => setNotice({ ok: true, text }),
    fail: (error: unknown) =>
      setNotice({
        ok: false,
        text: error instanceof Error ? error.message : "Something went wrong.",
      }),
    clear: () => setNotice(null),
  };
}

function Notice({ notice }: { notice: { ok: boolean; text: string } | null }) {
  if (!notice) return null;
  return (
    <p
      role={notice.ok ? "status" : "alert"}
      className={cn("text-sm", notice.ok ? "text-muted-foreground" : "text-destructive-ink")}
    >
      {notice.text}
    </p>
  );
}

function stateOf(report: OpsEndpointReport): { text: string; bad: boolean } | null {
  if (report.owner?.suspendedAt) return { text: "account suspended", bad: true };
  if (!report.endpoint) return { text: "endpoint deleted", bad: true };
  if (report.endpoint.disabledAt) return { text: "turned off", bad: true };
  return null;
}

export function OpsReports() {
  const { token } = useOps();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const selected = searchParams.get("report");
  const [view, setView] = useState<"open" | "resolved">("open");
  const [reports, setReports] = useState<OpsEndpointReport[] | null>(null);
  const n = useNotice();

  // Drops an answer once a newer one was asked for, such as for the other view.
  const loads = useRef(0);

  const load = useCallback(async () => {
    const mine = ++loads.current;
    try {
      const data = await apiFetch<{ reports: OpsEndpointReport[] }>(
        token,
        `/api/ops/reports?view=${view}`
      );
      if (mine === loads.current) setReports(data.reports);
    } catch (error) {
      if (mine === loads.current) n.fail(error);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, view]);

  useEffect(() => {
    void load();
  }, [load]);

  const show = (next: typeof view) => {
    setReports(null);
    setView(next);
  };

  const select = (id: string | null) => {
    router.replace(id ? `${pathname}?report=${id}` : pathname, { scroll: false });
  };

  return (
    <div className="grid gap-6 p-6 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)] lg:p-8">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-lg font-semibold">Reports</h1>
          <RadioGroup
            value={view}
            onValueChange={(next) => show(next as typeof view)}
            aria-label="Reports to show"
            className="flex items-center gap-1 text-xs"
          >
            {(["open", "resolved"] as const).map((v) => (
              <Radio
                key={v}
                value={v}
                className={cn(
                  "rounded-md px-2 py-1 focus-visible:outline-offset-2",
                  view === v
                    ? "bg-selected font-medium text-selected-foreground"
                    : "text-muted-foreground hover:bg-muted"
                )}
              >
                {v === "open" ? "Open" : "Resolved"}
              </Radio>
            ))}
          </RadioGroup>
        </div>
        <p className="text-xs text-muted-foreground">
          Reports about capture endpoints and the addresses they receive mail at. Reports about
          shared previews are under{" "}
          <Link href="/ops/sharing" className="underline">
            Sharing
          </Link>
          .
        </p>
        <Notice notice={n.notice} />
        {!reports ? (
          <Skeleton className="h-32 w-full rounded-md" />
        ) : reports.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {view === "open" ? "No report is waiting." : "No resolved reports yet."}
          </p>
        ) : (
          <ul className="divide-y rounded-md border bg-card">
            {reports.map((report) => {
              const state = stateOf(report);
              return (
                <li key={report.id}>
                  <button
                    type="button"
                    onClick={() => select(report.id)}
                    aria-current={selected === report.id ? "true" : undefined}
                    className={cn(
                      "w-full space-y-0.5 px-3 py-2.5 text-left text-sm hover:bg-muted/60",
                      selected === report.id && "bg-selected text-selected-foreground"
                    )}
                  >
                    <span className="flex items-baseline justify-between gap-2">
                      <span className="font-medium">
                        {report.kind === "csam" && (
                          <span className="text-destructive-ink">Urgent: </span>
                        )}
                        {REPORT_KINDS[report.kind].label}
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {timeAgo(report.createdAt)}
                      </span>
                    </span>
                    <span className="ph-no-capture flex items-baseline justify-between gap-2 text-xs text-muted-foreground">
                      <span className="truncate font-mono">{report.slug ?? "unknown"}</span>
                      {state && (
                        <span className={cn("shrink-0", state.bad && "text-destructive-ink")}>
                          {state.text}
                        </span>
                      )}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <RecordFromEmail
          onRecorded={async (id) => {
            // From the other view, the change of view loads the list.
            if (view === "open") await load();
            else show("open");
            select(id);
          }}
        />
      </div>
      <div className="min-w-0">
        {selected ? (
          <ReportDetail key={selected} id={selected} onChanged={load} />
        ) : (
          <p className="pt-10 text-sm text-muted-foreground">Pick a report.</p>
        )}
      </div>
    </div>
  );
}

/**
 * An action waiting for staff to confirm it; `facts` asks for the
 * statement's facts. `run` does something other than posting `json`.
 */
interface Confirming {
  title: string;
  body: string;
  button: string;
  destructive: boolean;
  facts: boolean;
  json: Record<string, unknown>;
  run?: () => Promise<boolean>;
}

type Ask = (confirming: Confirming) => void;

const CONFIRM_COPY: Record<
  "turn_off" | "delete_endpoint" | "suspend" | "turn_on" | "lift_suspension",
  { title: string; body: string; button: string; destructive: boolean; facts: boolean }
> = {
  turn_off: {
    title: "Turn the endpoint off?",
    body: "It stops capturing at once (410 for requests, a permanent refusal for mail) and its destinations stop delivering. The owner can still read and delete what it captured.",
    button: "Turn off",
    destructive: true,
    facts: true,
  },
  delete_endpoint: {
    title: "Delete the endpoint?",
    body: "The endpoint and everything it captured are deleted now and cannot be brought back. Keep what you need as evidence first.",
    button: "Delete endpoint",
    destructive: true,
    facts: true,
  },
  suspend: {
    title: "Suspend the account?",
    body: "The owner cannot sign in, their API keys and agent connections are refused, every endpoint of theirs is turned off and their live shares stop. Their subscription is not touched.",
    button: "Suspend account",
    destructive: true,
    facts: true,
  },
  turn_on: {
    title: "Turn the endpoint back on?",
    body: "It captures and delivers again, unless the account is suspended: then it stays off until the suspension is lifted. Tell the owner in your reply to them.",
    button: "Turn on",
    destructive: false,
    facts: false,
  },
  lift_suspension: {
    title: "Lift the suspension?",
    body: "The owner can sign in again and the endpoints the suspension turned off come back on. Endpoints turned off after a report stay off.",
    button: "Lift suspension",
    destructive: false,
    facts: false,
  },
};

function ReportDetail({ id, onChanged }: { id: string; onChanged: () => Promise<void> }) {
  const { token } = useOps();
  const router = useRouter();
  const [report, setReport] = useState<OpsEndpointReportDetail | null>(null);
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const [facts, setFacts] = useState("");
  const [note, setNote] = useState("");
  const n = useNotice();

  const load = useCallback(async () => {
    try {
      const data = await apiFetch<{ report: OpsEndpointReportDetail }>(
        token,
        `/api/ops/reports/${id}`
      );
      setReport(data.report);
    } catch (error) {
      setMissing(true);
      n.fail(error);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, id]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (json: Record<string, unknown>): Promise<boolean> => {
    setBusy(true);
    try {
      const data = await apiFetch<{ message: string; report: OpsEndpointReportDetail | null }>(
        token,
        `/api/ops/reports/${id}`,
        { method: "POST", json }
      );
      n.ok(data.message);
      if (data.report) setReport(data.report);
      else await load();
      await onChanged();
      return true;
    } catch (error) {
      n.fail(error);
      // A failure can follow a step that was done (a delete that turned the
      // endpoint off first): show the report as it is now.
      await load();
      return false;
    } finally {
      setBusy(false);
    }
  };

  const review = async (confirmed: boolean): Promise<boolean> => {
    setBusy(true);
    try {
      const session = await apiFetch<{ id: string }>(token, "/api/ops/view-sessions", {
        method: "POST",
        json: { reportId: id, ...(confirmed ? { confirm: true } : {}) },
      });
      const endpoint = report?.endpoint ? `?endpoint=${report.endpoint.id}` : "";
      router.push(`/ops/view/${session.id}${endpoint}`);
      return true;
    } catch (error) {
      n.fail(error);
      setBusy(false);
      return false;
    }
  };

  if (!report) {
    return missing ? <Notice notice={n.notice} /> : <Skeleton className="h-64 w-full rounded-md" />;
  }

  const open = report.status === "open";
  const csam = report.kind === "csam";
  const confirm = (action: keyof typeof CONFIRM_COPY) =>
    setConfirming({ ...CONFIRM_COPY[action], json: { action } });
  const factsOk = facts.trim().length >= 20 && facts.trim().length <= 2000;

  return (
    <div className="space-y-5">
      <Card className={cn("space-y-4", csam && "border-destructive")}>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-base font-semibold">
            {csam && <span className="text-destructive-ink">Urgent: </span>}
            {REPORT_KINDS[report.kind].label}{" "}
            <span className="font-normal text-muted-foreground">{SOURCES[report.source]}</span>
          </h2>
          <span className="text-xs text-muted-foreground">
            {open
              ? `Reported ${shortDateTime(report.createdAt)}`
              : `Resolved ${report.resolvedAt ? shortDateTime(report.resolvedAt) : ""}`}
          </span>
        </div>
        {csam && open && (
          <ol className="list-decimal space-y-1 pl-5 text-sm">
            <li>
              Do not open the review. Keep the latest requests unread (under Evidence) and hold them
              for the police.
            </li>
            <li>Turn the endpoint off or suspend the account. The owner is not told.</li>
            <li>
              Report it to the police (and to Red Barnet&rsquo;s AnmeldDet in Denmark), then resolve
              as taken down.
            </li>
          </ol>
        )}
        <dl className="ph-no-capture grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
          <dt className="text-muted-foreground">Reported as</dt>
          <dd className="break-all font-mono text-xs">{report.url}</dd>
          <dt className="text-muted-foreground">Endpoint</dt>
          <dd>
            {report.endpoint ? (
              <>
                <span className="break-all font-mono text-xs">{report.endpoint.captureUrl}</span>
                {report.endpoint.name && <span> ({report.endpoint.name})</span>}
                <span className="block text-xs text-muted-foreground">
                  {report.endpoint.requestCount} captured since{" "}
                  {shortDateTime(report.endpoint.createdAt)}
                  {report.endpoint.disabledAt && (
                    <span className="text-destructive-ink">
                      , turned off {shortDateTime(report.endpoint.disabledAt)}
                      {report.endpoint.disabledReason === "suspended"
                        ? " with the account"
                        : report.endpoint.disabledReason === "staff"
                          ? " by staff on its page"
                          : " after a report"}
                    </span>
                  )}
                </span>
              </>
            ) : (
              <span className="font-mono text-xs">
                {report.slug ?? "unknown"}{" "}
                <span className="font-sans text-muted-foreground">(deleted)</span>
              </span>
            )}
          </dd>
          <dt className="text-muted-foreground">Account</dt>
          <dd>
            {report.owner ? (
              <>
                <Link href={`/ops/accounts/${report.owner.id}`} className="hover:underline">
                  {report.owner.email ?? report.owner.id}
                </Link>
                <span className="text-xs text-muted-foreground"> on {report.owner.plan}</span>
                {report.owner.staff && <span className="ml-2 text-xs">staff</span>}
                {report.owner.suspendedAt && (
                  <span className="ml-2 text-xs text-destructive-ink">
                    suspended {shortDateTime(report.owner.suspendedAt)}
                  </span>
                )}
              </>
            ) : (
              "No account (a guest or agent sandbox endpoint)"
            )}
          </dd>
          <dt className="text-muted-foreground">Details</dt>
          <dd className="whitespace-pre-wrap">{report.details}</dd>
          <dt className="text-muted-foreground">Reporter</dt>
          <dd>
            {report.reporter.name || report.reporter.email
              ? [report.reporter.name, report.reporter.email].filter(Boolean).join(", ")
              : "Anonymous"}
            {report.source === "form" && report.reporter.goodFaith
              ? ", good-faith statement given"
              : ""}
          </dd>
          {report.statementSentAt && (
            <>
              <dt className="text-muted-foreground">Statement</dt>
              <dd>Sent to the owner {shortDateTime(report.statementSentAt)}</dd>
            </>
          )}
          {report.outcome && (
            <>
              <dt className="text-muted-foreground">Outcome</dt>
              <dd>{report.outcome}</dd>
            </>
          )}
          {report.related.length > 0 && (
            <>
              <dt className="text-muted-foreground">Other reports</dt>
              <dd className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
                {report.related.map((other) => (
                  <Link
                    key={other.id}
                    href={`/ops/reports?report=${other.id}`}
                    className="hover:underline"
                  >
                    {REPORT_KINDS[other.kind].label}, {other.status}, {timeAgo(other.createdAt)}
                  </Link>
                ))}
              </dd>
            </>
          )}
        </dl>
        <Notice notice={n.notice} />
      </Card>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Review</h3>
        <p className="text-sm text-muted-foreground">
          Opens the account&rsquo;s endpoints and captures read-only for 30 minutes, without the
          owner&rsquo;s consent. Everything you open is logged below for staff; the owner&rsquo;s
          support access list does not show it.
        </p>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || !report.reviewOpen}
          onClick={() =>
            csam
              ? setConfirming({
                  title: "Open the review of a child sexual abuse report?",
                  body: "Do this only if you must: the account's captures may show the material. Keeping the latest requests unread is usually enough for the police. Opening it is logged.",
                  button: "Open the review",
                  destructive: true,
                  facts: false,
                  json: {},
                  run: () => review(true),
                })
              : void review(false)
          }
        >
          Review the account
        </Button>
        {!report.reviewOpen && (
          <p className="text-xs text-muted-foreground">
            {report.owner
              ? "A report opens its account for 30 days after its decision."
              : "No account is behind this endpoint."}
          </p>
        )}
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Act</h3>
        <div className="flex flex-wrap gap-2">
          {open && report.endpoint && !report.endpoint.disabledAt && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => confirm("turn_off")}>
              Turn off the endpoint
            </Button>
          )}
          {open && report.endpoint?.disabledReason === "suspended" && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => confirm("turn_off")}>
              Keep it off after the suspension
            </Button>
          )}
          {open && report.endpoint && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => confirm("delete_endpoint")}
            >
              Delete the endpoint
            </Button>
          )}
          {open && report.owner && !report.owner.suspendedAt && !report.owner.staff && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => confirm("suspend")}>
              Suspend the account
            </Button>
          )}
          {report.endpoint?.disabledReason === "abuse" && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => confirm("turn_on")}>
              Turn the endpoint back on
            </Button>
          )}
          {report.owner?.suspendedAt && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => confirm("lift_suspension")}
            >
              Lift the suspension
            </Button>
          )}
        </div>
        {report.endpoint?.disabledReason === "staff" && (
          <p className="text-xs text-muted-foreground">
            Staff turned the endpoint off on{" "}
            <Link
              href={`/ops/endpoints/${encodeURIComponent(report.endpoint.slug)}`}
              className="text-primary hover:underline"
            >
              its page
            </Link>
            , not from a report, so only its page turns it back on.
          </p>
        )}
        {!open && (
          <p className="text-xs text-muted-foreground">
            The report is resolved. To act again, record a new report.
          </p>
        )}
      </section>

      <Evidence report={report} busy={busy} act={act} ask={setConfirming} />

      {open && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">Resolve</h3>
          <p className="text-sm text-muted-foreground">
            A reporter who left an email is told the outcome, never the details. Resolving starts
            the evidence&rsquo;s year.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="What you did, in a few words"
              maxLength={180}
              className="max-w-sm"
              aria-label="What you did"
            />
            <Button
              size="sm"
              disabled={busy || note.trim().length < 3}
              onClick={() =>
                setConfirming({
                  title: "Resolve as taken down?",
                  body: "The report closes and no further action can be taken on it. A reporter who left an email is told it was taken down, and the evidence's year starts.",
                  button: "Resolve",
                  destructive: false,
                  facts: false,
                  json: { action: "resolve", outcome: "removed", note },
                })
              }
            >
              Resolve: taken down
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || note.trim().length < 3}
              onClick={() =>
                setConfirming({
                  title: "Resolve as left up?",
                  body: "The report closes and no further action can be taken on it. A reporter who left an email is told we found no reason to take it down. Evidence kept for it is deleted now, unless it is held for the police or a court or you acted on the report. While what you did stands, resolve it as taken down instead.",
                  button: "Resolve",
                  destructive: false,
                  facts: false,
                  json: { action: "resolve", outcome: "kept", note },
                })
              }
            >
              Resolve: left up
            </Button>
          </div>
        </section>
      )}

      {report.log.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">Review log</h3>
          <ul className="ph-no-capture space-y-1 text-xs">
            {report.log.map((entry, index) => (
              <li key={index} className="flex flex-wrap gap-x-2">
                <span className="tabular-nums text-muted-foreground">
                  {shortDateTime(entry.createdAt)}
                </span>
                <span>{entry.staff ?? "former staff"}</span>
                <span className="text-muted-foreground">
                  {LOG_ACTIONS[entry.action] ?? entry.action}
                  {entry.targetId ? ` ${entry.targetId}` : ""}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <AlertDialog
        open={confirming !== null}
        onOpenChange={(next) => {
          if (!next && !busy) setConfirming(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirming?.title}</AlertDialogTitle>
            <AlertDialogDescription>{confirming?.body}</AlertDialogDescription>
          </AlertDialogHeader>
          {confirming?.facts && (
            <div className="space-y-1.5">
              <Label htmlFor="report-facts">The facts you decided on</Label>
              <Textarea
                id="report-facts"
                field
                value={facts}
                onChange={(e) => setFacts(e.target.value)}
                maxLength={2000}
                rows={5}
                placeholder="The endpoint received logins sent by a userscript that copies them from a game's sign-in page without the players knowing."
              />
              <p className="text-xs text-muted-foreground">
                {csam
                  ? "Kept with the report. The owner is not sent a statement for child sexual abuse."
                  : "Sent to the owner as the statement of reasons, with the rule in the terms and how to contest it. Describe what you found in your own words; never quote what the endpoint captured."}
              </p>
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy || (confirming?.facts === true && !factsOk)}
              className={cn(
                confirming?.destructive &&
                  "bg-destructive text-destructive-foreground hover:bg-destructive/90"
              )}
              onClick={(event) => {
                event.preventDefault();
                if (!confirming) return;
                void (
                  confirming.run
                    ? confirming.run()
                    : act({
                        ...confirming.json,
                        confirm: true,
                        ...(confirming.facts ? { facts } : {}),
                      })
                ).then((done) => {
                  if (done) {
                    setConfirming(null);
                    setFacts("");
                  }
                });
              }}
            >
              {confirming?.button}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function Evidence({
  report,
  busy,
  act,
  ask,
}: {
  report: OpsEndpointReportDetail;
  busy: boolean;
  act: (json: Record<string, unknown>) => Promise<boolean>;
  ask: Ask;
}) {
  const { token } = useOps();
  const [detail, setDetail] = useState<EvidenceDetail | null>(null);
  const n = useNotice();
  const held = report.evidence.some((e) => e.legalHold);
  const expires = report.evidence.find((e) => e.expiresAt)?.expiresAt ?? null;

  const read = async (evidenceId: string, confirmed: boolean): Promise<boolean> => {
    try {
      const data = await apiFetch<{ evidence: EvidenceDetail }>(
        token,
        `/api/ops/reports/${report.id}/evidence/${evidenceId}${confirmed ? "?confirm=1" : ""}`
      );
      setDetail(data.evidence);
      return true;
    } catch (error) {
      n.fail(error);
      return false;
    }
  };
  const open = (evidenceId: string) =>
    report.kind === "csam"
      ? ask({
          title: "Read evidence of child sexual abuse?",
          body: "It shows the request as captured, which may be the material itself. Read it only if you must; the police can be given it unread. Reading it is logged.",
          button: "Read it",
          destructive: true,
          facts: false,
          json: {},
          run: () => read(evidenceId, true),
        })
      : void read(evidenceId, false);

  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold">Evidence</h3>
      <p className="text-sm text-muted-foreground">
        {report.evidence.length === 0
          ? "Nothing kept yet. Keep requests from the review, or the latest ones without reading them; copies stay apart from the account's retention."
          : held
            ? "Held for the police or a court until you release it."
            : expires
              ? `Deleted ${shortDateTime(expires)}, a year after the decision.`
              : "Kept until a year after the report is resolved."}
      </p>
      {report.evidence.length > 0 && (
        <>
          <ul className="ph-no-capture divide-y rounded-md border bg-card text-sm">
            {report.evidence.map((e) => (
              <li key={e.id}>
                <button
                  type="button"
                  onClick={() => open(e.id)}
                  className={cn(
                    "grid w-full grid-cols-[3.5rem_minmax(0,1fr)_auto] gap-2 px-3 py-2 text-left hover:bg-muted/60",
                    detail?.id === e.id && "bg-muted"
                  )}
                >
                  <span className="font-mono text-xs font-medium">
                    {e.kind === "email" ? "EMAIL" : e.method}
                  </span>
                  <span className="truncate font-mono text-xs">
                    {e.endpointSlug}
                    {e.path}
                  </span>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {shortDateTime(e.receivedAt)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="flex flex-wrap gap-2">
        {report.endpoint && report.status === "open" && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() =>
              ask({
                title: "Keep the latest requests without reading them?",
                body: "Copies the endpoint's latest 200 requests into the evidence, apart from its retention, without showing them to you. For child sexual abuse, and for endpoints with no account to review.",
                button: "Keep them",
                destructive: false,
                facts: false,
                json: { action: "keep_endpoint_evidence" },
              })
            }
          >
            Keep the latest unread
          </Button>
        )}
        {report.evidence.length > 0 &&
          (held ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                ask({
                  title: "Release the hold?",
                  body: report.leftUp
                    ? "The report was resolved without action, so the evidence is deleted now and cannot be brought back. Release it only once the police or the court no longer need it."
                    : "Evidence past its year is deleted overnight and cannot be brought back. Release it only once the police or the court no longer need it.",
                  button: "Release",
                  destructive: true,
                  facts: false,
                  json: { action: "hold_evidence", hold: false },
                })
              }
            >
              Release the hold
            </Button>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void act({ action: "hold_evidence", hold: true })}
            >
              Hold for the police or a court
            </Button>
          ))}
      </div>
      <Notice notice={n.notice} />
      {detail && (
        <div className="ph-no-capture space-y-3 rounded-md border p-4 text-sm">
          <p className="text-xs text-muted-foreground">
            {detail.kind === "email" ? "Email" : `${detail.method} ${detail.path}`}, received{" "}
            {shortDateTime(detail.receivedAt)} from{" "}
            <span className="font-mono">{detail.ip ?? "unknown"}</span>. Reading it was logged.
          </p>
          {detail.email && (
            <div className="space-y-1">
              <p className="font-medium">{detail.email.subject ?? "(no subject)"}</p>
              <p className="text-xs text-muted-foreground">
                From {detail.email.from.join(", ") || "unknown"} to {detail.email.to.join(", ")}
              </p>
              <CodeBox
                className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md border p-3 font-mono text-xs"
                render={<pre />}
              >
                {detail.email.text ?? "(no text part)"}
              </CodeBox>
            </div>
          )}
          {detail.headers !== null && typeof detail.headers === "object" && (
            <details>
              <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
                Headers
              </summary>
              <CodeBox
                className="mt-2 max-h-64 overflow-auto rounded-md border p-3 font-mono text-xs"
                render={<pre />}
              >
                {Object.entries(detail.headers as Record<string, unknown>)
                  .map(([key, value]) => `${key}: ${String(value)}`)
                  .join("\n")}
              </CodeBox>
            </details>
          )}
          {detail.query && <p className="break-all font-mono text-xs">?{detail.query}</p>}
          {detail.body !== null && (
            <CodeBox
              className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md border p-3 font-mono text-xs"
              render={<pre />}
            >
              {detail.body || "(empty body)"}
            </CodeBox>
          )}
        </div>
      )}
    </section>
  );
}

const EMAIL_KINDS = (Object.keys(REPORT_KINDS) as ReportKind[]).map((key) => ({
  value: key,
  label: REPORT_KINDS[key].label,
}));

function RecordFromEmail({ onRecorded }: { onRecorded: (id: string) => Promise<void> }) {
  const { token } = useOps();
  const [address, setAddress] = useState("");
  const [kind, setKind] = useState<ReportKind>("stolen_data");
  const [details, setDetails] = useState("");
  const [reporterName, setReporterName] = useState("");
  const [reporterEmail, setReporterEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const n = useNotice();

  const record = async () => {
    setBusy(true);
    try {
      const data = await apiFetch<{ id: string }>(token, "/api/ops/reports", {
        method: "POST",
        json: { address, kind, details, reporterName, reporterEmail },
      });
      setAddress("");
      setDetails("");
      setReporterName("");
      setReporterEmail("");
      n.ok("Recorded.");
      await onRecorded(data.id);
    } catch (error) {
      n.fail(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="space-y-3 text-sm">
      <div className="space-y-1">
        <h2 className="font-semibold">Record a report from an email</h2>
        <p className="text-muted-foreground">
          For a report that came to support or abuse by email. A reporter&rsquo;s email you add here
          hears the outcome; no receipt is sent.
        </p>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="email-report-address">Reported address</Label>
        <Input
          id="email-report-address"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          placeholder="https://go.webhooks.cc/w/... or name@mailhooks.cc"
          className="font-mono"
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="email-report-kind">Reported for</Label>
        <Select value={kind} onValueChange={(value) => setKind(value as ReportKind)}>
          <SelectTrigger id="email-report-kind" field className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {EMAIL_KINDS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="email-report-details">What the email says</Label>
        <Textarea
          id="email-report-details"
          field
          value={details}
          onChange={(e) => setDetails(e.target.value)}
          maxLength={4000}
          rows={3}
        />
      </div>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
        <Input
          value={reporterName}
          onChange={(e) => setReporterName(e.target.value)}
          placeholder="Reporter's name (optional)"
          aria-label="Reporter's name"
        />
        <Input
          value={reporterEmail}
          onChange={(e) => setReporterEmail(e.target.value)}
          placeholder="Reporter's email (optional)"
          aria-label="Reporter's email"
          type="email"
        />
      </div>
      <Button
        size="sm"
        disabled={busy || !address.trim() || details.trim().length < 10}
        onClick={() => void record()}
      >
        Record the report
      </Button>
      <Notice notice={n.notice} />
    </Card>
  );
}
