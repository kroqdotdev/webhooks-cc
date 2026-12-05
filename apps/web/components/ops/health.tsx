"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import type { CronHealth, HealthLevel, HealthReport, QueueHealth } from "@/lib/ops/health";
import { apiFetch, shortDateTime, timeAgo, waitLabel } from "@/lib/support/client";
import { cn } from "@/lib/utils";
import { useOps } from "./ops-shell";

const REFRESH_MS = 30_000;
const count = new Intl.NumberFormat("en-US");

const LEVEL_TEXT: Record<HealthLevel, string> = {
  ok: "text-muted-foreground",
  warn: "text-amber-700 dark:text-amber-400",
  bad: "text-destructive-ink",
};

const LEVEL_WORD: Record<HealthLevel, string> = { ok: "OK", warn: "Look", bad: "Act" };

/** A level as a word beside a dot, never colour alone. */
function Level({ level }: { level: HealthLevel }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs font-medium", LEVEL_TEXT[level])}>
      <span
        aria-hidden="true"
        className={cn(
          "inline-block h-2 w-2 rounded-full",
          level === "ok" ? "bg-muted-foreground/40" : "bg-current"
        )}
      />
      {LEVEL_WORD[level]}
    </span>
  );
}

function amount(value: number | null, capped: boolean): string {
  if (value === null) return "n/a";
  return capped ? `${count.format(value)}+` : count.format(value);
}

/**
 * System health (lib/ops/health.ts): the worker queues, failed deliveries by
 * hour, pg_cron and the status checks. Reads again every 30 seconds while
 * the tab is visible; the server caches for as long, so this costs nothing.
 */
export function OpsHealth() {
  const { token } = useOps();
  const [data, setData] = useState<HealthReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const loads = useRef(0);

  const load = useCallback(async () => {
    const mine = ++loads.current;
    try {
      const answer = await apiFetch<HealthReport>(token, "/api/ops/health");
      if (mine !== loads.current) return;
      setData(answer);
      setError(null);
      setNow(Date.now());
    } catch (loadError) {
      if (mine !== loads.current) return;
      setError(loadError instanceof Error ? loadError.message : "System health could not be read.");
    }
  }, [token]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  // The clock moves on its own, so a reading that later refreshes fail to
  // replace shows its real age rather than "just now".
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <div className="max-w-5xl space-y-8 p-6 lg:p-8">
      <div className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h1 className="text-lg font-semibold">System health</h1>
          {data && (
            <span className="text-xs text-muted-foreground" title={shortDateTime(data.asOf)}>
              Read {timeAgo(data.asOf, now)}, again every 30 seconds
            </span>
          )}
        </div>
        <p className="max-w-[70ch] text-sm text-muted-foreground">
          What the background workers have waiting, what failed to deliver, and how the database
          jobs ran. <span className={LEVEL_TEXT.warn}>Look</span> is worth a look;{" "}
          <span className={LEVEL_TEXT.bad}>Act</span> needs someone now.
        </p>
      </div>
      <div role="alert">
        {error && (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm text-destructive-ink">
              {error}
              {data ? " What follows is the last reading." : ""}
            </p>
            <Button size="sm" variant="outline" onClick={() => void load()}>
              Try again
            </Button>
          </div>
        )}
      </div>
      {!data ? (
        error ? null : (
          <div role="status" aria-label="Loading" className="space-y-4">
            <Skeleton className="h-56 w-full rounded-md" />
            <Skeleton className="h-40 w-full rounded-md" />
          </div>
        )
      ) : (
        <>
          <Queues queues={data.queues} now={now} />
          <FailedChart
            hours={data.failed}
            capped={data.failedCapped}
            lastHour={data.failedLastHour}
            asOf={data.asOf}
          />
          <CronJobs jobs={data.cron} now={now} />
          <Checks checks={data.checks} />
        </>
      )}
    </div>
  );
}

