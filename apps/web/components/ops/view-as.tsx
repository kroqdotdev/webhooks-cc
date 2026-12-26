"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { apiFetch, ApiError, shortDateTime } from "@/lib/support/client";
import { cn } from "@/lib/utils";
import { useOps } from "./ops-shell";
import { CodeBox } from "@/components/ui/code";
import { Radio, RadioGroup } from "@/components/ui/radio-group";

interface Session {
  id: string;
  /** The ticket that allows the view, or null for a report's review. */
  ticketNumber: number | null;
  reportId: string | null;
  expiresAt: string;
  account: { email: string; name: string | null; homeSite: string };
}

interface Endpoint {
  id: string;
  slug: string;
  name: string | null;
  site: string;
  requestCount: number;
}

interface RequestRow {
  id: string;
  method: string;
  path: string;
  kind: "http" | "email";
  receivedAt: string;
  size: number;
  email: { subject: string | null; from: string | null } | null;
}

interface RequestDetail {
  id: string;
  method: string;
  path: string;
  kind: "http" | "email";
  receivedAt: string;
  query: string | null;
  headers: Record<string, string> | null;
  body: string | null;
  signature: { verified: boolean; error: string | null } | null;
  email: {
    subject: string | null;
    from: string[];
    to: string[];
    text: string | null;
    attachments: { filename: string | null; contentType: string | null; size: number | null }[];
  } | null;
}

function minutesLeft(iso: string): number {
  return Math.max(0, Math.round((new Date(iso).getTime() - Date.now()) / 60_000));
}

/** Where a view returns to: its ticket, or the report under review. */
function backTo(session: Session | null): string {
  if (session?.reportId) return `/ops/reports?report=${session.reportId}`;
  if (session?.ticketNumber) return `/ops/tickets/${session.ticketNumber}`;
  return "/ops/tickets";
}

/**
 * The read-only view of an account, under the ochre band. It reads through
 * the view routes only, which check on every call that the session is live
 * and what allows it still holds (the user's grant on a ticket, or a report
 * about one of the account's endpoints), and log each endpoint and request
 * opened: for the user to see on a ticket's view, for staff only on a
 * report's review. The one thing a review writes is evidence: copies of
 * requests kept for the report, apart from the account's retention.
 */
