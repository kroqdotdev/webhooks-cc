"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import type { EndpointModeration } from "@/lib/moderation/endpoints";
import type { ModerationOverview, OrphanBan } from "@/lib/moderation/overview";
import { ApiError, apiFetch, shortDateTime } from "@/lib/support/client";
import { cn } from "@/lib/utils";
import {
  accountSpecs,
  ByLine,
  endpointSpecs,
  failureText,
  ModerationHistory,
  REPAIR_SUSPEND,
  timeLeft,
  useNow,
} from "./moderation";
import { endLabel, ModerationDialog, type DialogSpec } from "./moderation-dialog";
import { useOps } from "./ops-shell";

/*
 * /ops/moderation: everything moderated right now (suspended, timed-out and
 * banned accounts, endpoints staff turned off, bans whose account is gone),
 * where GoTrue disagrees with the database, and the sign-up block list.
 * /ops/endpoints/{slug}: one endpoint, with or without an account.
 */

type Notice = { ok: boolean; text: string } | null;

function NoticeLine({ notice }: { notice: Notice }) {
  if (!notice) return null;
  return (
    <p
      role={notice.ok ? "status" : "alert"}
      className={cn("text-sm", notice.ok ? "text-muted-foreground" : "text-destructive-ink")}
      data-testid="moderation-notice"
    >
      {notice.text}
    </p>
  );
}

