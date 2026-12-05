"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { useAuth } from "@/components/providers/supabase-auth-provider";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import {
  describeNetwork,
  networkContains,
  networkSize,
  parseAddress,
  parseNetwork,
  type Network,
} from "@/lib/network-blocks/cidr";
import type { OpsNetworkBlock } from "@/lib/network-blocks/ops";
import {
  ALL_SURFACES,
  DEFAULT_SURFACES,
  NETWORK_BLOCK_SURFACES,
  surfaceLabel,
} from "@/lib/network-blocks/surfaces";
import type { NetworkBlockSurface } from "@/lib/supabase/database";
import { apiFetch, shortDateTime, timeAgo } from "@/lib/support/client";
import { cn } from "@/lib/utils";
import { describeEnd, EndPicker, resolveEnd, type EndChoice } from "./end-picker";
import { useOps } from "./ops-shell";

/*
 * Operations > Network blocks (migration 00119): refuse an address or a
 * range at the entry points that need no account, with a reason and an
 * optional end; see what each block refused lately; change its end or lift
 * it. Signed-in requests are never refused, and nobody is emailed.
 */

interface BlocksAnswer {
  live: OpsNetworkBlock[];
  ended: OpsNetworkBlock[];
  you: string;
}

/** Shortest reason the routes take (reasonOf in lib/tunnels/ops-request.ts). */
const MIN_REASON = 3;

type Pending =
  | {
      kind: "add";
      network: Network;
      surfaces: NetworkBlockSurface[];
      end: string | null;
      reason: string;
      coversYou: boolean;
    }
  | { kind: "lift"; block: OpsNetworkBlock }
  | { kind: "end"; block: OpsNetworkBlock };

function surfacesText(surfaces: readonly NetworkBlockSurface[]): string {
  if (ALL_SURFACES.every((surface) => surfaces.includes(surface))) return "Every entry point";
  return surfaces.map(surfaceLabel).join(", ");
}

function staffName(email: string | null, id: string, me: string | null): string {
  if (id === me) return "you";
  return email ?? "another staff member";
}