function Queues({ queues, now }: { queues: QueueHealth[]; now: number }) {
  return (
    <section aria-labelledby="health-queues" className="space-y-2">
      <h2 id="health-queues" className="font-medium">
        Queues
      </h2>
      <Card className="p-0! overflow-x-auto">
        <table className="w-full min-w-[36rem] text-sm">
          <thead>
            <tr className="text-left text-xs text-muted-foreground">
              <th scope="col" className="px-4 py-2 font-medium">
                Queue
              </th>
              <th scope="col" className="px-3 py-2 text-right font-medium">
                Waiting
              </th>
              <th scope="col" className="px-3 py-2 text-right font-medium">
                Due now
              </th>
              <th scope="col" className="px-3 py-2 text-right font-medium">
                Retrying
              </th>
              <th scope="col" className="px-3 py-2 font-medium">
                Oldest due
              </th>
              <th scope="col" className="px-4 py-2 font-medium">
                <span className="sr-only">Level</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {queues.map((queue) => (
              <tr key={queue.key} className="border-t align-top">
                <th scope="row" className="px-4 py-2.5 text-left font-normal">
                  <span className="font-medium">
                    {queue.href ? (
                      <Link href={queue.href} className="text-primary hover:underline">
                        {queue.label}
                      </Link>
                    ) : (
                      queue.label
                    )}
                  </span>
                  <span className="block text-xs text-muted-foreground">{queue.drainedBy}</span>
                  {queue.note && (
                    <span
                      className={cn("mt-1 block max-w-[48ch] text-xs", LEVEL_TEXT[queue.level])}
                    >
                      {queue.note}
                    </span>
                  )}
                </th>
                <td className="px-3 py-2.5 text-right tabular-nums">
                  {amount(queue.waiting, queue.capped)}
                </td>
                <td className="px-3 py-2.5 text-right tabular-nums">
                  {amount(queue.due, queue.capped)}
                </td>
                <td className="px-3 py-2.5 text-right tabular-nums">
                  {amount(queue.retrying, queue.capped)}
                </td>
                <td className="px-3 py-2.5 whitespace-nowrap tabular-nums">
                  {queue.oldestAt ? (
                    <span title={shortDateTime(queue.oldestAt)}>
                      {waitLabel(queue.oldestAt, now)}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">None</span>
                  )}
                </td>
                <td className="px-4 py-2.5">
                  <Level level={queue.level} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </section>
  );
}

function hourLabel(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: "UTC",
  });
}

/** The first hour shown, as "13:00 UTC yesterday" (or today). */
function sinceLabel(iso: string, now = Date.now()): string {
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return `${hourLabel(iso)} UTC ${day(Date.parse(iso)) === day(now) ? "today" : "yesterday"}`;
}

/**
 * Failed deliveries per hour, one series: bars in the ink, hover a bar for
 * its hour and count, a table for screen readers.
 */
function FailedChart({
  hours,
  capped,
  lastHour,
  asOf,
}: {
  hours: { hour: string; failed: number }[];
  capped: boolean;
  lastHour: { count: number; capped: boolean };
  /** When the report was read. */
  asOf: string;
}) {
  const [active, setActive] = useState<number | null>(null);
  const total = hours.reduce((sum, hour) => sum + hour.failed, 0);
  const max = Math.max(1, ...hours.map((hour) => hour.failed));
  const width = 720;
  const height = 120;
  const gap = 2;
  const bar = hours.length > 0 ? (width - gap * (hours.length - 1)) / hours.length : width;
  const shown = active !== null ? hours[active] : null;
  // The hours shown start at the top of the hour 23 hours ago, so the
  // window is named by its first hour rather than called the last 24 hours.
  // Today or yesterday as of the read, not the clock: a page left open
  // past midnight keeps naming the day its numbers were read on.
  const since = hours.length > 0 ? sinceLabel(hours[0].hour, Date.parse(asOf)) : null;

  return (
    <section aria-labelledby="health-failed" className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="health-failed" className="font-medium">
          Failed deliveries per hour
        </h2>
        <span className="text-xs text-muted-foreground tabular-nums">
          {count.format(total)}
          {capped ? "+" : ""} {since ? `since ${since}` : "in these hours"},{" "}
          {amount(lastHour.count, lastHour.capped)} in the last hour
        </span>
      </div>
      <Card className="space-y-2">
        <p className="h-5 text-xs text-muted-foreground tabular-nums" aria-live="polite">
          {shown
            ? `${hourLabel(shown.hour)} UTC: ${count.format(shown.failed)} failed`
            : total === 0
              ? since
                ? `No delivery failed since ${since}.`
                : "No delivery failed in these hours."
              : `Busiest hour: ${count.format(max)} failed. Point at a bar, or focus the chart and use the arrow keys, for its hour.`}
        </p>
        {/* Arrow keys step through the hours for anyone without a pointer. */}
        <div
          tabIndex={hours.length > 0 ? 0 : -1}
          role="group"
          aria-label="Failed deliveries per hour. Use the left and right arrow keys to read each hour."
          className="rounded-sm focus-visible:outline-offset-4"
          onFocus={() => setActive((current) => current ?? hours.length - 1)}
          onBlur={() => setActive(null)}
          onKeyDown={(event) => {
            if (hours.length === 0) return;
            const step =
              event.key === "ArrowLeft"
                ? -1
                : event.key === "ArrowRight"
                  ? 1
                  : event.key === "Home"
                    ? -hours.length
                    : event.key === "End"
                      ? hours.length
                      : 0;
            if (step === 0) return;
            event.preventDefault();
            setActive((current) =>
              Math.min(hours.length - 1, Math.max(0, (current ?? hours.length - 1) + step))
            );
          }}
        >
          <svg
            viewBox={`0 0 ${width} ${height}`}
            preserveAspectRatio="none"
            className="h-28 w-full overflow-visible"
            aria-hidden="true"
            onPointerLeave={() => setActive(null)}
          >
            <line
              x1={0}
              x2={width}
              y1={height - 0.5}
              y2={height - 0.5}
              className="stroke-border"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
            {hours.map((hour, index) => {
              const x = index * (bar + gap);
              const h = hour.failed === 0 ? 0 : Math.max(2, (hour.failed / max) * (height - 4));
              const r = Math.min(4, bar / 2, h);
              const y = height - h;
              return (
                <g key={hour.hour} onPointerEnter={() => setActive(index)}>
                  {/* The hit target is the whole column, taller than any bar. */}
                  <rect x={x} y={0} width={bar + gap} height={height} fill="transparent" />
                  {h > 0 && (
                    <path
                      d={`M${x},${height} V${y + r} Q${x},${y} ${x + r},${y} H${x + bar - r} Q${x + bar},${y} ${x + bar},${y + r} V${height} Z`}
                      className={cn(
                        "transition-colors",
                        active === index ? "fill-foreground" : "fill-foreground/55"
                      )}
                    />
                  )}
                </g>
              );
            })}
          </svg>
        </div>
        {hours.length > 0 && (
          <div
            className="flex justify-between text-[11px] text-muted-foreground tabular-nums"
            aria-hidden="true"
          >
            <span>{hourLabel(hours[0].hour)}</span>
            <span>{hourLabel(hours[Math.floor(hours.length / 2)].hour)}</span>
            <span>{hourLabel(hours[hours.length - 1].hour)}</span>
          </div>
        )}
        <table className="sr-only">
          <caption>Failed deliveries per hour, UTC</caption>
          <thead>
            <tr>
              <th scope="col">Hour</th>
              <th scope="col">Failed</th>
            </tr>
          </thead>
          <tbody>
            {hours.map((hour) => (
              <tr key={hour.hour}>
                <th scope="row">{hourLabel(hour.hour)}</th>
                <td>{hour.failed}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <p className="text-xs text-muted-foreground">
        A delivery fails after its last retry. Look at the destination on the account&rsquo;s
        endpoint before suspecting the worker: a customer&rsquo;s URL failing is not our fault.
      </p>
    </section>
  );
}

function CronJobs({ jobs, now }: { jobs: CronHealth[]; now: number }) {
  return (
    <section aria-labelledby="health-cron" className="space-y-2">
      <h2 id="health-cron" className="font-medium">
        Database jobs (pg_cron)
      </h2>
      {jobs.length === 0 ? (
        <Card className="text-sm text-muted-foreground" render={<p />}>
          No pg_cron jobs could be read.
        </Card>
      ) : (
        <Card className="p-0! overflow-x-auto">
          <table className="w-full min-w-[36rem] text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th scope="col" className="px-4 py-2 font-medium">
                  Job
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Schedule
                </th>
                <th scope="col" className="px-3 py-2 font-medium">
                  Last run
                </th>
                <th scope="col" className="px-3 py-2 text-right font-medium">
                  Failed, 24 h
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  <span className="sr-only">Level</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {jobs.map((job) => (
                <tr key={job.id} className="border-t align-top">
                  <th scope="row" className="px-4 py-2.5 text-left font-normal">
                    <span className="font-mono text-xs">{job.name}</span>
                    {!job.active && (
                      <span className="ml-2 text-xs text-muted-foreground">paused</span>
                    )}
                    {job.note && (
                      <span
                        className={cn("mt-1 block max-w-[52ch] text-xs", LEVEL_TEXT[job.level])}
                      >
                        {job.note}
                      </span>
                    )}
                    {job.lastFailureMessage && (
                      // A failing statement's message can quote row values.
                      <span className="ph-no-capture mt-1 block max-w-[60ch] break-words font-mono text-[11px] text-muted-foreground">
                        {job.lastFailureAt ? `${shortDateTime(job.lastFailureAt)}: ` : ""}
                        {job.lastFailureMessage}
                      </span>
                    )}
                  </th>
                  <td className="px-3 py-2.5 whitespace-nowrap font-mono text-xs">
                    {job.schedule}
                  </td>
                  <td className="px-3 py-2.5 whitespace-nowrap">
                    {job.lastStart ? (
                      <span title={shortDateTime(job.lastStart)}>
                        {timeAgo(job.lastStart, now)}
                        {job.lastStatus && job.lastStatus !== "succeeded" && (
                          <span className={cn("ml-1 text-xs", LEVEL_TEXT[job.level])}>
                            ({job.lastStatus})
                          </span>
                        )}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">None in 14 days</span>
                    )}
                  </td>
                  <td
                    className="px-3 py-2.5 text-right tabular-nums"
                    title={
                      job.countsPartial
                        ? "More runs happened in 24 hours than the page reads: these counts are a floor."
                        : undefined
                    }
                  >
                    {job.countsPartial && <span className="text-muted-foreground">at least </span>}
                    {job.failures24h > 0 ? (
                      <span className={LEVEL_TEXT[job.level]}>
                        {job.failures24h} of {job.runs24h}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">0 of {job.runs24h}</span>
                    )}
                  </td>
                  <td className="px-4 py-2.5">
                    <Level level={job.level} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </section>
  );
}

function Checks({ checks }: { checks: HealthReport["checks"] }) {
  return (
    <section aria-labelledby="health-checks" className="space-y-2">
      <h2 id="health-checks" className="font-medium">
        Status page checks
      </h2>
      <p className="max-w-[70ch] text-xs text-muted-foreground">
        Which of this server&rsquo;s checks ping status.webhooks.cc. Each is off until its setting
        is made; the addresses stay in the environment.
      </p>
      <Card className="p-0!" render={<ul />}>
        {checks.map((check) => (
          <li
            key={check.key}
            className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-t px-4 py-2.5 text-sm first:border-t-0"
          >
            <span>{check.label}</span>
            <span
              className={cn(
                "text-xs",
                check.on ? "text-muted-foreground" : "text-amber-700 dark:text-amber-400"
              )}
            >
              {check.on ? "On" : check.detail}
            </span>
          </li>
        ))}
      </Card>
    </section>
  );
}
