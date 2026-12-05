"use client";

import { useEffect, useId, useState } from "react";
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
import { Textarea } from "@/components/ui/textarea";
import {
  MODERATION_CATEGORIES,
  REASON_MAX,
  REASON_MIN,
  type ModerationCategory,
} from "@/lib/moderation/categories";
import { cn } from "@/lib/utils";

/*
 * The one confirmation for every moderation action in the operations center
 * (migration 00116): it says what will happen, updated as staff choose, and
 * asks for what the action needs (what was broken, the reason in staff's own
 * words, a timeout's end, whether the owner is emailed, a typed email for a
 * deletion). Nothing happens until its button is pressed.
 */

export type UntilChoice = "24h" | "7d" | "30d" | "custom" | "none";

export interface DialogValues {
  category: ModerationCategory | null;
  reason: string;
  until: UntilChoice;
  /** A datetime-local value, in the browser's time zone. */
  customUntil: string;
  email: boolean;
  keepEvidence: boolean;
  deleteAccount: boolean;
  confirmEmail: string;
}

export interface DialogSpec {
  title: string;
  intro: string;
  button: string;
  destructive: boolean;
  /** Ask what was broken (the statement's rule). */
  category: boolean;
  /** The category preselected, such as the one already recorded. */
  categoryDefault?: ModerationCategory | null;
  /** Ask for an end: "required" for a timeout, "optional" to allow "until lifted". */
  until?: "required" | "optional";
  /** The end preselected. */
  untilDefault?: UntilChoice;
  reasonLabel: string;
  reasonPlaceholder: string;
  /** Under the reason: where it goes. */
  reasonHint: (values: DialogValues) => string;
  /** Offer to email the owner; null when nobody can be emailed (with why). */
  email?: { label: string; defaultOn: boolean } | { unavailable: string };
  keepEvidence?: boolean;
  /** Offer "also delete the account" (a ban). */
  deleteAccount?: boolean;
  /** Ask for the account's email typed out: always, or only once deleteAccount is ticked. */
  confirmEmail?: { email: string; always: boolean };
  /** What will happen, given the choices so far. */
  consequences: (values: DialogValues) => string[];
  /** Null when it was done (the dialog closes), else why it failed, shown beside the buttons. */
  submit: (values: DialogValues, until: Date | null) => Promise<string | null>;
}

const PRESETS: { value: UntilChoice; label: string; ms: number }[] = [
  { value: "24h", label: "24 hours", ms: 86_400_000 },
  { value: "7d", label: "7 days", ms: 7 * 86_400_000 },
  { value: "30d", label: "30 days", ms: 30 * 86_400_000 },
];

