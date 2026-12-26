"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";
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
import { Button } from "@/components/ui/button";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
import { Switch } from "@/components/dashboard/settings-primitives";
import { useCopyWithFeedback } from "@/hooks/use-copy-with-feedback";
import type { HealthLevel } from "@/lib/ops/health";
import { apiFetch } from "@/lib/support/client";
import { cn } from "@/lib/utils";
import { useOps } from "./ops-shell";

/*
 * Pieces the account and team administration sections share: a result line,
 * a confirmation that names what will change, and an id that copies.
 */

export interface ActionNotice {
  ok: boolean;
  text: string;
  warnings?: string[];
}

export function useActionNotice() {
  const [notice, setNotice] = useState<ActionNotice | null>(null);
  return {
    notice,
    ok: (text: string, warnings: string[] = []) => setNotice({ ok: true, text, warnings }),
    fail: (error: unknown) =>
      setNotice({
        ok: false,
        text: error instanceof Error ? error.message : "Something went wrong.",
      }),
  };
}

/**
 * What a staff route answers for `path`: read at once, again when the path
 * changes, and whenever `load()` is called. Only the latest read counts, and
 * an answer is never shown under another path. `onFail` hears a failed read
 * for a page that shows it as a notice; the others show `error`.
 */
export function useOpsLoad<T>(path: string, onFail?: (error: unknown) => void) {
  const { token } = useOps();
  const [answer, setAnswer] = useState<{ path: string; data: T } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reads = useRef(0);
  // A `load` kept from an earlier render still reads the path shown now.
  const now = useRef({ path, onFail });
  useEffect(() => {
    now.current = { path, onFail };
  });

  const load = useCallback(async () => {
    const mine = ++reads.current;
    const { path } = now.current;
    try {
      const data = await apiFetch<T>(token, path);
      if (mine !== reads.current) return;
      setAnswer({ path, data });
      setError(null);
    } catch (failure) {
      if (mine !== reads.current) return;
      setError(failure instanceof Error ? failure.message : "Something went wrong.");
      now.current.onFail?.(failure);
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load, path]);

  return { data: answer?.path === path ? answer.data : null, error, setError, load };
}

/** One line under the page's controls: what an action did, or why it failed. */
export function NoticeLine({ notice, testId }: { notice: ActionNotice | null; testId?: string }) {
  if (!notice) return null;
  return (
    <p
      role={notice.ok ? "status" : "alert"}
      className={cn("text-sm", notice.ok ? "text-muted-foreground" : "text-destructive-ink")}
      data-testid={testId}
    >
      {notice.text}
    </p>
  );
}

/** What an action did, and anything it left for staff to finish. */
export function ActionResult({ notice }: { notice: ActionNotice | null }) {
  // The live region stays mounted, so a screen reader hears the first result
  // too; a failure is an alert inside it, announced at once.
  return (
    <div role="status" className="space-y-1 text-sm empty:hidden">
      {notice &&
        (notice.ok ? (
          <p className="text-foreground">{notice.text}</p>
        ) : (
          <p role="alert" className="text-destructive-ink">
            {notice.text}
          </p>
        ))}
      {notice?.warnings?.map((warning) => (
        <p key={warning} className="text-destructive-ink">
          {warning}
        </p>
      ))}
    </div>
  );
}

/** Why a page did not load, with a button that asks again. */
export function LoadError({
  children,
  onRetry,
  role,
  className,
}: {
  children: ReactNode;
  onRetry?: () => void;
  role?: "alert";
  className?: string;
}) {
  return (
    <div role={role} className={cn("flex flex-wrap items-center gap-3", className)}>
      <p className="text-sm text-destructive-ink">{children}</p>
      {onRetry && (
        <Button size="sm" variant="outline" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}

/** The switch between a list's views, such as open and resolved. */
export function ViewSwitch<T extends string>({
  label,
  value,
  onChange,
  options,
  className,
}: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: readonly (readonly [T, string])[];
  className?: string;
}) {
  return (
    <RadioGroup
      value={value}
      onValueChange={(next) => onChange(next as T)}
      aria-label={label}
      className={cn("flex items-center gap-1 text-xs", className)}
    >
      {options.map(([option, text]) => (
        <Radio
          key={option}
          value={option}
          className={cn(
            "rounded-md px-2 py-1 focus-visible:outline-offset-2",
            value === option
              ? "bg-selected font-medium text-selected-foreground"
              : "text-muted-foreground hover:bg-muted"
          )}
        >
          {text}
        </Radio>
      ))}
    </RadioGroup>
  );
}

export interface Confirmation {
  title: string;
  /** Exactly what changes, in a sentence or three. */
  body: ReactNode;
  button: string;
  destructive?: boolean;
  /** Offers to email the owner a short notice; the switch's starting value. */
  notify?: boolean;
  /** Extra fields (an address, a reason) between the text and the buttons. */
  fields?: ReactNode;
  /** Whether the fields are filled in well enough to go ahead. */
  ready?: boolean;
  /** Runs the action; true closes the dialog. */
  run: (notify: boolean) => Promise<boolean>;
}

/**
 * The one confirmation every administration action goes through. It stays
 * open while the action runs, so a slow or failed call is visible, and
 * closes only when the action says it is done.
 */
export function ConfirmDialog({
  confirmation,
  onClose,
}: {
  confirmation: Confirmation | null;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [notify, setNotify] = useState(true);
  const [shownFor, setShownFor] = useState<Confirmation | null>(null);
  if (confirmation !== shownFor) {
    setShownFor(confirmation);
    setNotify(confirmation?.notify ?? false);
  }
  return (
    <AlertDialog
      open={confirmation !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <AlertDialogContent className="max-h-[90dvh] w-[calc(100%-2rem)] overflow-y-auto">
        <AlertDialogHeader>
          <AlertDialogTitle>{confirmation?.title}</AlertDialogTitle>
          <AlertDialogDescription render={<div />} className="space-y-2">
            {confirmation?.body}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {confirmation?.fields}
        {confirmation?.notify !== undefined && (
          <div className="flex items-start gap-3 rounded-md border p-3">
            <Switch
              id="ops-confirm-notify"
              checked={notify}
              onChange={setNotify}
              label="Email the owner a short notice"
              describedBy="ops-confirm-notify-help"
            />
            <div className="text-sm">
              <label htmlFor="ops-confirm-notify" className="font-medium">
                Email the owner a short notice
              </label>
              <p id="ops-confirm-notify-help" className="text-muted-foreground">
                It says what support did and how to reach us. Turn it off when you tell them on a
                ticket, or when telling them would warn whoever took the account over.
              </p>
            </div>
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy || confirmation?.ready === false}
            className={cn(
              confirmation?.destructive &&
                "bg-destructive text-destructive-foreground hover:bg-destructive/90"
            )}
            onClick={(event) => {
              event.preventDefault();
              if (!confirmation) return;
              setBusy(true);
              void confirmation
                .run(confirmation.notify !== undefined && notify)
                .then((done) => {
                  if (done) onClose();
                })
                .finally(() => setBusy(false));
            }}
          >
            {busy ? "Working..." : confirmation?.button}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** An id in monospace that copies on click, with an optional link out. */
export function CopyValue({
  value,
  href,
  hrefLabel,
}: {
  value: string;
  href?: string | null;
  hrefLabel?: string;
}) {
  const { copy, isCopied } = useCopyWithFeedback();
  const copied = isCopied();
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <button
        type="button"
        onClick={() => void copy(value)}
        className="inline-flex min-w-0 items-center gap-1.5 rounded-sm text-left font-mono text-xs hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`Copy ${value}`}
      >
        <span className="break-all">{value}</span>
        {copied ? (
          <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
        ) : (
          <Copy className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        )}
      </button>
      {href && (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
        >
          {hrefLabel ?? "Open"}
          <ExternalLink className="h-3 w-3" aria-hidden="true" />
        </a>
      )}
    </span>
  );
}

export function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{term}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

export const LEVEL_TEXT: Record<HealthLevel, string> = {
  ok: "text-muted-foreground",
  warn: "text-amber-700 dark:text-amber-400",
  bad: "text-destructive-ink",
};

export const count = new Intl.NumberFormat("en-US");

/** "Pro", "Team Business": a plan key as people read it. */
export function planLabel(plan: string): string {
  switch (plan) {
    case "team":
      return "Teams";
    case "team_business":
      return "Team Business";
    default:
      return plan.charAt(0).toUpperCase() + plan.slice(1);
  }
}
