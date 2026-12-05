"use client";

import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/**
 * When something staff set ends: a few durations, no end, or a date and
 * time they pick (in their own time zone). Network blocks and rate-limit
 * overrides share it; the routes take an ISO time or null.
 */

export type EndPreset = "1h" | "24h" | "7d" | "30d" | "90d" | "none" | "date";

export interface EndChoice {
  preset: EndPreset;
  /** A datetime-local value, for "date". */
  date: string;
}

const PRESETS: { value: EndPreset; label: string; ms?: number }[] = [
  { value: "1h", label: "In 1 hour", ms: 3_600_000 },
  { value: "24h", label: "In 24 hours", ms: 86_400_000 },
  { value: "7d", label: "In 7 days", ms: 7 * 86_400_000 },
  { value: "30d", label: "In 30 days", ms: 30 * 86_400_000 },
  { value: "90d", label: "In 90 days", ms: 90 * 86_400_000 },
  { value: "none", label: "No end" },
  { value: "date", label: "On a date" },
];

/**
 * The end as the route takes it: an ISO time, null for none, or undefined
 * while the chosen date is missing or not in the future.
 */
export function resolveEnd(choice: EndChoice, now = Date.now()): string | null | undefined {
  if (choice.preset === "none") return null;
  const preset = PRESETS.find((entry) => entry.value === choice.preset);
  if (preset?.ms) return new Date(now + preset.ms).toISOString();
  const time = choice.date ? new Date(choice.date).getTime() : Number.NaN;
  // The routes want an end more than a minute ahead.
  if (!Number.isFinite(time) || time <= now + 60_000) return undefined;
  return new Date(time).toISOString();
}

/** "Ends Dec 11, 14:00", "No end", for confirmations. */
export function describeEnd(end: string | null): string {
  if (end === null) return "No end: it stays until staff change it.";
  return `Ends ${new Date(end).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  })}.`;
}

export function EndPicker({
  id,
  value,
  onChange,
}: {
  id: string;
  value: EndChoice;
  onChange: (next: EndChoice) => void;
}) {
  const dateMissing = value.preset === "date" && resolveEnd(value) === undefined;
  return (
    <div className="space-y-2">
      <Select
        value={value.preset}
        onValueChange={(preset) => onChange({ ...value, preset: preset as EndPreset })}
      >
        <SelectTrigger id={id} field className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {PRESETS.map((entry) => (
            <SelectItem key={entry.value} value={entry.value}>
              {entry.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {value.preset === "date" && (
        <>
          <Input
            field
            type="datetime-local"
            aria-label="End date and time"
            aria-invalid={dateMissing && value.date !== "" ? true : undefined}
            value={value.date}
            onChange={(event) => onChange({ ...value, date: event.target.value })}
          />
          {dateMissing && value.date !== "" && (
            <p className="text-xs text-destructive-ink">Pick a time at least a minute from now.</p>
          )}
        </>
      )}
    </div>
  );
}