export function OpsNetworkBlocks() {
  const { token } = useOps();
  const { session } = useAuth();
  const me = session?.user.id ?? null;
  const [data, setData] = useState<BlocksAnswer | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const [address, setAddress] = useState("");
  const [surfaces, setSurfaces] = useState<NetworkBlockSurface[]>(DEFAULT_SURFACES);
  const [end, setEnd] = useState<EndChoice>({ preset: "7d", date: "" });
  const [reason, setReason] = useState("");

  const [pending, setPending] = useState<Pending | null>(null);
  const [dialogReason, setDialogReason] = useState("");
  const [dialogEnd, setDialogEnd] = useState<EndChoice>({ preset: "7d", date: "" });
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Only the latest load is shown.
  const loads = useRef(0);
  const load = useCallback(async () => {
    const mine = ++loads.current;
    try {
      const answer = await apiFetch<BlocksAnswer>(token, "/api/ops/blocks");
      if (mine !== loads.current) return;
      setData(answer);
      setLoadError(null);
    } catch (error) {
      if (mine !== loads.current) return;
      setLoadError(error instanceof Error ? error.message : "Network blocks could not be loaded.");
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  const parsed = useMemo(() => (address.trim() ? parseNetwork(address) : null), [address]);
  const you = useMemo(() => (data ? parseAddress(data.you) : null), [data]);
  const network = parsed && !("problem" in parsed) ? parsed : null;
  const coversYou = Boolean(network && you && networkContains(network, you));
  // Live blocks that already cover what was typed (a check for "is this address blocked?").
  const coveredBy = useMemo(() => {
    if (!network || !data) return [];
    return data.live.filter((block) => {
      const blocked = parseNetwork(block.network);
      // Only a block at least as wide covers all of what was typed.
      return (
        !("problem" in blocked) &&
        blocked.prefix <= network.prefix &&
        networkContains(blocked, network)
      );
    });
  }, [network, data]);

  const resolvedEnd = resolveEnd(end);
  const canBlock =
    network !== null &&
    surfaces.length > 0 &&
    resolvedEnd !== undefined &&
    reason.trim().length >= MIN_REASON;

  const askAdd = () => {
    if (!network || resolvedEnd === undefined) return;
    setDialogError(null);
    setPending({
      kind: "add",
      network,
      surfaces,
      end: resolvedEnd,
      reason: reason.trim(),
      coversYou,
    });
  };

  const close = () => {
    if (busy) return;
    setPending(null);
    setDialogReason("");
    setDialogError(null);
  };

  const run = async () => {
    if (!pending) return;
    setBusy(true);
    setDialogError(null);
    try {
      if (pending.kind === "add") {
        const answer = await apiFetch<{ message: string }>(token, "/api/ops/blocks", {
          method: "POST",
          json: {
            network: describeNetwork(pending.network),
            surfaces: pending.surfaces,
            expiresAt: pending.end,
            reason: pending.reason,
          },
        });
        setNotice({ ok: true, text: answer.message });
        setAddress("");
        setReason("");
        setSurfaces(DEFAULT_SURFACES);
      } else if (pending.kind === "lift") {
        await apiFetch(token, `/api/ops/blocks/${pending.block.id}`, {
          method: "DELETE",
          json: { reason: dialogReason.trim() },
        });
        setNotice({ ok: true, text: `Lifted the block on ${pending.block.display}.` });
      } else {
        const next = resolveEnd(dialogEnd);
        if (next === undefined) return;
        await apiFetch(token, `/api/ops/blocks/${pending.block.id}`, {
          method: "PATCH",
          json: { expiresAt: next },
        });
        setNotice({
          ok: true,
          text:
            next === null
              ? `The block on ${pending.block.display} has no end now.`
              : `The block on ${pending.block.display} ${describeEnd(next).replace(/^Ends/, "ends")}`,
        });
      }
      setPending(null);
      setDialogReason("");
      await load();
    } catch (error) {
      setDialogError(error instanceof Error ? error.message : "That did not work. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const dialogReady =
    pending?.kind === "lift"
      ? dialogReason.trim().length >= MIN_REASON
      : pending?.kind === "end"
        ? resolveEnd(dialogEnd) !== undefined
        : true;

  const addressHelpId = "block-network-help";

  return (
    <div className="max-w-5xl space-y-6 p-6 lg:p-8">
      <div className="space-y-1">
        <h1 className="text-lg font-semibold">Network blocks</h1>
        <p className="max-w-[70ch] text-sm text-muted-foreground">
          Refuse an address or a range at the entry points that need no account. Signed-in requests
          and endpoints that belong to an account are never refused, and nobody is emailed. One
          exception: OAuth client registration comes before sign-in, so blocking it also stops
          people on the network from connecting a new MCP client (clients connected before keep
          working). A change applies everywhere within 15 seconds.
        </p>
      </div>

      <Card
        render={<form />}
        className="space-y-5"
        onSubmit={(event: React.FormEvent) => {
          event.preventDefault();
          if (canBlock) askAdd();
        }}
      >
        <h2 className="font-semibold">Block a network</h2>
        <div className="grid gap-5 md:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="block-network">Address or range</Label>
            <Input
              id="block-network"
              field
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              placeholder="192.0.2.0/24"
              autoComplete="off"
              spellCheck={false}
              aria-describedby={addressHelpId}
              aria-invalid={parsed && "problem" in parsed ? true : undefined}
              className="font-mono ph-no-capture"
            />
            <div id={addressHelpId} className="space-y-1 text-xs" aria-live="polite">
              {!parsed && (
                <p className="text-muted-foreground">
                  One address, or a range up to an IPv4 /8 or an IPv6 /16. Typing an address also
                  shows whether a live block covers it.
                </p>
              )}
              {parsed && "problem" in parsed && (
                <p className="text-destructive-ink">
                  {parsed.problem === "too_wide"
                    ? "Too wide. Block an IPv4 /8 or narrower, or an IPv6 /16 or narrower."
                    : "Not an IP address or a range yet."}
                </p>
              )}
              {network && (
                <p className="text-muted-foreground">
                  <span className="font-mono text-foreground">{describeNetwork(network)}</span>:{" "}
                  {networkSize(network)}.
                </p>
              )}
              {coveredBy.map((block) => (
                <p key={block.id} className="text-foreground">
                  Already refused by the block on <span className="font-mono">{block.display}</span>{" "}
                  ({surfacesText(block.surfaces)}
                  ).
                </p>
              ))}
              {coversYou && (
                <p className="text-destructive-ink">
                  Your own address ({data?.you}) is in this range. Staff pages keep working, but you
                  would be refused at the entry points below.
                </p>
              )}
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="block-end">Ends</Label>
            <EndPicker id="block-end" value={end} onChange={setEnd} />
          </div>
        </div>

        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Refuse it at</legend>
          <ul className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
            {NETWORK_BLOCK_SURFACES.map((entry) => (
              <li key={entry.surface}>
                <label className="flex items-start gap-3 text-sm">
                  <input
                    type="checkbox"
                    className="mt-0.5 size-4 shrink-0 accent-primary"
                    checked={surfaces.includes(entry.surface)}
                    onChange={(event) =>
                      setSurfaces((current) =>
                        event.target.checked
                          ? ALL_SURFACES.filter((s) => s === entry.surface || current.includes(s))
                          : current.filter((s) => s !== entry.surface)
                      )
                    }
                  />
                  <span>
                    <span className="font-medium">{entry.label}</span>
                    <span className="block text-xs text-muted-foreground">{entry.refuses}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          {surfaces.length === 0 && (
            <p className="text-xs text-destructive-ink">Choose at least one.</p>
          )}
        </fieldset>

        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-0 flex-1 space-y-2 sm:min-w-64">
            <Label htmlFor="block-reason">Why, in a few words</Label>
            <Input
              id="block-reason"
              field
              value={reason}
              maxLength={300}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Scripted guest endpoints, about 400 an hour"
            />
          </div>
          <Button type="submit" disabled={!canBlock}>
            Block network
          </Button>
        </div>
      </Card>

      <div aria-live="polite">
        {notice && (
          <p
            role={notice.ok ? "status" : "alert"}
            className={cn("text-sm", notice.ok ? "text-muted-foreground" : "text-destructive-ink")}
          >
            {notice.text}
          </p>
        )}
      </div>

      {loadError && (
        <div role="alert" className="flex flex-wrap items-center gap-3">
          <p className="text-sm text-destructive-ink">{loadError}</p>
          <Button size="sm" variant="outline" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      )}

      {!data ? (
        loadError ? null : (
          <div role="status" aria-label="Loading">
            <Skeleton className="h-40 w-full rounded-md" />
          </div>
        )
      ) : (
        <>
          <section className="space-y-3" aria-labelledby="blocks-live">
            <h2 id="blocks-live" className="font-semibold">
              In force{" "}
              <span className="text-sm font-normal text-muted-foreground tabular-nums">
                {data.live.length}
              </span>
            </h2>
            {data.live.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No network is blocked. Add one above when a single address or range keeps scripting
                the open entry points.
              </p>
            ) : (
              <Card className="p-0! overflow-hidden" render={<ul />}>
                {data.live.map((block) => (
                  <BlockRow
                    key={block.id}
                    block={block}
                    me={me}
                    onEnd={() => {
                      setDialogError(null);
                      setDialogEnd(
                        block.expiresAt === null
                          ? { preset: "none", date: "" }
                          : { preset: "7d", date: "" }
                      );
                      setPending({ kind: "end", block });
                    }}
                    onLift={() => {
                      setDialogError(null);
                      setDialogReason("");
                      setPending({ kind: "lift", block });
                    }}
                  />
                ))}
              </Card>
            )}
          </section>

          {data.ended.length > 0 && (
            <section className="space-y-3" aria-labelledby="blocks-ended">
              <h2 id="blocks-ended" className="font-semibold">
                Ended lately
              </h2>
              <Card className="p-0! overflow-hidden" render={<ul />}>
                {data.ended.map((block) => (
                  <BlockRow
                    key={block.id}
                    block={block}
                    me={me}
                    onEnd={
                      block.state === "expired"
                        ? () => {
                            setDialogError(null);
                            setDialogEnd({ preset: "7d", date: "" });
                            setPending({ kind: "end", block });
                          }
                        : undefined
                    }
                  />
                ))}
              </Card>
            </section>
          )}
        </>
      )}

      <AlertDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <AlertDialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-lg">
          {pending?.kind === "add" && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Block {describeNetwork(pending.network)}?</AlertDialogTitle>
                <AlertDialogDescription>
                  Requests from {networkSize(pending.network)} are refused with a 403 at the entry
                  points below, within 15 seconds on every server. Nobody is emailed.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
                <dt className="text-muted-foreground">Refused at</dt>
                <dd>{pending.surfaces.map(surfaceLabel).join(", ")}</dd>
                <dt className="text-muted-foreground">Ends</dt>
                <dd>
                  {describeEnd(pending.end)
                    .replace(/^Ends /, "")
                    .replace(/\.$/, "")}
                </dd>
                <dt className="text-muted-foreground">Why</dt>
                <dd className="break-words">{pending.reason}</dd>
              </dl>
              <p className="text-sm text-muted-foreground">
                Signed-in requests, and captures to endpoints that belong to an account, still go
                through.
                {pending.surfaces.includes("oauth_registration") &&
                  " Except one: OAuth client registration comes before sign-in, so people with an account on this network cannot connect a new MCP client that registers itself. Clients they connected before keep their tokens and keep working."}
              </p>
              {pending.surfaces.includes("signups") && (
                <p className="text-sm text-muted-foreground">
                  Nobody can make a new account from this network, including new customers who share
                  it. Existing accounts keep signing in.
                </p>
              )}
              {pending.coversYou && pending.surfaces.some((s) => s !== "signups") && (
                <p className="text-sm text-destructive-ink">
                  Your own address is in this range: you would be refused there too.
                </p>
              )}
            </>
          )}
          {pending?.kind === "lift" && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Lift the block on {pending.block.display}?</AlertDialogTitle>
                <AlertDialogDescription>
                  Requests from it are accepted again within 15 seconds. The block stays listed
                  under Ended lately with your reason.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <div className="space-y-2">
                <Label htmlFor="lift-reason">Why, in a few words</Label>
                <Input
                  id="lift-reason"
                  field
                  value={dialogReason}
                  maxLength={300}
                  onChange={(event) => setDialogReason(event.target.value)}
                  placeholder="The scripts stopped"
                />
              </div>
            </>
          )}
          {pending?.kind === "end" && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  When should {pending.block.display} be let in again?
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {pending.block.state === "expired"
                    ? "This block has ended. A new end in the future puts it back in force within 15 seconds."
                    : pending.block.expiresAt
                      ? `It ${describeEnd(pending.block.expiresAt).replace(/^Ends/, "ends").replace(/\.$/, "")} now. The new end applies within 15 seconds.`
                      : "It has no end now. The new end applies within 15 seconds."}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <div className="space-y-2">
                <Label htmlFor="change-end">New end</Label>
                <EndPicker id="change-end" value={dialogEnd} onChange={setDialogEnd} />
              </div>
            </>
          )}
          {dialogError && (
            <p role="alert" className="text-sm text-destructive-ink">
              {dialogError}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy || !dialogReady}
              className={cn(
                pending?.kind === "add" &&
                  "bg-destructive text-destructive-foreground hover:bg-destructive/90"
              )}
              onClick={(event) => {
                event.preventDefault();
                void run();
              }}
            >
              {busy
                ? "Saving..."
                : pending?.kind === "add"
                  ? "Block network"
                  : pending?.kind === "lift"
                    ? "Lift block"
                    : "Save end"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function BlockRow({
  block,
  me,
  onEnd,
  onLift,
}: {
  block: OpsNetworkBlock;
  me: string | null;
  onEnd?: () => void;
  onLift?: () => void;
}) {
  const live = block.state === "live";
  const ended =
    block.state === "lifted"
      ? `Lifted ${block.endedAt ? shortDateTime(block.endedAt) : ""}${
          block.endedBy
            ? ` by ${staffName(block.endedByEmail, block.endedBy, me)}`
            : " (blocked again)"
        }${block.endReason ? `: ${block.endReason}` : ""}`
      : block.expiresAt
        ? `Ended ${shortDateTime(block.expiresAt)}`
        : null;
  return (
    <li className="grid gap-3 border-b px-4 py-3 text-sm last:border-b-0 md:grid-cols-[minmax(0,1fr)_auto] md:gap-6">
      <div className="min-w-0 space-y-1">
        <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span
            className={cn("font-mono font-medium ph-no-capture", !live && "text-muted-foreground")}
          >
            {block.display}
          </span>
          <span className="text-xs text-muted-foreground">{surfacesText(block.surfaces)}</span>
        </p>
        <p className="break-words">{block.reason}</p>
        <p className="text-xs text-muted-foreground">
          Added {shortDateTime(block.createdAt)} by{" "}
          {staffName(block.createdByEmail, block.createdBy, me)}.{" "}
          {live
            ? block.expiresAt
              ? `Ends ${shortDateTime(block.expiresAt)}.`
              : "No end."
            : `${(ended ?? "").replace(/\.$/, "")}.`}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 md:flex-col md:items-end md:justify-between">
        <p className="text-xs text-muted-foreground tabular-nums">
          <span className="text-foreground">{block.hitsToday.toLocaleString("en-US")}</span> today,{" "}
          <span className="text-foreground">{block.hits7d.toLocaleString("en-US")}</span> in 7 days
          {block.lastHitAt ? (
            <span className="block md:text-right">Last refused {timeAgo(block.lastHitAt)}</span>
          ) : null}
        </p>
        {(onEnd || onLift) && (
          <div className="flex gap-2">
            {onEnd && (
              <Button size="sm" variant="outline" onClick={onEnd}>
                {live ? "Change end" : "Block again"}
              </Button>
            )}
            {onLift && (
              <Button size="sm" variant="outline" onClick={onLift}>
                Lift
              </Button>
            )}
          </div>
        )}
      </div>
    </li>
  );
}
