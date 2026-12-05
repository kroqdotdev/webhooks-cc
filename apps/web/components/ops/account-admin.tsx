"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import type { AccountAdmin as AccountAdminData, AdminConnection } from "@/lib/ops/account-admin";
import { apiFetch, shortDateTime, shortDay, timeAgo } from "@/lib/support/client";
import {
  ActionResult,
  ConfirmDialog,
  CopyValue,
  useActionNotice,
  type Confirmation,
} from "./admin-parts";
import { CompGrantsPanel } from "./comp-grants";
import { useOps } from "./ops-shell";

/*
 * Account administration on the ops account page: how the account signs in
 * and pays (overview), who can reach it and taking that away (access), and
 * what staff gave it without Polar (billing). Loaded on its own so the
 * account page does not wait for GoTrue and Polar.
 */

type Section = "overview" | "access" | "billing";

interface Done {
  message: string;
  warnings: string[];
  emailed: boolean | null;
}

function emailedNote(emailed: boolean | null): string[] {
  if (emailed === false) return ["The notice to the owner did not go. Tell them on a ticket."];
  return [];
}

export function AccountAdmin({
  userId,
  tab,
  onChanged,
}: {
  userId: string;
  /** The account page's tab: each shows its own part. */
  tab: string;
  /** Reloads the rest of the account page after a change to its plan or credits. */
  onChanged?: () => Promise<void> | void;
}) {
  const { token } = useOps();
  const [data, setData] = useState<AccountAdminData | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await apiFetch<AccountAdminData>(token, `/api/ops/accounts/${userId}/admin`));
      setError(null);
    } catch (loadError) {
      setError(
        loadError instanceof Error ? loadError.message : "Account administration did not load."
      );
    }
  }, [token, userId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (tab !== "overview" && tab !== "access" && tab !== "billing") return null;
  if (!data) {
    return error ? (
      <p role="alert" className="text-sm text-destructive-ink">
        {error}
      </p>
    ) : (
      <Skeleton className="h-32 w-full rounded-md" />
    );
  }

  const section = tab as Section;
  const refresh = async () => {
    await load();
    await onChanged?.();
  };

  return (
    <>
      {error && (
        <p role="alert" className="text-sm text-destructive-ink">
          {error} What is shown below may be out of date; reload the page.
        </p>
      )}
      {section === "overview" && <SignInCard userId={userId} data={data} onChanged={refresh} />}
      {section === "access" && <AccessCard userId={userId} data={data} onChanged={refresh} />}
      {section === "billing" && (
        <>
          <PolarCard data={data} />
          <CompGrantsPanel
            owner={{
              kind: "account",
              id: userId,
              label: data.email,
              plan: data.plan,
              staff: data.staff,
              subscribed: data.polar.subscriptionId !== null,
            }}
            grants={data.grants}
            current={data.comp}
            credits={data.credits}
            onChanged={refresh}
          />
        </>
      )}
    </>
  );
}

