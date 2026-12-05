"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import type { TeamDetail, TeamSummary } from "@/lib/ops/teams";
import { apiFetch, shortDateTime, shortDay } from "@/lib/support/client";
import { cn } from "@/lib/utils";
import { CopyValue, count, planLabel } from "./admin-parts";
import { CompGrantsPanel, longDay } from "./comp-grants";
import { useOps } from "./ops-shell";

/*
 * Operations > Teams: find a team by name or id, and its page: who is in it,
 * what it pays for and uses, what is shared with it, and comp grants.
 */

const STATE_LABEL: Record<TeamSummary["state"], string> = {
  subscribed: "Subscribed",
  complimentary: "Complimentary",
  suspended: "Inactive",
};

function StateText({ state }: { state: TeamSummary["state"] }) {
  return (
    <span className={cn(state === "suspended" ? "text-muted-foreground" : "text-foreground")}>
      {STATE_LABEL[state]}
    </span>
  );
}

export function TeamSearch() {
  const { token } = useOps();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<TeamSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // A slower answer to an earlier query must not replace a later one's.
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const found = await apiFetch<TeamSummary[]>(
          token,
          `/api/ops/teams?q=${encodeURIComponent(query)}`
        );
        if (!current) return;
        setResults(found);
        setError(null);
      } catch (searchError) {
        if (!current) return;
        setError(searchError instanceof Error ? searchError.message : "The search failed.");
      }
    }, 250);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query, token]);

  return (
    <div className="max-w-4xl space-y-4 p-6 lg:p-8">
      <h1 className="text-lg font-semibold">Teams</h1>
      <label htmlFor="team-search" className="sr-only">
        Search teams
      </label>
      <Input
        id="team-search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Team name or id"
        autoFocus
      />
      {error && <p className="text-sm text-destructive-ink">{error}</p>}
      {results === null ? (
        <Skeleton className="h-24 w-full rounded-md" />
      ) : results.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {query.trim() ? "No team matches." : "No teams yet."}
        </p>
      ) : (
        <Card className="p-0! overflow-hidden ph-no-capture" render={<ul />}>
          {results.map((team) => (
            <li key={team.id} className="border-t first:border-t-0">
              <Link
                href={`/ops/teams/${team.id}`}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-0.5 px-4 py-2.5 text-sm hover:bg-muted/60 sm:grid-cols-[minmax(0,1fr)_auto_auto_auto]"
              >
                <span className="min-w-0 truncate">
                  {team.name}
                  {team.owner && <span className="text-muted-foreground"> ({team.owner})</span>}
                </span>
                <span className="text-xs">
                  <StateText state={team.state} />
                  {team.state !== "suspended" && (
                    <span className="text-muted-foreground">
                      , {team.business ? "Team Business" : "Teams"}
                    </span>
                  )}
                </span>
                <span className="hidden text-xs tabular-nums text-muted-foreground sm:inline">
                  {team.members} {team.members === 1 ? "member" : "members"}
                </span>
                <span className="hidden text-xs tabular-nums text-muted-foreground sm:inline">
                  {shortDay(team.createdAt)}
                </span>
              </Link>
            </li>
          ))}
        </Card>
      )}
    </div>
  );
}

function Facts({ children }: { children: ReactNode }) {
  return (
    <Card className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm" render={<dl />}>
      {children}
    </Card>
  );
}

function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{term}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

function subscriptionText(team: TeamDetail): string {
  if (team.staffOwned && !team.billing.subscriptionId) {
    return "Complimentary while staff own it";
  }
  if (team.comp) return `Complimentary until ${longDay(team.comp.until)}`;
  if (!team.billing.subscriptionStatus) return "None, so the team is inactive";
  const interval = team.billing.interval === "year" ? "annual" : "monthly";
  return `${team.billing.subscriptionStatus}, ${interval}${team.billing.cancelAtPeriodEnd ? ", ends at period end" : ""}`;
}

