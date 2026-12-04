"use client";

import { useState, type ReactNode } from "react";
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
import { Switch } from "@/components/dashboard/settings-primitives";
import { useCopyWithFeedback } from "@/hooks/use-copy-with-feedback";
import { cn } from "@/lib/utils";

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
    clear: () => setNotice(null),
  };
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