export function ViewAs({
  sessionId,
  initialEndpointId = null,
}: {
  sessionId: string;
  /** The endpoint to open first, such as the one a report is about. */
  initialEndpointId?: string | null;
}) {
  const { token } = useOps();
  const router = useRouter();
  const [session, setSession] = useState<Session | null>(null);
  const [endpoints, setEndpoints] = useState<Endpoint[]>([]);
  const [endpointId, setEndpointId] = useState<string | null>(null);
  const [requests, setRequests] = useState<RequestRow[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [detail, setDetail] = useState<RequestDetail | null>(null);
  const [ended, setEnded] = useState<string | null>(null);
  const [kept, setKept] = useState<string | null>(null);
  const [keeping, setKeeping] = useState(false);
  const [, setTick] = useState(0);
  // Drops the answer for a request once another request or endpoint was picked.
  const opens = useRef(0);

  /** Ends the view when the server says it ended; any other failure is `show`n where it happened. */
  const handle = useCallback((error: unknown, show: (text: string) => void) => {
    const text = error instanceof Error ? error.message : "The view could not be loaded.";
    if (error instanceof ApiError && (error.status === 410 || error.code === "view_ended")) {
      setEnded(text);
    } else {
      show(text);
    }
  }, []);

  useEffect(() => {
    void apiFetch<{ session: Session; endpoints: Endpoint[] }>(
      token,
      `/api/ops/view-sessions/${sessionId}`
    )
      .then((data) => {
        setSession(data.session);
        setEndpoints(data.endpoints);
        const first =
          data.endpoints.find((endpoint) => endpoint.id === initialEndpointId) ?? data.endpoints[0];
        setEndpointId(first?.id ?? null);
      })
      .catch((error) => handle(error, setEnded));
  }, [token, sessionId, initialEndpointId, handle]);

  useEffect(() => {
    if (!endpointId || ended) return;
    let cancelled = false;
    opens.current++;
    setRequests(null);
    setListError(null);
    setDetail(null);
    setKept(null);
    void apiFetch<RequestRow[]>(
      token,
      `/api/ops/view-sessions/${sessionId}/endpoints/${endpointId}`
    )
      .then((rows) => {
        if (!cancelled) setRequests(rows);
      })
      .catch((error) => {
        if (!cancelled) handle(error, setListError);
      });
    return () => {
      cancelled = true;
    };
  }, [token, sessionId, endpointId, ended, handle]);

  // The band's countdown, and the end of the view when it runs out.
  useEffect(() => {
    if (!session) return;
    const timer = setInterval(() => {
      setTick((value) => value + 1);
      if (new Date(session.expiresAt).getTime() <= Date.now()) {
        setEnded(
          `This view ran out after 30 minutes. Open a new one from the ${session.reportId ? "report" : "ticket"}.`
        );
      }
    }, 30_000);
    return () => clearInterval(timer);
  }, [session]);

  const openRequest = async (id: string) => {
    const mine = ++opens.current;
    setKept(null);
    try {
      const opened = await apiFetch<RequestDetail>(
        token,
        `/api/ops/view-sessions/${sessionId}/requests/${id}`
      );
      if (mine === opens.current) setDetail(opened);
    } catch (error) {
      if (mine !== opens.current) return;
      setDetail(null);
      handle(error, setKept);
    }
  };

  const exit = async () => {
    try {
      await apiFetch(token, `/api/ops/view-sessions/${sessionId}`, { method: "DELETE" });
    } catch {
      // Ending is best effort; the session runs out on its own.
    }
    router.push(backTo(session));
  };

  // A review's evidence: copies of requests kept with the report.
  const keep = async (requestIds: string[]) => {
    if (!session?.reportId || requestIds.length === 0) return;
    setKeeping(true);
    try {
      const data = await apiFetch<{ message: string }>(
        token,
        `/api/ops/reports/${session.reportId}`,
        { method: "POST", json: { action: "keep_evidence", requestIds } }
      );
      setKept(data.message);
    } catch (error) {
      setKept(error instanceof Error ? error.message : "The requests could not be kept.");
    } finally {
      setKeeping(false);
    }
  };

  const review = !!session?.reportId;

  const name = session?.account.name?.trim() || session?.account.email || "this account";

  return (
    <div className="flex min-h-[calc(100vh-4rem)] flex-col">
      <div
        role="status"
        className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-staff-line bg-staff-wash px-5 py-2.5 text-sm text-staff"
      >
        <span className="ph-no-capture">
          {session ? (
            <>
              {review ? (
                <>
                  You are reviewing <b>{name}</b>&rsquo;s account for a report of abuse. Read-only,
                  logged for staff; the owner is not shown this review.{" "}
                </>
              ) : (
                <>
                  You are viewing <b>{name}</b>&rsquo;s account as support. Read-only, for ticket{" "}
                  <span className="font-mono">#{session.ticketNumber}</span>.{" "}
                </>
              )}
              {ended
                ? "This view has ended."
                : `This view ends in ${minutesLeft(session.expiresAt)} minutes.`}
            </>
          ) : (
            "Opening a read-only view..."
          )}
        </span>
        <span className="flex-1" />
        <Button
          size="sm"
          variant="outline"
          className="h-8 border-staff-line bg-background text-staff hover:bg-background/80"
          onClick={() => void exit()}
        >
          {review ? "Back to the report" : "Back to the ticket"}
        </Button>
      </div>

      {ended ? (
        <div className="mx-auto max-w-md space-y-3 p-10 text-center">
          <p className="text-sm">{ended}</p>
          {session && (
            <Button variant="outline" render={<Link href={backTo(session)} />}>
              {review ? "Back to the report" : "Back to the ticket"}
            </Button>
          )}
        </div>
      ) : !session ? (
        <div className="p-6">
          <Skeleton className="h-40 w-full rounded-md" />
        </div>
      ) : (
        <div className="grid flex-1 lg:grid-cols-[14rem_minmax(0,22rem)_minmax(0,1fr)]">
          <nav aria-label="Endpoints" className="border-b bg-card p-2 lg:border-b-0 lg:border-r">
            {endpoints.length === 0 ? (
              <p className="p-2 text-sm text-muted-foreground">No endpoints.</p>
            ) : (
              <RadioGroup
                value={endpointId}
                onValueChange={(next) => setEndpointId(next as string)}
                aria-label="Endpoint to view"
                className="ph-no-capture flex flex-col gap-0.5"
              >
                {endpoints.map((endpoint) => (
                  <Radio
                    key={endpoint.id}
                    value={endpoint.id}
                    className={cn(
                      "w-full truncate rounded-md px-3 py-1.5 text-left text-sm focus-visible:outline-offset-2",
                      endpoint.id === endpointId
                        ? "bg-selected font-medium text-selected-foreground"
                        : "text-muted-foreground hover:bg-muted"
                    )}
                  >
                    {endpoint.name || endpoint.slug}
                  </Radio>
                ))}
              </RadioGroup>
            )}
          </nav>

          <section aria-label="Requests" className="border-b lg:border-b-0 lg:border-r">
            {listError ? (
              <p role="alert" className="p-4 text-sm text-destructive-ink">
                {listError}
              </p>
            ) : requests === null ? (
              <div className="p-4">
                <Skeleton className="h-20 w-full rounded-md" />
              </div>
            ) : requests.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">Nothing captured.</p>
            ) : (
              <>
                {review && (
                  <div className="flex items-center justify-between gap-2 border-b px-3 py-2 text-xs text-muted-foreground">
                    <span>The latest {requests.length}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      disabled={keeping}
                      onClick={() => void keep(requests.map((row) => row.id))}
                    >
                      Keep all as evidence
                    </Button>
                  </div>
                )}
                <ul className="ph-no-capture">
                  {requests.map((row) => (
                    <li key={row.id} className="border-t first:border-t-0">
                      <button
                        type="button"
                        onClick={() => void openRequest(row.id)}
                        className={cn(
                          "grid w-full grid-cols-[3.5rem_minmax(0,1fr)_auto] gap-2 px-3 py-2 text-left text-sm hover:bg-muted/60",
                          detail?.id === row.id && "bg-muted"
                        )}
                      >
                        <span
                          className={cn(
                            "font-mono text-xs font-medium",
                            row.kind === "email" ? "text-kind-email" : "text-method-post"
                          )}
                        >
                          {row.kind === "email" ? "EMAIL" : row.method}
                        </span>
                        <span className="truncate">{row.email?.subject ?? row.path}</span>
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {new Date(row.receivedAt).toISOString().slice(11, 16)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>

          <section aria-label="Request" className="min-w-0 p-5">
            {!detail ? (
              <div className="space-y-2">
                <p className="text-sm text-muted-foreground">
                  {review
                    ? "Pick a request. Each one you open is logged with the report."
                    : `Pick a request. Each one you open is listed in ${name}\u2019s access log.`}
                </p>
                {kept && <p className="text-sm">{kept}</p>}
              </div>
            ) : (
              <div className="ph-no-capture space-y-4 text-sm">
                {review && (
                  <div className="flex flex-wrap items-center gap-3">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={keeping}
                      onClick={() => void keep([detail.id])}
                    >
                      Keep as evidence
                    </Button>
                    {kept && <span className="text-xs text-muted-foreground">{kept}</span>}
                  </div>
                )}
                <p className="text-xs text-muted-foreground">
                  {detail.kind === "email" ? "Email" : `${detail.method} ${detail.path}`}, received{" "}
                  {shortDateTime(detail.receivedAt)}
                  {detail.signature &&
                    `, signature ${detail.signature.verified ? "verified" : `failed${detail.signature.error ? ` (${detail.signature.error})` : ""}`}`}
                </p>
                {detail.email && (
                  <div className="space-y-2">
                    <h2 className="text-base font-semibold">
                      {detail.email.subject ?? "(no subject)"}
                    </h2>
                    <p className="text-xs text-muted-foreground">
                      From {detail.email.from.join(", ") || "unknown"} to{" "}
                      {detail.email.to.join(", ")}
                    </p>
                    <CodeBox
                      className="max-h-[50vh] overflow-auto whitespace-pre-wrap rounded-md border p-3 font-mono text-xs"
                      render={<pre />}
                    >
                      {detail.email.text ?? "(no text part)"}
                    </CodeBox>
                    {detail.email.attachments.length > 0 && (
                      <p className="text-xs text-muted-foreground">
                        Attachments:{" "}
                        {detail.email.attachments
                          .map(
                            (attachment) => attachment.filename ?? attachment.contentType ?? "file"
                          )
                          .join(", ")}
                      </p>
                    )}
                  </div>
                )}
                {detail.headers && (
                  <details open={detail.kind === "http"}>
                    <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
                      Headers
                    </summary>
                    <CodeBox
                      className="mt-2 max-h-64 overflow-auto rounded-md border p-3 font-mono text-xs"
                      render={<pre />}
                    >
                      {Object.entries(detail.headers)
                        .map(([key, value]) => `${key}: ${value}`)
                        .join("\n")}
                    </CodeBox>
                  </details>
                )}
                {detail.query && <p className="font-mono text-xs">?{detail.query}</p>}
                {detail.body !== null && (
                  <CodeBox
                    className="max-h-[50vh] overflow-auto whitespace-pre-wrap rounded-md border p-3 font-mono text-xs"
                    render={<pre />}
                  >
                    {detail.body || "(empty body)"}
                  </CodeBox>
                )}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
