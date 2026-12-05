"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import type { BillingException, BillingExceptionList } from "@/lib/ops/billing-exceptions";
import { ApiError, apiFetch, shortDateTime, timeAgo } from "@/lib/support/client";
import { cn } from "@/lib/utils";
import { useOps } from "./ops-shell";

const MAX_NOTE = 1000;
const ALL_KINDS = "all";

/** Each kind shown, by its title, with how many there are, most first. */
function kindsOf(items: BillingException[]): { kind: string; title: string; count: number }[] {
  const byKind = new Map<string, { kind: string; title: string; count: number }>();
  for (const item of items) {
    const seen = byKind.get(item.kind);
    if (seen) seen.count += 1;
    else byKind.set(item.kind, { kind: item.kind, title: item.title, count: 1 });
  }
  return [...byKind.values()].sort((a, b) => b.count - a.count || a.title.localeCompare(b.title));
}

/**
 * Billing exceptions (lib/ops/billing-exceptions.ts): what billing left for
 * a person, with what to do, until staff mark each handled with a note.
 */
export function OpsBillingExceptions() {
  const { token } = useOps();
  const [view, setView] = useState<"open" | "handled">("open");
  const [data, setData] = useState<BillingExceptionList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Notes refused saves left without their cards, one per case (by its
  // key), each kept until dismissed so it can be copied back.
  const [unsaved, setUnsaved] = useState<
    { key: string; title: string; account: string | null; note: string; reopened: boolean }[]
  >([]);
  const [kind, setKind] = useState<string>(ALL_KINDS);
  const loads = useRef(0);

  // The list it showed, or null when a newer load took over or it failed.
  const load = useCallback(async (): Promise<BillingExceptionList | null> => {
    const mine = ++loads.current;
    try {
      const answer = await apiFetch<BillingExceptionList>(token, `/api/ops/billing?view=${view}`);
      if (mine !== loads.current) return null;
      setData(answer);
      setError(null);
      return answer;
    } catch (loadError) {
      if (mine !== loads.current) return null;
      setError(
        loadError instanceof Error ? loadError.message : "Billing exceptions could not be loaded."
      );
      return null;
    }
  }, [token, view]);

  useEffect(() => {
    setData(null);
    void load();
  }, [load]);
  // A save that finishes after staff switched views reloads the view shown
  // now, not the one its card was rendered in.
  const loadShown = useRef(load);
  useEffect(() => {
    loadShown.current = load;
  }, [load]);

  const kinds = data ? kindsOf(data.items) : [];
  // A kind that left the list (its last item handled) falls back to every kind.
  const shownKind = kinds.some((option) => option.kind === kind) ? kind : ALL_KINDS;
  const shownItems =
    data && shownKind !== ALL_KINDS
      ? data.items.filter((item) => item.kind === shownKind)
      : (data?.items ?? []);

  return (
    <div className="max-w-4xl space-y-4 p-6 lg:p-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-lg font-semibold">Billing exceptions</h1>
        <RadioGroup
          value={view}
          onValueChange={(next) => {
            setNotice(null);
            setView(next as typeof view);
          }}
          aria-label="Exceptions to show"
          className="flex gap-1 text-xs"
        >
          {(["open", "handled"] as const).map((value) => (
            <Radio
              key={value}
              value={value}
              className={cn(
                "rounded-md px-2 py-1 focus-visible:outline-offset-2",
                view === value
                  ? "bg-selected font-medium text-selected-foreground"
                  : "text-muted-foreground hover:bg-muted"
              )}
            >
              {value === "open"
                ? `Open${data && view === "open" ? ` (${data.open})` : ""}`
                : "Handled"}
            </Radio>
          ))}
        </RadioGroup>
      </div>
      <p className="max-w-[70ch] text-sm text-muted-foreground">
        What billing left for a person: second subscriptions, changes that may or may not have been
        made, payments that bought something else. Settle each in Polar, then mark it handled with
        what you did. An item opens again when billing records its case again, as a failure that
        recurs does.
      </p>
      <div aria-live="polite">
        {notice && <p className="text-sm text-muted-foreground">{notice}</p>}
        {unsaved.length > 0 && (
          <ul className="space-y-2">
            {unsaved.map((entry) => {
              const name = entry.account ? `${entry.title} (${entry.account})` : entry.title;
              return (
                <li
                  key={entry.key}
                  aria-label={`Unsaved note: ${name}`}
                  className="space-y-2 rounded-md border border-dashed px-3 py-2 text-sm"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <p className="ph-no-capture">
                      {name} happened again while you wrote
                      {entry.reopened ? ", so it is open again" : ""}. Your note was not saved:
                    </p>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-label={`Dismiss the unsaved note: ${name}`}
                      onClick={() =>
                        setUnsaved((all) => all.filter((other) => other.key !== entry.key))
                      }
                    >
                      Dismiss
                    </Button>
                  </div>
                  <p className="ph-no-capture whitespace-pre-wrap break-words">{entry.note}</p>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <div role="alert">
        {error && (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm text-destructive-ink">{error}</p>
            <Button size="sm" variant="outline" onClick={() => void load()}>
              Try again
            </Button>
          </div>
        )}
      </div>
      {!data ? (
        error ? null : (
          <div role="status" aria-label="Loading" className="space-y-3">
            <Skeleton className="h-40 w-full rounded-md" />
            <Skeleton className="h-40 w-full rounded-md" />
          </div>
        )
      ) : data.items.length === 0 ? (
        <Card className="text-sm text-muted-foreground" render={<p />}>
          {view === "open"
            ? "Nothing in billing is waiting for a person."
            : "Nothing has been marked handled that is still on record."}
        </Card>
      ) : (
        <>
          {kinds.length > 1 && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Label htmlFor="billing-kind" className="text-muted-foreground">
                Show
              </Label>
              <Select value={shownKind} onValueChange={(value) => setKind(String(value))}>
                <SelectTrigger id="billing-kind" field className="w-full sm:w-auto sm:min-w-72">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_KINDS}>Every kind ({data.items.length})</SelectItem>
                  {kinds.map((option) => (
                    <SelectItem key={option.kind} value={option.kind}>
                      {option.title} ({option.count})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          {!data.polarLinks && (
            <p className="text-xs text-muted-foreground">
              Links into Polar are missing: its organisation could not be read with this
              server&rsquo;s token. Ids are shown instead.
            </p>
          )}
          {data.more && (
            <p className="text-xs text-muted-foreground">
              {view === "open"
                ? `The newest ${data.items.length} of ${data.open} open items are shown. Older ones appear as these are handled.`
                : `The newest ${data.items.length} handled items are shown.`}
            </p>
          )}
          <ul className="space-y-3">
            {shownItems.map((item) => (
              <ExceptionCard
                key={item.key}
                item={item}
                token={token}
                onChanged={(message) => {
                  setNotice(message);
                  void loadShown.current();
                }}
                onError={setError}
                onStale={async (draft) => {
                  setError(null);
                  setNotice(null);
                  const shown = await loadShown.current();
                  // A handled item that happened again is open again, so it
                  // leaves the handled list and its card with the draft. A
                  // reload that failed or gave way to another may not show
                  // the card either, so the draft is kept then too.
                  if (!shown || !shown.items.some((other) => other.key === item.key)) {
                    // A later refusal of the same case replaces its own
                    // note, never another case's.
                    setUnsaved((all) => [
                      ...all.filter((other) => other.key !== item.key),
                      {
                        key: item.key,
                        title: item.title,
                        account: item.account?.label ?? null,
                        note: draft,
                        reopened: item.handled !== null,
                      },
                    ]);
                  }
                }}
              />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function ExceptionCard({
  item,
  token,
  onChanged,
  onError,
  onStale,
}: {
  item: BillingException;
  token: string | null;
  onChanged: (message: string) => void;
  onError: (message: string) => void;
  /** The item happened again since it was read: reload it into this card. */
  onStale: (draft: string) => void;
}) {
  const [writing, setWriting] = useState(false);
  const [note, setNote] = useState(item.handled?.note ?? "");
  // When the item last happened as the person read it when they began the
  // note. A reload while they write (after saving another card, say) can
  // bring a repeat into this card; the note is still saved against what
  // they read, so the server refuses it until they confirm the new state.
  const [seen, setSeen] = useState(item.at);
  const [busy, setBusy] = useState(false);
  const noteId = `note-${item.key}`;
  const moved = writing && seen !== item.at;
  // Saving is disabled while the repeat is unread, which would leave focus
  // nowhere: take it to the button that reads it, and once it is read (that
  // button goes), to the save it was holding back, or to the note when the
  // save stays disabled for want of one.
  const readIt = useRef<HTMLElement>(null);
  const submit = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const wasMoved = useRef(false);
  useEffect(() => {
    if (moved) readIt.current?.focus();
    else if (wasMoved.current) {
      if (submit.current && !submit.current.disabled) submit.current.focus();
      else field.current?.focus();
    }
    wasMoved.current = moved;
  }, [moved]);

  const begin = () => {
    // The note as it is now: another staff member may have changed it.
    setNote(item.handled?.note ?? "");
    setSeen(item.at);
    setWriting(true);
  };

  const save = async () => {
    setBusy(true);
    try {
      await apiFetch(token, "/api/ops/billing/handled", {
        method: "POST",
        json: { key: item.key, note: note.trim(), seen },
      });
      setWriting(false);
      onChanged(item.handled ? "Note updated." : `Marked handled: ${item.title}.`);
    } catch (saveError) {
      if (saveError instanceof ApiError && saveError.status === 409) {
        // The editor stays open with the note; the reload brings the repeat
        // into this card, which then asks for it to be read first.
        onStale(note.trim());
        return;
      }
      onError(saveError instanceof Error ? saveError.message : "The note could not be saved.");
    } finally {
      setBusy(false);
    }
  };

  const reopen = async () => {
    setBusy(true);
    try {
      await apiFetch(token, `/api/ops/billing/handled?key=${encodeURIComponent(item.key)}`, {
        method: "DELETE",
      });
      onChanged(`Reopened: ${item.title}.`);
    } catch (reopenError) {
      onError(reopenError instanceof Error ? reopenError.message : "It could not be reopened.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="space-y-3" render={<li />}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="font-medium">{item.title}</h2>
        <span className="text-xs text-muted-foreground" title={shortDateTime(item.at)}>
          {timeAgo(item.at)}
          {item.occurrences > 1 ? `, recorded ${item.occurrences} times` : ""}
        </span>
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm ph-no-capture">
        <dt className="text-muted-foreground">Account</dt>
        <dd className="min-w-0 break-words ph-no-capture">
          {item.account ? (
            item.account.href ? (
              <Link href={item.account.href} className="text-primary hover:underline">
                {item.account.label}
              </Link>
            ) : (
              item.account.label
            )
          ) : (
            <span className="text-muted-foreground">Not recorded</span>
          )}
        </dd>
        {item.facts.map((fact) => (
          <FactRow key={`${fact.label}:${fact.value}`} label={fact.label} value={fact.value} />
        ))}
      </dl>
      <div className="space-y-2 text-sm">
        <p className="max-w-[72ch]">{item.what}</p>
        <p className="max-w-[72ch] border-l-2 border-primary/50 pl-3">
          <span className="font-medium">To do: </span>
          {item.todo}
        </p>
      </div>
      {item.links.length > 0 && (
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {item.links.map((link) => (
            <li key={link.href}>
              {link.external ? (
                <a
                  href={link.href}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  {link.label}
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  <span className="sr-only">(opens in a new tab)</span>
                </a>
              ) : (
                <Link href={link.href} className="text-primary hover:underline">
                  {link.label}
                </Link>
              )}
            </li>
          ))}
        </ul>
      )}
      {item.earlier && !writing && (
        <div className="rounded-md border border-dashed px-3 py-2 text-sm ph-no-capture">
          <p className="text-xs text-muted-foreground">
            Marked handled by {item.earlier.by}, {shortDateTime(item.earlier.at)}, before it
            happened again
          </p>
          <p className="whitespace-pre-wrap break-words">{item.earlier.note}</p>
        </div>
      )}
      {item.handled && !writing && (
        <div className="rounded-md bg-muted/60 px-3 py-2 text-sm ph-no-capture">
          <p className="text-xs text-muted-foreground">
            Handled by {item.handled.by}, {shortDateTime(item.handled.at)}
          </p>
          <p className="whitespace-pre-wrap break-words">{item.handled.note}</p>
        </div>
      )}
      {!item.handleable ? (
        <p className="text-xs text-muted-foreground">
          Settled on the page linked above; it leaves this list on its own.
        </p>
      ) : writing ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Label htmlFor={noteId}>What you did</Label>
          <Textarea
            ref={field}
            id={noteId}
            field
            value={note}
            onChange={(event) => setNote(event.target.value)}
            maxLength={MAX_NOTE}
            rows={3}
            aria-describedby={`${noteId}-hint`}
            className="ph-no-capture"
            autoFocus
          />
          <p id={`${noteId}-hint`} className="text-xs text-muted-foreground">
            Kept with the item for staff, never sent to the account. The item leaves the open list.
          </p>
          {moved && (
            <div
              role="status"
              className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-dashed px-3 py-2 text-sm"
            >
              <p id={`${noteId}-moved`} className="max-w-[60ch]">
                This happened again while you wrote ({timeAgo(item.at)}
                {item.occurrences > 1 ? `, recorded ${item.occurrences} times` : ""}). Read it
                above, then confirm your note still covers it.
              </p>
              <Button
                ref={readIt}
                aria-describedby={`${noteId}-moved`}
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setSeen(item.at)}
              >
                I have read it
              </Button>
            </div>
          )}
          <div className="flex gap-2">
            <Button
              ref={submit}
              type="submit"
              size="sm"
              disabled={busy || moved || note.trim().length === 0}
            >
              {busy ? "Saving..." : item.handled ? "Save note" : "Mark handled"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setWriting(false);
                setNote(item.handled?.note ?? "");
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={begin}>
            {item.handled ? "Edit note" : "Mark handled"}
          </Button>
          {item.handled && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void reopen()}>
              {busy ? "Reopening..." : "Reopen"}
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}

function FactRow({ label, value }: { label: string; value: string }) {
  const looksLikeId = /^[0-9a-f-]{20,}$|^[a-z_]+:[^\s]+$/i.test(value);
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={cn("min-w-0 break-words", looksLikeId && "font-mono text-xs leading-5")}>
        {value}
      </dd>
    </>
  );
}