/** The end a choice names, or null for "until lifted" or an empty custom date. */
export function untilOf(values: DialogValues, now = Date.now()): Date | null {
  const preset = PRESETS.find((entry) => entry.value === values.until);
  if (preset) return new Date(now + preset.ms);
  if (values.until === "custom" && values.customUntil) {
    const date = new Date(values.customUntil);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

/** "Dec 10, 09:30 (08:30 UTC)": local time first, UTC for the statement. */
export function endLabel(date: Date): string {
  const local = date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const utc = date.toISOString().slice(11, 16);
  return `${local} (${utc} UTC)`;
}

function initial(spec: DialogSpec): DialogValues {
  return {
    category: spec.categoryDefault ?? null,
    reason: "",
    until: spec.untilDefault ?? (spec.until === "optional" ? "none" : "7d"),
    customUntil: "",
    email: !!spec.email && "defaultOn" in spec.email && spec.email.defaultOn,
    keepEvidence: false,
    deleteAccount: false,
    confirmEmail: "",
  };
}

export function ModerationDialog({
  spec,
  onClose,
}: {
  spec: DialogSpec | null;
  onClose: () => void;
}) {
  const id = useId();
  const [values, setValues] = useState<DialogValues | null>(spec ? initial(spec) : null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // The clock the presets count from, moved on while the dialog is open.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setValues(spec ? initial(spec) : null);
    setFailure(null);
    setNow(Date.now());
  }, [spec]);
  useEffect(() => {
    if (!spec) return;
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [spec]);
  if (!spec || !values) return null;

  const set = (patch: Partial<DialogValues>) => {
    setFailure(null);
    setValues({ ...values, ...patch });
  };
  const csam = values.category === "csam";
  const emailOffered = !!spec.email && "defaultOn" in spec.email;
  const until = spec.until ? untilOf(values, now) : null;
  const untilOk =
    !spec.until ||
    (values.until === "none" && spec.until === "optional") ||
    (until !== null && until.getTime() > now + 60_000 && until.getTime() < now + 366 * 86_400_000);
  const reasonOk =
    values.reason.trim().length >= REASON_MIN && values.reason.trim().length <= REASON_MAX;
  const needsEmail = !!spec.confirmEmail && (spec.confirmEmail.always || values.deleteAccount);
  const emailTyped =
    !needsEmail ||
    values.confirmEmail.trim().toLowerCase() === spec.confirmEmail!.email.trim().toLowerCase();
  const ready = (!spec.category || values.category !== null) && reasonOk && untilOk && emailTyped;
  const consequences = spec.consequences(values);

  return (
    <AlertDialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <AlertDialogContent className="ph-no-capture max-h-[92dvh] overflow-y-auto">
        <AlertDialogHeader>
          <AlertDialogTitle>{spec.title}</AlertDialogTitle>
          <AlertDialogDescription>{spec.intro}</AlertDialogDescription>
        </AlertDialogHeader>

        <div className="space-y-4 text-sm">
          {spec.category && (
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-category`}>What it broke</Label>
              <Select
                value={values.category ?? ""}
                onValueChange={(value) =>
                  set({
                    category: value as ModerationCategory,
                    // Child sexual abuse gets no statement: the police decide.
                    ...(value === "csam" ? { email: false } : {}),
                  })
                }
              >
                <SelectTrigger id={`${id}-category`} field>
                  <SelectValue placeholder="Pick one" />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(MODERATION_CATEGORIES).map(([key, label]) => (
                    <SelectItem key={key} value={key}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {spec.until && (
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">Ends</legend>
              <RadioGroup
                value={values.until}
                onValueChange={(value) => set({ until: value as UntilChoice })}
                aria-label="Ends"
                className="inline-flex flex-wrap gap-1 rounded-md border p-1"
              >
                {[
                  ...(spec.until === "optional"
                    ? [{ value: "none" as UntilChoice, label: "Until lifted" }]
                    : []),
                  ...PRESETS,
                  { value: "custom" as UntilChoice, label: "Pick a date" },
                ].map((choice) => (
                  <Radio
                    key={choice.value}
                    value={choice.value}
                    className="rounded px-3 py-1 text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-checked:bg-selected data-checked:font-medium data-checked:text-foreground"
                  >
                    {choice.label}
                  </Radio>
                ))}
              </RadioGroup>
              {values.until === "custom" && (
                <Input
                  type="datetime-local"
                  aria-label="End date and time, your time zone"
                  value={values.customUntil}
                  onChange={(event) => set({ customUntil: event.target.value })}
                  className="max-w-64"
                />
              )}
              {until && (
                <p
                  className={cn(
                    "text-xs",
                    untilOk ? "text-muted-foreground" : "text-destructive-ink"
                  )}
                >
                  {untilOk
                    ? `Ends ${endLabel(until)}.`
                    : "Pick an end at least a minute ahead and at most a year away."}
                </p>
              )}
            </fieldset>
          )}

          <div className="space-y-1.5">
            <Label htmlFor={`${id}-reason`}>{spec.reasonLabel}</Label>
            <Textarea
              id={`${id}-reason`}
              field
              value={values.reason}
              onChange={(event) => set({ reason: event.target.value })}
              maxLength={REASON_MAX}
              rows={4}
              placeholder={spec.reasonPlaceholder}
            />
            <p className="text-xs text-muted-foreground">{spec.reasonHint(values)}</p>
          </div>

          {spec.keepEvidence && (
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={values.keepEvidence}
                onChange={(event) => set({ keepEvidence: event.target.checked })}
              />
              <span>
                Keep its latest 200 requests as evidence first, unread
                <span className="block text-xs text-muted-foreground">
                  Kept under a report for a year, where staff can read, hold or release them.
                </span>
              </span>
            </label>
          )}

          {spec.deleteAccount && (
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={values.deleteAccount}
                onChange={(event) => set({ deleteAccount: event.target.checked })}
              />
              <span>
                Also delete the account
                <span className="block text-xs text-muted-foreground">
                  As the owner&rsquo;s own deletion: subscriptions revoked, endpoints, captures and
                  owned teams deleted. The ban stays.
                </span>
              </span>
            </label>
          )}

          {spec.email &&
            ("unavailable" in spec.email ? (
              <p className="text-xs text-muted-foreground">{spec.email.unavailable}</p>
            ) : (
              <label className={cn("flex items-start gap-2", csam && "opacity-60")}>
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={values.email && !csam}
                  disabled={csam}
                  onChange={(event) => set({ email: event.target.checked })}
                />
                <span>
                  {spec.email.label}
                  {csam && (
                    <span className="block text-xs text-muted-foreground">
                      Never for child sexual abuse: the police decide when the person may know.
                    </span>
                  )}
                </span>
              </label>
            ))}

          {needsEmail && (
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-confirm`}>
                Type <span className="font-mono ph-no-capture">{spec.confirmEmail!.email}</span> to
                confirm
              </Label>
              <Input
                id={`${id}-confirm`}
                value={values.confirmEmail}
                onChange={(event) => set({ confirmEmail: event.target.value })}
                autoComplete="off"
                spellCheck={false}
                className="ph-no-capture"
              />
            </div>
          )}

          <div className="rounded-md border p-3">
            <p className="font-medium">What happens</p>
            <ul className="mt-1.5 list-disc space-y-1 pl-5 text-muted-foreground">
              {consequences.map((line) => (
                <li key={line}>{line}</li>
              ))}
              {emailOffered && !csam && (
                <li>{values.email ? "The owner is emailed." : "The owner is not emailed."}</li>
              )}
            </ul>
          </div>
        </div>

        {failure && (
          <p role="alert" className="text-sm text-destructive-ink" data-testid="dialog-failure">
            {failure}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy || !ready}
            className={cn(
              spec.destructive &&
                "bg-destructive text-destructive-foreground hover:bg-destructive/90"
            )}
            onClick={(event) => {
              event.preventDefault();
              setBusy(true);
              setFailure(null);
              // Presets count from the moment of the click, not when the dialog last ticked.
              const end = spec.until ? untilOf(values) : null;
              void spec
                .submit({ ...values, email: values.email && !csam }, end)
                .then((failed) => {
                  if (failed === null) onClose();
                  else setFailure(failed);
                })
                .finally(() => setBusy(false));
            }}
          >
            {busy ? "Working..." : spec.button}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