export function TeamInspector({ id }: { id: string }) {
  const { token } = useOps();
  const [team, setTeam] = useState<TeamDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setTeam(await apiFetch<TeamDetail>(token, `/api/ops/teams/${id}`));
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "The team could not be loaded.");
    }
  }, [token, id]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!team) {
    return (
      <div className="p-6 lg:p-8">
        {error ? (
          <p role="alert" className="text-sm text-destructive-ink">
            {error}
          </p>
        ) : (
          <Skeleton className="h-40 w-full rounded-md" />
        )}
      </div>
    );
  }

  const owner = team.members.find((member) => member.role === "owner");
  const allowance = team.usage.requestLimit + team.usage.blockRequests;
  const plan = team.business ? "team_business" : "team";

  return (
    <div className="max-w-6xl p-6 lg:p-8">
      <p className="text-xs text-muted-foreground">
        <Link href="/ops/teams" className="text-primary hover:underline">
          Teams
        </Link>{" "}
        / <span className="ph-no-capture">{team.name}</span>
      </p>
      <h1 className="ph-no-capture mt-1 text-2xl font-semibold">{team.name}</h1>
      <p className="text-sm text-muted-foreground">
        <StateText state={team.state} />
        {team.state !== "suspended" && `, ${planLabel(plan)}`}, made {shortDay(team.createdAt)}
        {owner && (
          <>
            , owned by{" "}
            <Link
              href={`/ops/accounts/${owner.userId}`}
              className="ph-no-capture text-primary hover:underline"
            >
              {owner.email}
            </Link>
          </>
        )}
      </p>

      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0 space-y-6">
          <section className="space-y-2">
            <h2 className="text-sm font-semibold">
              Members{" "}
              <span className="font-normal tabular-nums text-muted-foreground">
                {team.members.length} of {team.billing.seats} seats
              </span>
            </h2>
            <Card className="p-0! overflow-hidden ph-no-capture" render={<ul />}>
              {team.members.map((member) => (
                <li key={member.userId} className="border-t first:border-t-0">
                  <Link
                    href={`/ops/accounts/${member.userId}`}
                    className="flex flex-wrap items-center justify-between gap-x-4 gap-y-0.5 px-4 py-2.5 text-sm hover:bg-muted/60"
                  >
                    <span className="min-w-0 break-all">
                      {member.email}
                      {member.name && (
                        <span className="text-muted-foreground"> ({member.name})</span>
                      )}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {member.role}, joined {shortDay(member.joinedAt)}
                    </span>
                  </Link>
                </li>
              ))}
            </Card>
          </section>

          <section className="space-y-2">
            <h2 className="text-sm font-semibold">
              Invites waiting{" "}
              <span className="font-normal tabular-nums text-muted-foreground">
                {team.invites.length}
              </span>
            </h2>
            {team.invites.length === 0 ? (
              <p className="text-sm text-muted-foreground">None.</p>
            ) : (
              <Card className="p-0! overflow-hidden ph-no-capture" render={<ul />}>
                {team.invites.map((invite) => (
                  <li
                    key={invite.id}
                    className="flex flex-wrap items-center justify-between gap-x-4 gap-y-0.5 border-t px-4 py-2.5 text-sm first:border-t-0"
                  >
                    <span className="min-w-0 break-all">{invite.email}</span>
                    <span className="text-xs text-muted-foreground">
                      sent {shortDay(invite.createdAt)}
                      {invite.invitedBy ? ` by ${invite.invitedBy}` : ""}
                    </span>
                  </li>
                ))}
              </Card>
            )}
          </section>

          <section className="space-y-2">
            <h2 className="text-sm font-semibold">
              Endpoints shared with it{" "}
              <span className="font-normal tabular-nums text-muted-foreground">
                {team.endpoints.length}
              </span>
            </h2>
            {team.endpoints.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                None. Captures are billed to the team only for endpoints shared with it.
              </p>
            ) : (
              <Card className="p-0! overflow-x-auto ph-no-capture">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-muted/60 text-xs text-muted-foreground">
                      <th scope="col" className="px-3 py-2 text-left font-medium">
                        Endpoint
                      </th>
                      <th scope="col" className="px-3 py-2 text-left font-medium">
                        Owner
                      </th>
                      <th scope="col" className="px-3 py-2 text-right font-medium">
                        Shared
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {team.endpoints.map((endpoint) => (
                      <tr key={endpoint.id} className="border-t">
                        <th scope="row" className="px-3 py-2 text-left font-normal">
                          <span className="font-mono text-xs">{endpoint.slug}</span>
                          {endpoint.name && (
                            <span className="ml-2 text-muted-foreground">{endpoint.name}</span>
                          )}
                        </th>
                        <td className="px-3 py-2">
                          {endpoint.ownerId ? (
                            <Link
                              href={`/ops/accounts/${endpoint.ownerId}`}
                              className="text-primary hover:underline"
                            >
                              {endpoint.ownerEmail ?? "an account"}
                            </Link>
                          ) : (
                            <span className="text-muted-foreground">–</span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-right text-muted-foreground">
                          {shortDay(endpoint.sharedAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Card>
            )}
          </section>

          <CompGrantsPanel
            owner={{
              kind: "team",
              id: team.id,
              label: team.name,
              plan: team.state === "suspended" ? "suspended" : plan,
              members: team.members.length,
              invites: team.invites.length,
              staff: team.staffOwned,
              subscribed: team.billing.subscriptionId !== null,
            }}
            grants={team.grants}
            current={team.comp}
            credits={{ requests: team.usage.creditRequests, pages: team.usage.creditPages }}
            onChanged={load}
          />
        </div>

        <aside className="space-y-4">
          <Facts>
            <Fact term="Subscription">{subscriptionText(team)}</Fact>
            <Fact term="Seats">
              {team.billing.seats}
              {team.billing.pendingSeats !== null &&
                team.billing.pendingSeats !== team.billing.seats && (
                  <span className="text-muted-foreground">
                    , {team.billing.pendingSeats} from the renewal
                  </span>
                )}
            </Fact>
            {team.billing.pendingPlan && (
              <Fact term="Pending plan">{planLabel(team.billing.pendingPlan)}</Fact>
            )}
            <Fact term="Requests">
              <span className="tabular-nums">
                {count.format(team.usage.requestsUsed)} of {count.format(allowance)}
              </span>
            </Fact>
            <Fact term="One-time">
              <span className="tabular-nums">
                {count.format(team.usage.creditRequests)} requests,{" "}
                {count.format(team.usage.creditPages)} pages
              </span>
            </Fact>
            <Fact term="Pages used">
              <span className="tabular-nums">{count.format(team.usage.pagesUsed)}</span>
            </Fact>
            <Fact term="Overage">{team.usage.overageActive ? "On" : "Off"}</Fact>
            <Fact term="Period ends">
              {team.billing.periodEnd ? shortDateTime(team.billing.periodEnd) : "–"}
            </Fact>
          </Facts>
          <Card className="space-y-3 text-sm">
            <h2 className="font-semibold">Polar</h2>
            <dl className="space-y-2">
              <div>
                <dt className="text-muted-foreground">Customer</dt>
                <dd>
                  {team.billing.customerId ? (
                    <CopyValue
                      value={team.billing.customerId}
                      href={team.billing.customerUrl}
                      hrefLabel="Open in Polar"
                    />
                  ) : (
                    "None"
                  )}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Subscription</dt>
                <dd>
                  {team.billing.subscriptionId ? (
                    <CopyValue
                      value={team.billing.subscriptionId}
                      href={team.billing.subscriptionUrl}
                      hrefLabel="Open in Polar"
                    />
                  ) : (
                    "None"
                  )}
                </dd>
              </div>
            </dl>
          </Card>
          <Card className="space-y-1 text-sm">
            <h2 className="font-semibold">Team id</h2>
            <CopyValue value={team.id} />
          </Card>
        </aside>
      </div>
    </div>
  );
}