function Section({
  title,
  hint,
  children,
  testId,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <section className="space-y-2" data-testid={testId}>
      <div>
        <h2 className="text-sm font-semibold">{title}</h2>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

/** Under a list cut at its first 500: how to reach the rest. */
function More({ shown, children }: { shown: boolean; children: React.ReactNode }) {
  if (!shown) return null;
  return <p className="text-xs text-muted-foreground">{children}</p>;
}

const STATUS = { suspended: "Suspended", timeout: "Timed out", banned: "Banned" } as const;

/** Numbers reads in order, so only the newest one's answer is shown. */
function newestOnly() {
  let last = 0;
  return {
    next: () => ++last,
    isNewest: (read: number) => read === last,
  };
}

export function OpsModeration() {
  const { token } = useOps();
  const router = useRouter();
  const [data, setData] = useState<ModerationOverview | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [dialog, setDialog] = useState<DialogSpec | null>(null);
  const [slug, setSlug] = useState("");
  const [domain, setDomain] = useState("");
  const [domainReason, setDomainReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [banEmail, setBanEmail] = useState("");
  /** The bans an address from an appeal matches; null while not looking one up. */
  const [found, setFound] = useState<OrphanBan[] | null>(null);
  const now = useNow();
  // Every read of the overview, a refresh or an action's answer, takes a
  // number; only the newest one is shown, so an older answer that arrives
  // late never hides a newer change.
  const [reads] = useState(newestOnly);

  const load = useCallback(async () => {
    const mine = reads.next();
    try {
      const next = await apiFetch<ModerationOverview>(token, "/api/ops/moderation");
      if (reads.isNewest(mine)) setData(next);
    } catch (error) {
      if (!reads.isNewest(mine)) return;
      setNotice({
        ok: false,
        text: error instanceof Error ? error.message : "The moderation page did not load.",
      });
    }
  }, [token, reads]);

  useEffect(() => {
    void load();
  }, [load]);

  const fail = (error: unknown) =>
    setNotice({ ok: false, text: error instanceof Error ? error.message : "The action failed." });
  const done = (message: string) => {
    setNotice({ ok: true, text: message });
    void load();
  };

  const post = async (json: Record<string, unknown>) => {
    setBusy(true);
    const mine = reads.next();
    try {
      const result = await apiFetch<{ message: string; overview: ModerationOverview | null }>(
        token,
        "/api/ops/moderation",
        { method: "POST", json }
      );
      setNotice({ ok: true, text: result.message });
      if (!result.overview) void load();
      else if (reads.isNewest(mine)) setData(result.overview);
      setFound(null);
      return null;
    } catch (error) {
      fail(error);
      return failureText(error);
    } finally {
      setBusy(false);
    }
  };

  const findBans = async () => {
    setBusy(true);
    try {
      const result = await apiFetch<{ bans: OrphanBan[] }>(token, "/api/ops/moderation", {
        method: "POST",
        json: { action: "find_bans", email: banEmail },
      });
      setFound(result.bans);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };

  const repair = async (userId: string, how: "suspend" | "unban" | "reban") => {
    if (how === "suspend" && !window.confirm(REPAIR_SUSPEND)) return;
    setBusy(true);
    try {
      const result = await apiFetch<{ message: string }>(
        token,
        `/api/ops/accounts/${userId}/moderation`,
        { method: "POST", json: { action: "repair", how, confirm: true } }
      );
      done(result.message);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };

  if (!data) {
    return (
      <div className="max-w-5xl space-y-4 p-6 lg:p-8">
        <h1 className="text-lg font-semibold">Moderation</h1>
        {notice ? <NoticeLine notice={notice} /> : <Skeleton className="h-40 w-full rounded-md" />}
      </div>
    );
  }

  return (
    <div className="max-w-5xl space-y-8 p-6 lg:p-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-lg font-semibold">Moderation</h1>
          <p className="text-sm text-muted-foreground">
            Accounts and endpoints restricted now, and who decided it. Act on an account from its
            page.
          </p>
        </div>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const value = slug.trim();
            if (value) router.push(`/ops/endpoints/${encodeURIComponent(value)}`);
          }}
        >
          <label htmlFor="endpoint-slug" className="sr-only">
            Endpoint slug
          </label>
          <Input
            id="endpoint-slug"
            value={slug}
            onChange={(event) => setSlug(event.target.value)}
            placeholder="Endpoint slug"
            className="w-48 font-mono text-xs"
            autoComplete="off"
            spellCheck={false}
          />
          <Button type="submit" size="sm" variant="outline" disabled={!slug.trim()}>
            Open
          </Button>
        </form>
      </div>

      <NoticeLine notice={notice} />

      {data.mismatches.length > 0 && (
        <Section
          title="Out of step with GoTrue"
          hint="The database and GoTrue disagree about whether these accounts may sign in."
          testId="moderation-mismatches"
        >
          <Card
            className="p-0! overflow-hidden border-dashed border-destructive/50"
            render={<ul />}
          >
            {data.mismatches.map((entry) => (
              <li
                key={entry.userId}
                className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3 text-sm first:border-t-0"
              >
                <div className="min-w-0">
                  <Link
                    href={`/ops/accounts/${entry.userId}`}
                    className="ph-no-capture font-medium text-primary hover:underline"
                  >
                    {entry.email}
                  </Link>
                  <p className="text-xs text-muted-foreground">
                    {entry.kind === "banned_not_suspended"
                      ? `GoTrue bans it${entry.bannedUntil ? ` until ${shortDateTime(entry.bannedUntil)}` : ""}, but it is not suspended here: its keys and endpoints still work.`
                      : entry.kind === "ban_end_differs"
                        ? `GoTrue's ban ends ${entry.bannedUntil ? shortDateTime(entry.bannedUntil) : "at another time"}, but the ${entry.suspendedUntil ? `timeout ends ${shortDateTime(entry.suspendedUntil)}` : "suspension lasts until lifted"}.`
                        : `Suspended here since ${shortDateTime(entry.suspendedAt!)}, but GoTrue lets it sign in.`}
                  </p>
                </div>
                <div className="flex gap-2">
                  {entry.kind === "banned_not_suspended" ? (
                    <>
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() => void repair(entry.userId, "suspend")}
                      >
                        Suspend here too
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void repair(entry.userId, "unban")}
                      >
                        Lift GoTrue&rsquo;s ban
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => void repair(entry.userId, "reban")}
                    >
                      {entry.kind === "ban_end_differs"
                        ? "Set GoTrue's ban to match"
                        : "Ban in GoTrue again"}
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </Card>
        </Section>
      )}

      <Section title="Accounts" testId="moderation-accounts">
        {data.accounts.length === 0 ? (
          <Empty>No account is suspended, timed out or banned.</Empty>
        ) : (
          <Card className="p-0! overflow-hidden" render={<ul />}>
            {data.accounts.map((account) => {
              const specs = accountSpecs({
                userId: account.id,
                email: account.email,
                token,
                done,
                fail,
              });
              return (
                <li
                  key={account.id}
                  className="grid gap-3 border-t px-4 py-3 text-sm first:border-t-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start"
                >
                  <div className="min-w-0">
                    <p>
                      <Link
                        href={`/ops/accounts/${account.id}`}
                        className="ph-no-capture font-medium text-primary hover:underline"
                      >
                        {account.email}
                      </Link>{" "}
                      <span className="text-destructive-ink">
                        {STATUS[account.status]}
                        {account.status === "timeout" && account.suspendedUntil
                          ? ` until ${endLabel(new Date(account.suspendedUntil))}, ${timeLeft(account.suspendedUntil, now)}`
                          : ""}
                      </span>
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {account.suspendedAt
                        ? `Since ${shortDateTime(account.suspendedAt)}, `
                        : "Banned without a suspension, "}
                      <ByLine entry={account.current} reportId={account.reportId} />
                      {account.endpointsOff > 0
                        ? `, ${account.endpointsOff} ${account.endpointsOff === 1 ? "endpoint" : "endpoints"} off`
                        : ""}
                    </p>
                    {account.current?.reason && (
                      <p className="ph-no-capture mt-1 line-clamp-2 whitespace-pre-line text-xs">
                        {account.current.reason}
                      </p>
                    )}
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={account.deleting}
                    title={account.deleting ? "Its deletion is under way." : undefined}
                    onClick={() =>
                      setDialog(
                        specs.lift({
                          status: account.status,
                          suspendedAt: account.suspendedAt,
                          suspendedUntil: account.suspendedUntil,
                          current: account.current,
                          reportId: account.reportId,
                          category: account.category,
                          deleting: account.deleting,
                          // A lift's notice is never held by it (lib/moderation/accounts.ts).
                          childAbuseHold: null,
                          authBannedUntil: null,
                          mismatch: null,
                          staff: false,
                          history: [],
                        })
                      )
                    }
                  >
                    {account.status === "banned" ? "Lift ban" : "Lift"}
                  </Button>
                </li>
              );
            })}
          </Card>
        )}
        <More shown={data.more.accounts}>
          Showing the newest 500. Find any other by its address under Accounts.
        </More>
      </Section>

      <Section
        title="Endpoints turned off"
        hint="Turned off by staff, on their own or from a report. Endpoints off only because their account is suspended are counted with the account."
        testId="moderation-endpoints"
      >
        {data.endpoints.length === 0 ? (
          <Empty>No endpoint is turned off.</Empty>
        ) : (
          <Card className="p-0! overflow-hidden" render={<ul />}>
            {data.endpoints.map((endpoint) => {
              const specs = endpointSpecs({
                slug: endpoint.slug,
                hasOwner: !!endpoint.owner,
                token,
                done,
                fail,
              });
              return (
                <li
                  key={endpoint.id}
                  className="grid gap-3 border-t px-4 py-3 text-sm first:border-t-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start"
                >
                  <div className="ph-no-capture min-w-0">
                    <p>
                      <Link
                        href={`/ops/endpoints/${encodeURIComponent(endpoint.slug)}`}
                        className="font-mono text-xs text-primary hover:underline"
                      >
                        {endpoint.slug}
                      </Link>
                      {endpoint.name && (
                        <span className="ml-2 text-muted-foreground">{endpoint.name}</span>
                      )}
                      <span className="ml-2 text-xs text-muted-foreground">
                        {endpoint.owner ? (
                          <Link
                            href={`/ops/accounts/${endpoint.owner.id}`}
                            className="hover:underline"
                          >
                            {endpoint.owner.email}
                          </Link>
                        ) : (
                          "no account"
                        )}
                      </span>
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Off since {shortDateTime(endpoint.disabledAt)},{" "}
                      <ByLine entry={endpoint.current} reportId={endpoint.reportId} />
                    </p>
                    {endpoint.current?.reason && (
                      <p className="mt-1 line-clamp-2 whitespace-pre-line text-xs">
                        {endpoint.current.reason}
                      </p>
                    )}
                  </div>
                  {endpoint.disabledReason === "staff" ? (
                    <Button size="sm" variant="outline" onClick={() => setDialog(specs.turnOn)}>
                      Turn on
                    </Button>
                  ) : endpoint.reportId ? (
                    <Button
                      size="sm"
                      variant="outline"
                      render={<Link href={`/ops/reports?report=${endpoint.reportId}`} />}
                    >
                      Turn on from the report
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </Card>
        )}
        <More shown={data.more.endpoints}>
          Showing the newest 500. Open any other by its slug with the lookup above.
        </More>
      </Section>

      {data.bans.length > 0 && (
        <Section
          title="Bans without an account"
          hint="The account was deleted, the address's hash stays on the ban list. Nobody can read the address back."
          testId="moderation-bans"
        >
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (banEmail.trim()) void findBans();
            }}
          >
            <label htmlFor="ban-email" className="sr-only">
              Address from an appeal
            </label>
            <Input
              id="ban-email"
              type="email"
              value={banEmail}
              onChange={(event) => {
                setBanEmail(event.target.value);
                setFound(null);
              }}
              placeholder="Address from an appeal"
              className="ph-no-capture w-64"
              autoComplete="off"
              spellCheck={false}
            />
            <Button type="submit" size="sm" variant="outline" disabled={busy || !banEmail.trim()}>
              Find its ban
            </Button>
            {found !== null && (
              <>
                <span role="status" className="text-xs text-muted-foreground">
                  {found.length === 0
                    ? "No ban without an account matches this address."
                    : found.length === 1
                      ? "This ban matches."
                      : `${found.length} bans match.`}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setFound(null);
                    setBanEmail("");
                  }}
                >
                  Show all
                </Button>
              </>
            )}
          </form>
          <p className="text-xs text-muted-foreground">
            The address is hashed with the ban key to compare; it is not stored or logged.
          </p>
          {(found ?? data.bans).length > 0 && (
            <Card className="p-0! overflow-hidden" render={<ul />}>
              {(found ?? data.bans).map((ban) => (
                <li
                  key={ban.id}
                  className="grid gap-3 border-t px-4 py-3 text-sm first:border-t-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start"
                >
                  <div className="min-w-0">
                    <p className="ph-no-capture text-xs text-muted-foreground">
                      Banned {shortDateTime(ban.createdAt)}
                      {ban.staff ? ` by ${ban.staff}` : ""}
                    </p>
                    {ban.reason && (
                      <p className="ph-no-capture mt-0.5 line-clamp-2 whitespace-pre-line text-xs">
                        {ban.reason}
                      </p>
                    )}
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      setDialog({
                        title: "Lift this ban?",
                        intro: "Its account is gone; only the address's hash is left.",
                        button: "Lift ban",
                        destructive: false,
                        category: false,
                        reasonLabel: "Why",
                        reasonPlaceholder: "The person wrote from the address and explained.",
                        reasonHint: () => "Kept in the moderation log for staff.",
                        consequences: () => [
                          "The hash leaves the ban list, so the address can sign up again.",
                          "Nobody is emailed: there is no account to email.",
                        ],
                        submit: (values) =>
                          post({
                            action: "lift_ban",
                            banId: ban.id,
                            reason: values.reason,
                            confirm: true,
                          }),
                      })
                    }
                  >
                    Lift ban
                  </Button>
                </li>
              ))}
            </Card>
          )}
          <More shown={found === null && data.more.bans}>
            Showing the newest 500 bans without an account. Find any other by its address above.
          </More>
        </Section>
      )}

      <Section
        title="Sign-up block list"
        hint="New accounts at these domains and their subdomains are refused: sign-ups and agent registrations, and no account can change its address to one there. Accounts already at them keep working."
        testId="moderation-domains"
      >
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void post({
              action: "block_domain",
              domain,
              reason: domainReason || undefined,
            }).then((failed) => {
              if (failed === null) {
                setDomain("");
                setDomainReason("");
              }
            });
          }}
        >
          <label htmlFor="block-domain" className="sr-only">
            Domain
          </label>
          <Input
            id="block-domain"
            value={domain}
            onChange={(event) => setDomain(event.target.value)}
            placeholder="example.com"
            className="w-48"
            autoComplete="off"
            spellCheck={false}
          />
          <label htmlFor="block-reason" className="sr-only">
            Why (optional)
          </label>
          <Input
            id="block-reason"
            value={domainReason}
            onChange={(event) => setDomainReason(event.target.value)}
            placeholder="Why (optional)"
            className="min-w-48 flex-1"
            maxLength={500}
          />
          <Button type="submit" size="sm" disabled={busy || !domain.trim()}>
            Block domain
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy || !domain.trim()}
            onClick={() => {
              const typed = domain.trim();
              if (window.confirm(`Let ${typed} sign up again?`))
                void post({ action: "unblock_domain", domain: typed }).then((failed) => {
                  if (failed === null) setDomain((now) => (now.trim() === typed ? "" : now));
                });
            }}
          >
            Unblock
          </Button>
        </form>
        {data.blockedDomains.length === 0 ? (
          <Empty>No domain is blocked.</Empty>
        ) : (
          <Card className="p-0! overflow-hidden" render={<ul />}>
            {data.blockedDomains.map((entry) => (
              <li
                key={entry.domain}
                className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-2.5 text-sm first:border-t-0"
              >
                <div className="min-w-0">
                  <p className="font-mono text-xs">{entry.domain}</p>
                  <p className="ph-no-capture text-xs text-muted-foreground">
                    {shortDateTime(entry.createdAt)}
                    {entry.staff ? `, ${entry.staff}` : ""}
                    {entry.reason ? `: ${entry.reason}` : ""}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(`Let ${entry.domain} sign up again?`))
                      void post({ action: "unblock_domain", domain: entry.domain });
                  }}
                >
                  Unblock
                </Button>
              </li>
            ))}
          </Card>
        )}
        <More shown={data.more.blockedDomains}>
          Showing the first 500 alphabetically. Unblock any other by typing it above.
        </More>
      </Section>

      <ModerationDialog spec={dialog} onClose={() => setDialog(null)} />
    </div>
  );
}

