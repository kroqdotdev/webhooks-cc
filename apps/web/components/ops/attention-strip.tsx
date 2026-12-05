"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Card } from "@/components/ui/card";
import type { HealthLevel } from "@/lib/ops/health";
import { apiFetch } from "@/lib/support/client";
import { cn } from "@/lib/utils";
import { useOps } from "./ops-shell";

interface Attention {
  billing: number | null;
  reports: number | null;
  health: {
    bad: number;
    warn: number;
    flagged: { label: string; level: HealthLevel }[];
  } | null;
}

const LEVEL_TEXT: Record<HealthLevel, string> = {
  ok: "text-muted-foreground",
  warn: "text-amber-700 dark:text-amber-400",
  bad: "text-destructive-ink",
};

/**
 * The overview's "Needs attention" strip: open billing exceptions, open
 * endpoint reports and what system health flags, each a link to its page.
 * A part that could not be read says so rather than showing zero.
 */
export function AttentionStrip({
  onOpen,
}: {
  /**
   * How many open items it shows that need someone (warnings left out), or
   * null while a part is unread or could not be read.
   */
  onOpen?: (open: number | null) => void;
}) {
  const { token } = useOps();
  const [data, setData] = useState<Attention | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    // Unread again until this read answers: the overview must not keep an
    // earlier all-clear while it waits. The tiles keep the last answer.
    onOpen?.(null);
    apiFetch<Attention>(token, "/api/ops/attention")
      .then((answer) => {
        if (!live) return;
        setData(answer);
        setFailed(false);
        onOpen?.(
          answer.billing === null || answer.reports === null || answer.health === null
            ? null
            : answer.billing + answer.reports + answer.health.bad
        );
      })
      .catch(() => {
        if (!live) return;
        setFailed(true);
        onOpen?.(null);
      });
    return () => {
      live = false;
    };
    // onOpen is a state setter, so this runs once per token.
  }, [token, onOpen]);

  if (failed) {
    return (
      <p className="text-sm text-muted-foreground">
        What needs attention could not be read. The pages in the menu still work.
      </p>
    );
  }
  if (!data) return <div className="h-[4.5rem]" aria-hidden="true" />;

  const healthLevel: HealthLevel = !data.health
    ? "warn"
    : data.health.bad > 0
      ? "bad"
      : data.health.warn > 0
        ? "warn"
        : "ok";
  const flagged = data.health?.flagged ?? [];
  const healthSummary = !data.health
    ? "Could not be read"
    : flagged.length === 0
      ? "All quiet"
      : flagged
          .slice(0, 2)
          .map((item) => item.label)
          .join(", ") + (flagged.length > 2 ? `, ${flagged.length - 2} more` : "");

  return (
    <section aria-label="Needs attention">
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Tile
          href="/ops/billing"
          label="Billing exceptions"
          value={data.billing}
          tone={data.billing ? "warn" : "ok"}
          detail={data.billing === null ? "Could not be read" : data.billing ? "Open" : "None open"}
        />
        <Tile
          href="/ops/reports"
          label="Endpoint reports"
          value={data.reports}
          tone={data.reports ? "warn" : "ok"}
          detail={data.reports === null ? "Could not be read" : data.reports ? "Open" : "None open"}
        />
        <Tile
          href="/ops/health"
          label="System health"
          value={data.health ? data.health.bad + data.health.warn : null}
          tone={healthLevel}
          detail={healthSummary}
        />
      </ul>
    </section>
  );
}

function Tile({
  href,
  label,
  value,
  tone,
  detail,
}: {
  href: string;
  label: string;
  value: number | null;
  tone: HealthLevel;
  detail: string;
}) {
  return (
    <li className="min-w-0">
      <Card
        interactive
        render={<Link href={href} />}
        className="flex h-full items-baseline justify-between gap-3 px-4 py-3"
      >
        <span className="min-w-0">
          <span className="block text-sm font-medium">{label}</span>
          <span className={cn("block truncate text-xs", LEVEL_TEXT[tone])}>{detail}</span>
        </span>
        <span
          className={cn(
            "text-2xl font-semibold tabular-nums",
            value ? LEVEL_TEXT[tone] : "text-muted-foreground"
          )}
        >
          {value === null ? "?" : value}
        </span>
      </Card>
    </li>
  );
}
