"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@/components/providers/supabase-auth-provider";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import type { OpsRateLimitOverride } from "@/lib/ops/rate-limits";
import {
  RATE_LIMIT_FAMILIES,
  RATE_LIMIT_PRESETS,
  formatMultiplier,
} from "@/lib/rate-limit-families";
import type { RateLimitFamily } from "@/lib/supabase/database";
import { apiFetch, shortDateTime } from "@/lib/support/client";
import { describeEnd, EndPicker, resolveEnd, type EndChoice } from "./end-picker";
import { useOps } from "./ops-shell";

/*
 * The account page's rate limits (migration 00119): staff scale one family
 * of the limits counted per account, for this account, optionally until a
 * date. Limits counted per address never change. Nothing is emailed.
 */

const MIN_REASON = 3;

function familyLabel(family: RateLimitFamily): string {
  return RATE_LIMIT_FAMILIES.find((entry) => entry.family === family)?.label ?? family;
}

/** The presets, plus a value set some other way (the route takes any from 0.1 to 50). */
function multiplierChoices(current: number): readonly { multiplier: number; label: string }[] {
  if (!Number.isFinite(current) || RATE_LIMIT_PRESETS.some((p) => p.multiplier === current)) {
    return RATE_LIMIT_PRESETS;
  }
  return [
    ...RATE_LIMIT_PRESETS,
    { multiplier: current, label: `Current (${formatMultiplier(current)})` },
  ].sort((a, b) => a.multiplier - b.multiplier);
}

type Editing =
  | { kind: "set"; family: RateLimitFamily; multiplier: string; end: EndChoice; reason: string }
  | { kind: "clear"; family: RateLimitFamily; reason: string };