function Facts({ children }: { children: ReactNode }) {
  return (
    <dl className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-6 gap-y-2 text-sm">{children}</dl>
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

function PolarCard({ data }: { data: AccountAdminData }) {
  const { polar } = data;
  return (
    <Card className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold">Polar</h2>
        <span className="text-xs text-muted-foreground">
          {polar.sandbox ? "Sandbox organisation" : "Production organisation"}
        </span>
      </div>
      <Facts>
        <Fact term="Customer">
          {polar.customerId ? (
            <CopyValue
              value={polar.customerId}
              href={polar.customerUrl}
              hrefLabel="Open in Polar"
            />
          ) : (
            <span className="text-muted-foreground">None yet: made at the first checkout.</span>
          )}
        </Fact>
        <Fact term="Subscription">
          {polar.subscriptionId ? (
            <CopyValue
              value={polar.subscriptionId}
              href={polar.subscriptionUrl}
              hrefLabel="Open in Polar"
            />
          ) : (
            <span className="text-muted-foreground">None</span>
          )}
        </Fact>
      </Facts>
      {(polar.customerId || polar.subscriptionId) && !polar.customerUrl && (
        <p className="text-xs text-muted-foreground">
          Polar did not name the organisation, so there are no links. Search for the id in
          Polar&rsquo;s dashboard.
        </p>
      )}
    </Card>
  );
}

function SignInCard({
  userId,
  data,
  onChanged,
}: {
  userId: string;
  data: AccountAdminData;
  onChanged: () => Promise<void>;
}) {
  const { token } = useOps();
  const n = useActionNotice();
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const passwordSignIn = data.providers.length === 0 || data.providers.includes("email");

  const send = async (json: Record<string, unknown>) => {
    try {
      const done = await apiFetch<Done>(token, `/api/ops/accounts/${userId}/sign-in`, {
        method: "POST",
        json: { ...json, confirm: true },
      });
      n.ok(done.message, done.warnings);
      await onChanged();
      return true;
    } catch (error) {
      n.fail(error);
      return true;
    }
  };

  const resend = () =>
    setConfirmation({
      title: "Send the confirmation email again?",
      body: (
        <p>
          GoTrue sends its sign-up confirmation to {data.email} again. The account stays as it is
          until they click it. GoTrue refuses a second email to the same address within a minute.
        </p>
      ),
      button: "Send it",
      run: () => send({ action: "resend_confirmation" }),
    });

  const reset = () =>
    setConfirmation({
      title: "Send a password reset link?",
      body: (
        <>
          <p>
            {data.email} gets the same link as from &ldquo;Forgot password&rdquo; on the login page.
            It works once, for an hour, and lets whoever reads that mailbox set a new password.
          </p>
          <p>Nothing changes until they use it. Their current password keeps working until then.</p>
        </>
      ),
      button: "Send the link",
      run: () => send({ action: "password_reset" }),
    });

  return (
    <Card className="space-y-4">
      <h2 className="text-sm font-semibold">Sign-in</h2>
      <Facts>
        <Fact term="Email">
          <span className="ph-no-capture break-all">{data.email}</span>{" "}
          {data.emailConfirmedAt ? (
            <span className="text-muted-foreground">
              confirmed {shortDay(data.emailConfirmedAt)}
            </span>
          ) : (
            <span className="font-medium text-destructive-ink">not confirmed</span>
          )}
        </Fact>
        <Fact term="Signs in with">
          {data.providers.length > 0
            ? data.providers
                .map((p) => (p === "email" ? "password" : p.charAt(0).toUpperCase() + p.slice(1)))
                .join(", ")
            : "Password"}
        </Fact>
        <Fact term="Signed up">
          {data.createdAt ? shortDateTime(data.createdAt) : "–"} on{" "}
          {data.homeSite === "mailhooks" ? "mailhooks.cc" : "webhooks.cc"}
          <span className="text-muted-foreground"> (home site, where its emails link)</span>
        </Fact>
        <Fact term="Last sign-in">{data.lastSignInAt ? timeAgo(data.lastSignInAt) : "Never"}</Fact>
        <Fact term="Sessions">
          {data.sessions.count === 0
            ? "None open"
            : `${data.sessions.count} open${data.sessions.lastActive ? `, last active ${timeAgo(data.sessions.lastActive)}` : ""}`}
        </Fact>
        <Fact term="Polar customer">
          {data.polar.customerId ? (
            <CopyValue
              value={data.polar.customerId}
              href={data.polar.customerUrl}
              hrefLabel="Open in Polar"
            />
          ) : (
            <span className="text-muted-foreground">None</span>
          )}
        </Fact>
        {data.polar.subscriptionId && (
          <Fact term="Subscription">
            <CopyValue
              value={data.polar.subscriptionId}
              href={data.polar.subscriptionUrl}
              hrefLabel="Open in Polar"
            />
          </Fact>
        )}
      </Facts>

      <div className="space-y-2 border-t pt-4">
        <h3 className="text-sm font-medium">Help them sign in</h3>
        <p className="text-sm text-muted-foreground">
          Only for the person who owns the account. Each is recorded in the audit log.
        </p>
        <div className="flex flex-wrap gap-2">
          {!data.emailConfirmedAt && (
            <Button size="sm" variant="outline" onClick={resend}>
              Resend confirmation
            </Button>
          )}
          {passwordSignIn && (
            <Button size="sm" variant="outline" onClick={reset}>
              Send password reset link
            </Button>
          )}
          {!data.staff && <ChangeEmail data={data} onAsk={setConfirmation} send={send} />}
        </div>
        <ActionResult notice={n.notice} />
      </div>
      <ConfirmDialog confirmation={confirmation} onClose={() => setConfirmation(null)} />
    </Card>
  );
}

function ChangeEmail({
  data,
  onAsk,
  send,
}: {
  data: AccountAdminData;
  onAsk: (confirmation: Confirmation) => void;
  send: (json: Record<string, unknown>) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [address, setAddress] = useState("");
  const trimmed = address.trim();
  const plausible = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
  const same = trimmed.toLowerCase() === data.email.toLowerCase();

  if (!open) {
    return (
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        Change email address
      </Button>
    );
  }
  return (
    <div className="w-full space-y-2 rounded-md border p-3">
      <Label htmlFor="ops-new-email">New address</Label>
      <div className="flex flex-wrap gap-2">
        <Input
          id="ops-new-email"
          field
          type="email"
          autoComplete="off"
          spellCheck={false}
          value={address}
          onChange={(event) => setAddress(event.target.value)}
          className="ph-no-capture min-w-0 flex-1 basis-64"
          aria-describedby="ops-new-email-help"
        />
        <Button
          size="sm"
          disabled={!plausible || same}
          onClick={() =>
            onAsk({
              title: "Move the account to a new address?",
              body: (
                <>
                  <p>
                    The account signs in as <b className="ph-no-capture">{trimmed}</b> from now on,
                    confirmed at once, and {data.email} no longer works for it. Password, sessions,
                    endpoints and plan stay as they are.
                  </p>
                  <p>
                    Both addresses are emailed: the new one in full, the old one with the new
                    address partly hidden. Polar keeps the old address on receipts until the owner
                    changes it in the billing portal.
                  </p>
                  <p className="font-medium text-foreground">
                    Only after they proved who they are another way, since this hands the account to
                    whoever reads the new mailbox.
                  </p>
                </>
              ),
              button: "Change the address",
              destructive: true,
              run: async (notify) => {
                void notify;
                const done = await send({ action: "change_email", email: trimmed });
                setOpen(false);
                setAddress("");
                return done;
              },
            })
          }
        >
          Review
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
      <p id="ops-new-email-help" className="text-xs text-muted-foreground">
        {same
          ? "That is the account's address already."
          : "Addresses at the capture domain or a verified inbound domain are refused."}
      </p>
    </div>
  );
}

function AccessCard({
  userId,
  data,
  onChanged,
}: {
  userId: string;
  data: AccountAdminData;
  onChanged: () => Promise<void>;
}) {
  const { token } = useOps();
  const n = useActionNotice();
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  // Read once, for "expired" on keys: render must not read the clock.
  const [now] = useState(() => Date.now());

  const run = async (action: string, ids: string[] | null, notify: boolean) => {
    try {
      const done = await apiFetch<Done>(token, `/api/ops/accounts/${userId}/access`, {
        method: "POST",
        json: { action, ...(ids ? { ids } : {}), notify, confirm: true },
      });
      n.ok(done.message, [...done.warnings, ...emailedNote(done.emailed)]);
    } catch (error) {
      n.fail(error);
    }
    await onChanged();
    return true;
  };

  const ownerLine = <p>The account is not suspended: the owner can sign in and make new ones.</p>;

  const revokeKeys = (ids: string[] | null, label: string) =>
    setConfirmation({
      title: ids ? `Revoke the key ${label}?` : `Revoke all ${data.apiKeys.length} API keys?`,
      body: (
        <>
          <p>
            Anything using {ids ? "it" : "them"} (the CLI, scripts, CI, the MCP server) is refused
            at once, and previews and live tunnels {ids ? "it" : "they"} opened stop. This cannot be
            undone.
          </p>
          {ownerLine}
        </>
      ),
      button: ids ? "Revoke the key" : "Revoke all keys",
      destructive: true,
      notify: true,
      run: (notify) => run("revoke_keys", ids, notify),
    });

  const revokeConnections = (
    kind: "agents" | "oauth",
    connection: AdminConnection | null,
    total: number
  ) => {
    const noun = kind === "agents" ? "agent" : "app";
    const name = connection?.clientName ?? (kind === "agents" ? "an unnamed agent" : "an app");
    setConfirmation({
      title: connection
        ? `Disconnect ${name}?`
        : `Disconnect all ${total} ${kind === "agents" ? "agents" : "OAuth apps"}?`,
      body: (
        <>
          <p>
            {connection ? `The ${noun}'s` : `Every ${noun}'s`} tokens stop working at once
            {kind === "oauth" ? ", refresh tokens included" : ""}, and{" "}
            {connection ? "it has" : "they have"} to be connected again by the owner. This cannot be
            undone.
          </p>
          {ownerLine}
        </>
      ),
      button: connection ? "Disconnect" : "Disconnect all",
      destructive: true,
      notify: true,
      run: (notify) =>
        run(
          kind === "agents" ? "revoke_agents" : "revoke_oauth",
          connection ? [connection.id] : null,
          notify
        ),
    });
  };

  const signOut = () =>
    setConfirmation({
      title: `Sign ${data.email} out everywhere?`,
      body: (
        <>
          <p>
            Ends{" "}
            {data.sessions.count === 1
              ? "the one open session"
              : `all ${data.sessions.count} open sessions`}{" "}
            and their refresh tokens: every browser and device must sign in again. A page left open
            is signed out the next time it reaches us.
          </p>
          <p>
            API keys, agents and OAuth apps are not touched; revoke them here too when they may be
            in other hands. The password is not changed, so send a reset link if it may be known.
          </p>
          {ownerLine}
        </>
      ),
      button: "Sign out everywhere",
      destructive: true,
      notify: true,
      run: (notify) => run("sign_out", null, notify),
    });

  return (
    <Card className="space-y-5">
      <div className="space-y-1">
        <h2 className="text-sm font-semibold">Access</h2>
        <p className="text-sm text-muted-foreground">
          For an account someone else got into: take away what they could use without suspending it.
          Each step is confirmed and recorded, and can email the owner.
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3 text-sm">
        <div>
          <p className="font-medium">Sessions</p>
          <p className="text-muted-foreground">
            {data.sessions.count === 0
              ? "No open sessions."
              : `${data.sessions.count} open${data.sessions.lastActive ? `, last active ${timeAgo(data.sessions.lastActive)}` : ""}.`}
          </p>
        </div>
        <Button size="sm" variant="outline" disabled={data.sessions.count === 0} onClick={signOut}>
          Sign out everywhere
        </Button>
      </div>

      <AccessList
        title="API keys"
        empty="No API keys."
        allLabel="Revoke all"
        rows={data.apiKeys.map((key) => ({
          id: key.id,
          primary: (
            <>
              <span className="ph-no-capture">{key.name}</span>{" "}
              <span className="font-mono text-xs text-muted-foreground">{key.prefix}...</span>
            </>
          ),
          secondary: [
            `made ${shortDay(key.createdAt)}`,
            key.lastUsedAt ? `used ${timeAgo(key.lastUsedAt)}` : "never used",
            key.expiresAt
              ? Date.parse(key.expiresAt) < now
                ? `expired ${shortDay(key.expiresAt)}`
                : `expires ${shortDay(key.expiresAt)}`
              : null,
          ],
          action: "Revoke",
          onAction: () => revokeKeys([key.id], key.name),
        }))}
        onAll={() => revokeKeys(null, "")}
      />

      <AccessList
        title="Connected agents"
        empty="No connected agents."
        allLabel="Disconnect all"
        rows={data.agents.map((agent) => ({
          id: agent.id,
          primary: <span className="ph-no-capture">{agent.clientName ?? "Unnamed agent"}</span>,
          secondary: [
            `connected ${shortDay(agent.connectedAt)}`,
            agent.lastUsedAt ? `used ${timeAgo(agent.lastUsedAt)}` : "not used since",
          ],
          action: "Disconnect",
          onAction: () => revokeConnections("agents", agent, data.agents.length),
        }))}
        onAll={() => revokeConnections("agents", null, data.agents.length)}
      />

      <AccessList
        title="OAuth apps"
        empty="No apps connected through OAuth."
        allLabel="Disconnect all"
        rows={data.oauth.map((grant) => ({
          id: grant.id,
          primary: (
            <>
              <span className="ph-no-capture">{grant.clientName ?? "Unnamed app"}</span>
              {grant.clientId && (
                <span className="block break-all font-mono text-xs text-muted-foreground">
                  {grant.clientId}
                </span>
              )}
            </>
          ),
          secondary: [
            `connected ${shortDay(grant.connectedAt)}`,
            grant.lastUsedAt ? `used ${timeAgo(grant.lastUsedAt)}` : "not used since",
          ],
          action: "Disconnect",
          onAction: () => revokeConnections("oauth", grant, data.oauth.length),
        }))}
        onAll={() => revokeConnections("oauth", null, data.oauth.length)}
      />

      <ActionResult notice={n.notice} />
      <ConfirmDialog confirmation={confirmation} onClose={() => setConfirmation(null)} />
    </Card>
  );
}

function AccessList({
  title,
  empty,
  allLabel,
  rows,
  onAll,
}: {
  title: string;
  empty: string;
  allLabel: string;
  rows: {
    id: string;
    primary: ReactNode;
    secondary: (string | null)[];
    action: string;
    onAction: () => void;
  }[];
  onAll: () => void;
}) {
  return (
    <section className="space-y-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">
          {title} <span className="text-muted-foreground tabular-nums">{rows.length}</span>
        </h3>
        {rows.length > 1 && (
          <Button size="sm" variant="ghost" onClick={onAll}>
            {allLabel}
          </Button>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="text-muted-foreground">{empty}</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {rows.map((row) => (
            <li key={row.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
              <div className="min-w-0 flex-1">
                <p className="min-w-0 break-words">{row.primary}</p>
                <p className="text-xs text-muted-foreground">
                  {row.secondary.filter(Boolean).join(", ")}
                </p>
              </div>
              <Button size="sm" variant="outline" onClick={row.onAction}>
                {row.action}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