/** One endpoint, by slug: guest and sandbox endpoints included. */
export function EndpointInspector({ slug }: { slug: string }) {
  const { token } = useOps();
  const [endpoint, setEndpoint] = useState<EndpointModeration | null>(null);
  const [missing, setMissing] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [dialog, setDialog] = useState<DialogSpec | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await apiFetch<{ endpoint: EndpointModeration }>(
        token,
        `/api/ops/endpoints/${encodeURIComponent(slug)}`
      );
      setEndpoint(data.endpoint);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) setMissing(true);
      else
        setNotice({
          ok: false,
          text: error instanceof Error ? error.message : "The endpoint did not load.",
        });
    }
  }, [token, slug]);

  useEffect(() => {
    void load();
  }, [load]);

  const crumbs = (
    <p className="text-xs text-muted-foreground">
      <Link href="/ops/moderation" className="text-primary hover:underline">
        Moderation
      </Link>{" "}
      / <span className="ph-no-capture font-mono">{slug}</span>
    </p>
  );

  if (deleted || missing) {
    return (
      <div className="max-w-3xl space-y-3 p-6 lg:p-8">
        {crumbs}
        <h1 className="ph-no-capture font-mono text-lg font-semibold">{slug}</h1>
        {deleted ? (
          <NoticeLine notice={notice} />
        ) : (
          <p className="text-sm text-muted-foreground">No endpoint has this slug.</p>
        )}
      </div>
    );
  }
  if (!endpoint) {
    return (
      <div className="max-w-3xl space-y-3 p-6 lg:p-8">
        {crumbs}
        {notice ? <NoticeLine notice={notice} /> : <Skeleton className="h-40 w-full rounded-md" />}
      </div>
    );
  }

  const specs = endpointSpecs({
    slug: endpoint.slug,
    hasOwner: !!endpoint.owner,
    token,
    childAbuseHeld: endpoint.childAbuseHold,
    done: (message, extra) => {
      setNotice({ ok: true, text: message });
      if (extra.deleted) setDeleted(true);
      else void load();
    },
    fail: (error) => {
      setNotice({ ok: false, text: error instanceof Error ? error.message : "The action failed." });
      // A delete that failed partway left it off: show that, under the error.
      void load();
    },
  });
  const count = new Intl.NumberFormat("en-US");

  return (
    <div className="max-w-3xl space-y-5 p-6 lg:p-8" data-testid="endpoint-inspector">
      <div>
        {crumbs}
        <h1 className="ph-no-capture mt-1 font-mono text-lg font-semibold">{endpoint.slug}</h1>
        <p className="ph-no-capture text-sm text-muted-foreground">
          {endpoint.name ? `${endpoint.name}, ` : ""}
          {endpoint.url}
        </p>
      </div>

      {endpoint.disabledAt && (
        <div
          className="rounded-md border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm"
          data-testid="moderation-state"
        >
          <p className="font-semibold text-destructive-ink">
            {endpoint.disabledReason === "suspended"
              ? "Off while its account is suspended"
              : endpoint.disabledReason === "abuse"
                ? "Turned off after a report"
                : "Turned off by staff"}
          </p>
          <p className="mt-0.5 text-muted-foreground">
            Since {shortDateTime(endpoint.disabledAt)}
            {endpoint.disabledReason !== "suspended" && (
              <>
                , <ByLine entry={endpoint.current} reportId={endpoint.takedownReportId} />
              </>
            )}
            . Requests get 410 and mail is refused with 550.
          </p>
          {endpoint.current?.reason && (
            <p className="ph-no-capture mt-1.5 whitespace-pre-line">{endpoint.current.reason}</p>
          )}
        </div>
      )}

      <Card className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-sm" render={<dl />}>
        <dt className="text-muted-foreground">Owner</dt>
        <dd className="ph-no-capture">
          {endpoint.owner ? (
            <Link
              href={`/ops/accounts/${endpoint.owner.id}`}
              className="text-primary hover:underline"
            >
              {endpoint.owner.email}
            </Link>
          ) : endpoint.sandbox ? (
            "An agent's sandbox, not claimed by an account"
          ) : (
            "A guest endpoint, no account"
          )}
        </dd>
        <dt className="text-muted-foreground">Created</dt>
        <dd>{shortDateTime(endpoint.createdAt)}</dd>
        {endpoint.expiresAt && (
          <>
            <dt className="text-muted-foreground">Expires</dt>
            <dd>{shortDateTime(endpoint.expiresAt)}</dd>
          </>
        )}
        <dt className="text-muted-foreground">Captured</dt>
        <dd className="tabular-nums">
          {count.format(endpoint.requestCount)} in all,{" "}
          {endpoint.captured7d === null ? "an unknown number" : count.format(endpoint.captured7d)}{" "}
          in 7 days
        </dd>
        {endpoint.lastEmailAt && (
          <>
            <dt className="text-muted-foreground">Last email</dt>
            <dd>{shortDateTime(endpoint.lastEmailAt)}</dd>
          </>
        )}
        {endpoint.reports.length > 0 && (
          <>
            <dt className="text-muted-foreground">Reports</dt>
            <dd className="space-x-3">
              {endpoint.reports.map((report) => (
                <Link
                  key={report.id}
                  href={`/ops/reports?report=${report.id}`}
                  className="text-primary hover:underline"
                >
                  {shortDateTime(report.createdAt)} ({report.status})
                </Link>
              ))}
            </dd>
          </>
        )}
      </Card>

      <div className="flex flex-wrap gap-2" data-testid="endpoint-actions">
        {endpoint.disabledReason === "staff" ? (
          <Button size="sm" onClick={() => setDialog(specs.turnOn)}>
            Turn back on
          </Button>
        ) : endpoint.disabledReason === "abuse" ? (
          // A report's takedown is undone from the report that made it.
          endpoint.takedownReportId ? (
            <Button
              size="sm"
              variant="outline"
              render={<Link href={`/ops/reports?report=${endpoint.takedownReportId}`} />}
            >
              Turn on from the report
            </Button>
          ) : (
            <p className="self-center text-xs text-muted-foreground">
              Turned off after a report: turn it back on from that report.
            </p>
          )
        ) : (
          <Button size="sm" variant="outline" onClick={() => setDialog(specs.turnOff)}>
            {endpoint.disabledReason === "suspended" ? "Keep off after the suspension" : "Turn off"}
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          className="text-destructive-ink"
          onClick={() => setDialog(specs.remove)}
        >
          Delete
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Staff never read what it captured from here. To look, open a report for it or keep its
        requests as evidence when deleting it.
      </p>

      <NoticeLine notice={notice} />
      {endpoint.history.length > 0 && <ModerationHistory entries={endpoint.history} />}
      <ModerationDialog spec={dialog} onClose={() => setDialog(null)} />
    </div>
  );
}