export function AccountRateLimitsPanel({ userId }: { userId: string }) {
  const { token } = useOps();
  const { session } = useAuth();
  const me = session?.user.id ?? null;
  const [overrides, setOverrides] = useState<OpsRateLimitOverride[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loads = useRef(0);
  const load = useCallback(async () => {
    const mine = ++loads.current;
    try {
      const data = await apiFetch<{ overrides: OpsRateLimitOverride[] }>(
        token,
        `/api/ops/accounts/${userId}/rate-limits`
      );
      if (mine !== loads.current) return;
      setOverrides(data.overrides);
      setLoadError(null);
    } catch (error) {
      if (mine !== loads.current) return;
      setLoadError(error instanceof Error ? error.message : "The rate limits could not be loaded.");
    }
  }, [token, userId]);

  useEffect(() => {
    void load();
  }, [load]);

  const live = (overrides ?? []).filter((entry) => !entry.ended);
  const firstFree =
    RATE_LIMIT_FAMILIES.find((entry) => !live.some((o) => o.family === entry.family))?.family ??
    "endpoints";

  const openSet = (family: RateLimitFamily) => {
    const current = live.find((entry) => entry.family === family);
    setDialogError(null);
    setEditing({
      kind: "set",
      family,
      multiplier: String(current?.multiplier ?? 2),
      end: { preset: "30d", date: "" },
      reason: "",
    });
  };

  const save = async () => {
    if (!editing) return;
    setBusy(true);
    setDialogError(null);
    try {
      if (editing.kind === "set") {
        const expiresAt = resolveEnd(editing.end);
        if (expiresAt === undefined) return;
        await apiFetch(token, `/api/ops/accounts/${userId}/rate-limits`, {
          method: "POST",
          json: {
            family: editing.family,
            multiplier: Number(editing.multiplier),
            expiresAt,
            reason: editing.reason.trim(),
          },
        });
        setNotice(
          `${familyLabel(editing.family)} limits set to ${formatMultiplier(Number(editing.multiplier))}.`
        );
      } else {
        await apiFetch(token, `/api/ops/accounts/${userId}/rate-limits`, {
          method: "DELETE",
          json: { family: editing.family, reason: editing.reason.trim() },
        });
        setNotice(`${familyLabel(editing.family)} limits are back to usual.`);
      }
      setEditing(null);
      await load();
    } catch (error) {
      setDialogError(error instanceof Error ? error.message : "That did not work. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const ready =
    editing !== null &&
    editing.reason.trim().length >= MIN_REASON &&
    (editing.kind === "clear" || resolveEnd(editing.end) !== undefined);
  const covers =
    editing && RATE_LIMIT_FAMILIES.find((entry) => entry.family === editing.family)?.covers;
  const replacing =
    editing?.kind === "set" ? live.find((entry) => entry.family === editing.family) : undefined;

  return (
    <Card render={<section aria-labelledby="rate-limits-heading" />} className="space-y-3 text-sm">
      <div className="space-y-1">
        <h2 id="rate-limits-heading" className="font-semibold">
          Rate limits
        </h2>
        <p className="text-muted-foreground">
          Raise or lower this account&rsquo;s own limits, one family at a time. Limits per address
          stay as they are. Applies within 30 seconds; the owner is not emailed.
        </p>
      </div>
      {loadError && (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          <p className="text-destructive-ink">{loadError}</p>
          <Button size="sm" variant="outline" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      )}
      {!overrides ? (
        loadError ? null : (
          <Skeleton className="h-12 w-full rounded-md" />
        )
      ) : overrides.length === 0 ? (
        <p>Usual limits everywhere.</p>
      ) : (
        <ul className="divide-y">
          {overrides.map((entry) => (
            <li key={entry.family} className="space-y-1 py-2 first:pt-0 last:pb-0">
              <p className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className="font-medium">{familyLabel(entry.family)}</span>
                <span className={entry.ended ? "text-muted-foreground" : "tabular-nums"}>
                  {formatMultiplier(entry.multiplier)}
                </span>
              </p>
              <p className="text-xs text-muted-foreground">
                {entry.ended
                  ? `Ended ${shortDateTime(entry.expiresAt!)}; usual limits apply.`
                  : entry.expiresAt
                    ? `Until ${shortDateTime(entry.expiresAt)}.`
                    : "No end."}{" "}
                Set {shortDateTime(entry.setAt)} by{" "}
                {entry.setBy === me ? "you" : (entry.setByEmail ?? "another staff member")}:{" "}
                <span className="text-foreground">{entry.reason}</span>
              </p>
              <div className="flex flex-wrap gap-2 pt-1">
                <Button size="sm" variant="outline" onClick={() => openSet(entry.family)}>
                  {entry.ended ? "Set again" : "Change"}
                </Button>
                {!entry.ended && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setDialogError(null);
                      setEditing({ kind: "clear", family: entry.family, reason: "" });
                    }}
                  >
                    Back to usual
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {overrides && (
        <Button size="sm" variant="outline" onClick={() => openSet(firstFree)}>
          Change a limit
        </Button>
      )}
      {notice && (
        <p role="status" className="text-muted-foreground">
          {notice}
        </p>
      )}

      <Dialog
        open={editing !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setEditing(null);
        }}
      >
        <DialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-lg">
          {editing?.kind === "set" && (
            <form
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (ready) void save();
              }}
            >
              <DialogHeader>
                <DialogTitle>Change this account&rsquo;s limits</DialogTitle>
                <DialogDescription>
                  Every limit in the family is multiplied, and never drops below one request. The
                  window already counting keeps counting.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-2">
                <Label htmlFor="limit-family">Limits</Label>
                <Select
                  value={editing.family}
                  onValueChange={(value) => {
                    // Start from the new family's own override, if it has one.
                    const family = value as RateLimitFamily;
                    const current = live.find((entry) => entry.family === family);
                    setEditing({
                      ...editing,
                      family,
                      multiplier: String(current?.multiplier ?? 2),
                    });
                  }}
                >
                  <SelectTrigger id="limit-family" field className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {RATE_LIMIT_FAMILIES.map((entry) => (
                      <SelectItem key={entry.family} value={entry.family}>
                        {entry.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">{covers}</p>
                {replacing && (
                  <p className="text-xs">
                    Replaces {formatMultiplier(replacing.multiplier)}
                    {replacing.expiresAt ? ` until ${shortDateTime(replacing.expiresAt)}` : ""}.
                  </p>
                )}
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="limit-multiplier">Multiply by</Label>
                  <Select
                    value={editing.multiplier}
                    onValueChange={(multiplier) =>
                      setEditing({ ...editing, multiplier: multiplier as string })
                    }
                  >
                    <SelectTrigger id="limit-multiplier" field className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {multiplierChoices(Number(editing.multiplier)).map((preset) => (
                        <SelectItem key={preset.multiplier} value={String(preset.multiplier)}>
                          {preset.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="limit-end">Ends</Label>
                  <EndPicker
                    id="limit-end"
                    value={editing.end}
                    onChange={(end) => setEditing({ ...editing, end })}
                  />
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="limit-reason">Why, in a few words</Label>
                <Input
                  id="limit-reason"
                  field
                  value={editing.reason}
                  maxLength={300}
                  onChange={(event) => setEditing({ ...editing, reason: event.target.value })}
                  placeholder="Load test agreed on ticket 4821"
                />
              </div>
              <p className="text-xs text-muted-foreground">
                {(() => {
                  const end = resolveEnd(editing.end);
                  return end === undefined ? "Pick when it ends." : describeEnd(end);
                })()}{" "}
                The owner is not emailed. The reason is kept with the change and in the audit log.
              </p>
              {dialogError && (
                <p role="alert" className="text-destructive-ink">
                  {dialogError}
                </p>
              )}
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setEditing(null)}
                >
                  Cancel
                </Button>
                <Button type="submit" disabled={busy || !ready}>
                  {busy ? "Saving..." : "Save limits"}
                </Button>
              </DialogFooter>
            </form>
          )}
          {editing?.kind === "clear" && (
            <form
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (ready) void save();
              }}
            >
              <DialogHeader>
                <DialogTitle>
                  Back to the usual {familyLabel(editing.family).toLowerCase()} limits?
                </DialogTitle>
                <DialogDescription>
                  The override is removed and the usual limits apply within 30 seconds. The owner is
                  not emailed.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-2">
                <Label htmlFor="limit-clear-reason">Why, in a few words</Label>
                <Input
                  id="limit-clear-reason"
                  field
                  value={editing.reason}
                  maxLength={300}
                  onChange={(event) => setEditing({ ...editing, reason: event.target.value })}
                  placeholder="Load test finished"
                />
              </div>
              {dialogError && (
                <p role="alert" className="text-destructive-ink">
                  {dialogError}
                </p>
              )}
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setEditing(null)}
                >
                  Cancel
                </Button>
                <Button type="submit" disabled={busy || !ready}>
                  {busy ? "Saving..." : "Back to usual"}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
