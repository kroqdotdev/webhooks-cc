"use client";

import { INBOUND_EMAIL_FORMAT_NAMES } from "@webhooks-cc/sdk/email";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Braces,
  ChevronDown,
  Globe,
  Mail,
  MessageSquare,
  Sheet,
  FolderUp,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useAuth } from "@/components/providers/supabase-auth-provider";
import {
  emitDashboardEndpointsChanged,
  fetchDestinations,
  fetchGoogleConnections,
  reorderDestinations,
  updateDestination,
  type DashboardDestination,
  type DashboardEndpoint,
} from "@/lib/dashboard-api";
import { describeConditions } from "@/lib/condition-labels";
import { isChatUrl } from "@/lib/forwarding/format";
import { chatServiceName, formatCappedCount } from "@/lib/forwarding/display";
import { StatusDot } from "./delivery-journey";
import { DestinationEditor, type DestinationPreset } from "./destination-editor";
import {
  readGoogleReturn,
  withoutGoogleReturn,
  type GoogleReturn,
} from "@/lib/integrations/google-return";
import { Section, Switch } from "./settings-primitives";
import { useDocumentVisible, useOnScreen } from "./use-delivery-summary";
import { Button } from "@/components/ui/button";

/**
 * Where an endpoint's captures go: a list of destinations, each a row that
 * says in one line what it gets and how, with its last 24 hours, and opens
 * into its editor. Notifications are one of them (a chat message, at most
 * one a second). Adding one starts from what it is for: your server, a
 * chat channel, or a JSON body of your own.
 */

const PRESETS: { id: DestinationPreset; label: string; detail: string; icon: typeof Globe }[] = [
  {
    id: "server",
    label: "Your server",
    detail: "Requests relayed as they came, emails as signed JSON.",
    icon: Globe,
  },
  {
    id: "chat",
    label: "Slack or Discord",
    detail: "A message in a channel for each request, or a heads-up at most once a second.",
    icon: MessageSquare,
  },
  {
    id: "template",
    label: "Your own JSON",
    detail: "Pick the fields to send and shape the body, for Zapier, n8n or your own API.",
    icon: Braces,
  },
  {
    id: "sheets",
    label: "Google Sheets",
    detail: "A row in a spreadsheet for each email or request, with the columns you choose.",
    icon: Sheet,
  },
  {
    id: "file_drop",
    label: "File drop",
    detail:
      "A CSV, XML or JSON file on your SFTP, FTP or S3 server, per email or per batch. Business.",
    icon: FolderUp,
  },
  {
    id: "inbound",
    label: "Inbound email handler",
    detail:
      "Emails shaped as Postmark, SendGrid, Mailgun or CloudMailin post them, to test your handler.",
    icon: Mail,
  },
];

const FORMAT_NAMES: Record<string, string> = {
  as_received: "As received",
  json: "Signed JSON",
  template: "Your JSON",
  chat: "Chat message",
  sheets: "Google Sheets",
  file_drop: "File drop",
  ...INBOUND_EMAIL_FORMAT_NAMES,
};

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** The row's name: the one given, else the channel or host it goes to. */
function titleOf(destination: DashboardDestination): string {
  if (destination.name) return destination.name;
  if (formatName(destination) === "Chat message" && isChatUrl(destination.url)) {
    return `${chatServiceName(destination.url)} channel`;
  }
  return hostOf(destination.url);
}

/** Where a capture goes, for the confirmation after adding one. */
function whereTo(destination: DashboardDestination): string {
  if (destination.format === "sheets") return "your spreadsheet";
  if (formatName(destination) === "Chat message" && isChatUrl(destination.url)) {
    return `the ${chatServiceName(destination.url)} channel`;
  }
  return hostOf(destination.url);
}

function formatName(destination: DashboardDestination): string {
  if (destination.format !== "auto") return FORMAT_NAMES[destination.format];
  if (isChatUrl(destination.url)) return "Chat message";
  return destination.http ? "As received" : "Signed JSON";
}

/** The row's sentence: what it gets, when, and how often. */
function describe(destination: DashboardDestination): string {
  const kinds =
    destination.http && destination.email
      ? "HTTP requests and emails"
      : destination.http
        ? "HTTP requests"
        : "Emails";
  const filter = destination.filter
    ? `, only when ${describeConditions(destination.filter.conditions, destination.filter.logic)}`
    : "";
  const throttle =
    destination.throttleSeconds > 0
      ? `, at most one every ${destination.throttleSeconds === 1 ? "second" : `${destination.throttleSeconds} s`}`
      : "";
  const delay = destination.delaySeconds > 0 ? `, ${destination.delaySeconds} s after arrival` : "";
  return `${kinds}${filter}${throttle}${delay}.`;
}

function Health({ destination }: { destination: DashboardDestination }) {
  const summary = destination.summary;
  if (!summary) return null;
  const { delivered, failed, skipped } = summary.last24h;
  if (delivered + failed + skipped + summary.pending === 0) {
    return <span className="text-xs text-muted-foreground">Nothing sent in 24 h</span>;
  }
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      <span className="inline-flex items-center gap-1.5">
        <StatusDot tone="delivered" />
        <span className="font-mono">{formatCappedCount(delivered)}</span> delivered
      </span>
      {summary.pending > 0 && (
        <span className="inline-flex items-center gap-1.5">
          <StatusDot tone="retrying" />
          <span className="font-mono">{formatCappedCount(summary.pending)}</span> waiting
        </span>
      )}
      {failed > 0 && (
        <span className="inline-flex items-center gap-1.5">
          <StatusDot tone="failed" />
          <span className="font-mono">{formatCappedCount(failed)}</span> failed
        </span>
      )}
      {skipped > 0 && (
        <span className="text-muted-foreground">
          <span className="font-mono">{formatCappedCount(skipped)}</span> filtered out
        </span>
      )}
    </span>
  );
}

/**
 * Whether Google Sheets is set up on this server, as the Sheets editor learns
 * it; null until known. Asked once the picker shows.
 */
function useSheetsAvailable(accessToken: string | undefined): boolean | null {
  const [available, setAvailable] = useState<boolean | null>(null);
  useEffect(() => {
    if (!accessToken) return;
    let current = true;
    fetchGoogleConnections(accessToken)
      .then((info) => current && setAvailable(info.available))
      // Unknown stays offered; the editor says what is wrong.
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [accessToken]);
  return available;
}

function PresetPicker({
  onPick,
  email,
}: {
  onPick: (preset: DestinationPreset) => void;
  /** Whether the endpoint receives email (the inbound handler preset is for that). */
  email: boolean;
}) {
  const { session } = useAuth();
  const sheetsAvailable = useSheetsAvailable(session?.access_token);
  const presets = email ? PRESETS : PRESETS.filter((preset) => preset.id !== "inbound");
  return (
    <div className={cn("grid gap-2", presets.length === 4 ? "sm:grid-cols-2" : "sm:grid-cols-3")}>
      {presets.map((preset) => {
        const Icon = preset.icon;
        // A server without the Google integration offers no dead end.
        const unavailable = preset.id === "sheets" && sheetsAvailable === false;
        return (
          <button
            key={preset.id}
            type="button"
            onClick={() => onPick(preset.id)}
            disabled={unavailable}
            data-destination-preset=""
            className={cn(
              "text-left border rounded-md p-3 bg-card transition-colors motion-reduce:transition-none space-y-1",
              unavailable ? "opacity-60 cursor-not-allowed" : "hover:bg-muted/60 cursor-pointer"
            )}
          >
            <span className="flex items-center gap-2 text-sm font-semibold">
              <Icon className="h-4 w-4" />
              {preset.label}
            </span>
            <span className="block text-xs text-muted-foreground">
              {unavailable ? "Not set up on this server yet." : preset.detail}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function DestinationsSection({
  endpoint,
  onSeeDeliveries,
}: {
  endpoint: DashboardEndpoint;
  onSeeDeliveries: () => void;
}) {
  const { session } = useAuth();
  const accessToken = session?.access_token;
  const sectionRef = useRef<HTMLElement>(null);
  const onScreen = useOnScreen(sectionRef);
  const documentVisible = useDocumentVisible();
  const [destinations, setDestinations] = useState<DashboardDestination[] | null>(null);
  // Apart, so a load that works again does not clear why a change failed.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The open rows, by id, and the closed ones that hold unsaved edits (false):
  // those stay mounted. Any other starts from the saved settings when opened.
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [adding, setAdding] = useState<DestinationPreset | null>(null);
  const [picking, setPicking] = useState(false);
  // After a save: the row to bring into view once the list has it, and the
  // confirmation under the list.
  const [revealId, setRevealId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ id: string; text: string; added: boolean } | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (noticeTimer.current && clearTimeout(noticeTimer.current)), []);

  // Picking a preset (or opening the picker) unmounts the button that had
  // focus. Focus moves on to what replaced it rather than falling to the page:
  // the new editor's first field ("Send to" for most), or the first preset.
  const addingRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!adding) return;
    const box = addingRef.current;
    if (!box) return;
    const field = box.querySelector<HTMLElement>(
      "input:not([type=hidden]):not([disabled]), select:not([disabled]), textarea:not([disabled])"
    );
    const target = field ?? box.querySelector<HTMLElement>("[data-new-destination-title]");
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "nearest" });
  }, [adding]);
  useEffect(() => {
    if (!picking) return;
    sectionRef.current
      ?.querySelector<HTMLButtonElement>("[data-destination-preset]:not([disabled])")
      ?.focus({ preventScroll: true });
  }, [picking]);

  // Back from connecting a Google account: open the Sheets editor that
  // started it again, so it can say how it went, and tidy the address.
  const [googleReturn, setGoogleReturn] = useState<GoogleReturn | null>(null);
  useEffect(() => {
    const back = readGoogleReturn(window.location.search);
    if (!back) return;
    setGoogleReturn(back);
    if (back.editor === "new") setAdding("sheets");
    else setOpen((prev) => ({ ...prev, [back.editor]: true }));
    window.history.replaceState(
      window.history.state,
      "",
      withoutGoogleReturn(window.location.href)
    );
  }, []);
  const outcomeFor = (editor: string) =>
    googleReturn?.editor === editor ? googleReturn.outcome : null;

  // Reads of the list, numbered: one asked for before a change here, or before
  // a read already shown, would put old rows back.
  const lastRead = useRef(0);
  const shownRead = useRef(0);
  const dropEarlierReads = () => {
    shownRead.current = lastRead.current;
  };
  const load = useCallback(async () => {
    if (!accessToken) return;
    const read = ++lastRead.current;
    try {
      const list = await fetchDestinations(accessToken, endpoint.slug, { summary: true });
      if (read <= shownRead.current) return;
      shownRead.current = read;
      setDestinations(list);
      setLoadError(null);
    } catch (err) {
      if (read <= shownRead.current) return;
      setLoadError(err instanceof Error ? err.message : "Destinations could not be loaded.");
    }
  }, [accessToken, endpoint.slug]);

  useEffect(() => {
    void load();
  }, [load]);

  // Keep the health lines current while the section is on screen.
  useEffect(() => {
    if (!onScreen || !documentVisible) return;
    const timer = setInterval(() => void load(), 15_000);
    return () => clearInterval(timer);
  }, [onScreen, documentVisible, load]);

  const setRowOpen = (id: string, isOpen: boolean) => {
    const keep = isOpen || !!document.querySelector(`#destination-${id} [data-unsaved]`);
    setOpen((prev) => {
      const next = { ...prev };
      if (keep) next[id] = isOpen;
      else delete next[id];
      return next;
    });
  };

  const changed = () => {
    dropEarlierReads();
    void load();
    emitDashboardEndpointsChanged();
  };

  const confirmSaved = (saved: DashboardDestination, added: boolean) => {
    // An edit stays where it is, with the editor's own "Saved."; a new row is
    // brought into view, since the form it was made in has gone.
    if (added) setRevealId(saved.id);
    setNotice({
      id: saved.id,
      added,
      text: !added
        ? "Destination saved."
        : saved.enabled
          ? `Destination added. The next capture is sent to ${whereTo(saved)}.`
          : "Destination added. It is off, so nothing is sent yet.",
    });
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 4000);
  };

  // A saved row comes into view and takes focus, so the save lands somewhere
  // visible rather than wherever the closed editor left the page.
  useEffect(() => {
    if (!revealId || !destinations?.some((d) => d.id === revealId)) return;
    const row = document.getElementById(`destination-${revealId}`);
    setRevealId(null);
    if (!row) return;
    (row.firstElementChild ?? row).scrollIntoView({ block: "nearest" });
    row.focus({ preventScroll: true });
  }, [revealId, destinations]);

  const setEnabled = async (destination: DashboardDestination, enabled: boolean) => {
    if (!accessToken) return;
    setError(null);
    dropEarlierReads();
    setDestinations(
      (prev) => prev?.map((d) => (d.id === destination.id ? { ...d, enabled } : d)) ?? prev
    );
    try {
      await updateDestination(accessToken, endpoint.slug, destination.id, { enabled });
      changed();
    } catch (err) {
      setError(err instanceof Error ? err.message : "The destination could not be changed.");
      void load();
    }
  };

  const move = async (index: number, by: -1 | 1) => {
    if (!accessToken || !destinations) return;
    const ids = destinations.map((d) => d.id);
    const target = index + by;
    if (target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    setError(null);
    dropEarlierReads();
    setDestinations(ids.map((id) => destinations.find((d) => d.id === id)!));
    try {
      await reorderDestinations(accessToken, endpoint.slug, ids);
    } catch (err) {
      setError(err instanceof Error ? err.message : "The order could not be saved.");
    }
    void load();
  };

  const signingConfigured = !!endpoint.signingProvider;
  const emailFieldNames = (endpoint.emailFields ?? []).map((field) => field.name);
  const count = destinations?.length ?? 0;
  const anyDelivered = (destinations ?? []).some(
    (d) => d.summary && d.summary.last24h.delivered + d.summary.last24h.failed > 0
  );

  return (
    <Section
      id="forwarding"
      sectionRef={sectionRef}
      title="Forwarding"
      description="Send what this endpoint captures to your servers and chat channels. Each destination chooses what it gets and how it is sent; every delivery is queued, retried if it is not accepted, and logged."
    >
      {/* What a save did, announced. Fixed rather than sr-only's absolute:
          nothing positioned holds it, and an absolute one would stretch the
          page below the settings pane. */}
      <p role="status" aria-live="polite" className="sr-only fixed!">
        {notice?.text}
      </p>
      {(error || loadError) && <p className="text-sm text-destructive-ink">{error ?? loadError}</p>}
      {destinations === null && !loadError && (
        <p className="text-sm text-muted-foreground">Loading destinations...</p>
      )}

      {destinations !== null && count === 0 && !adding && (
        <div className="space-y-2">
          <p className="text-sm">Nothing is forwarded yet. Where should captures go?</p>
          <PresetPicker onPick={setAdding} email={!!endpoint.emailAddress} />
        </div>
      )}

      {count > 0 && (
        <ul
          aria-label="Destinations"
          className="border rounded-md divide-y divide-border/30 overflow-hidden"
        >
          {destinations!.map((destination, index) => {
            const isOpen = open[destination.id] ?? false;
            const panelId = `destination-panel-${destination.id}`;
            const title = titleOf(destination);
            return (
              <Collapsible
                key={destination.id}
                open={isOpen}
                onOpenChange={(next) => setRowOpen(destination.id, next)}
                render={
                  <li
                    id={`destination-${destination.id}`}
                    tabIndex={-1}
                    className="group/row bg-card outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  />
                }
              >
                <div className="flex items-start gap-3 px-3 py-3">
                  <div className="pt-0.5">
                    <Switch
                      id={`${panelId}-on`}
                      checked={destination.enabled}
                      onChange={(enabled) => void setEnabled(destination, enabled)}
                      label={`${title} on`}
                    />
                  </div>
                  <CollapsibleTrigger
                    className={cn(
                      "flex-1 min-w-0 text-left space-y-1 cursor-pointer",
                      !destination.enabled && "opacity-60"
                    )}
                  >
                    <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="text-sm font-semibold">{title}</span>
                      <span className="text-xs text-muted-foreground font-mono truncate max-w-[24rem]">
                        {destination.name ? hostOf(destination.url) : ""}
                      </span>
                      <span className="ml-auto text-[11px] font-bold text-muted-foreground">
                        {formatName(destination)}
                      </span>
                    </span>
                    <span className="block text-[13px] text-muted-foreground">
                      {destination.enabled ? describe(destination) : "Off. Nothing is sent."}
                    </span>
                    <Health destination={destination} />
                    {!isOpen && (
                      <span className="hidden text-xs font-semibold group-has-[[data-unsaved]]/row:block">
                        Unsaved changes
                      </span>
                    )}
                    {notice?.added && notice.id === destination.id && (
                      // Shown where the eye lands; the status line under the list announces it.
                      <span aria-hidden className="block text-xs font-semibold text-primary">
                        {notice.text}
                      </span>
                    )}
                  </CollapsibleTrigger>
                  <div className="flex flex-col items-center gap-1 pt-0.5">
                    <CollapsibleTrigger
                      aria-label={`${isOpen ? "Close" : "Open"} ${title}`}
                      className="group inline-flex items-center justify-center h-7 w-7 rounded-sm text-muted-foreground hover:text-foreground hover:bg-muted cursor-pointer"
                    >
                      <ChevronDown className="h-4 w-4 transition-transform motion-reduce:transition-none group-data-panel-open:rotate-180" />
                    </CollapsibleTrigger>
                  </div>
                </div>
                <CollapsiblePanel
                  id={panelId}
                  keepMounted={destination.id in open}
                  className="px-3 pb-4 pt-4 border-t border-border/20"
                >
                  <DestinationEditor
                    slug={endpoint.slug}
                    destination={destination}
                    googleOutcome={outcomeFor(destination.id)}
                    signingConfigured={signingConfigured}
                    emailFieldNames={emailFieldNames}
                    onSaved={(saved) => {
                      setDestinations(
                        (prev) =>
                          prev?.map((d) =>
                            d.id === saved.id ? { ...saved, summary: d.summary } : d
                          ) ?? prev
                      );
                      // Saved while closed: nothing is left to keep it for.
                      setOpen(({ [saved.id]: isOpen, ...rest }) =>
                        isOpen ? { ...rest, [saved.id]: isOpen } : rest
                      );
                      confirmSaved(saved, false);
                      changed();
                    }}
                    // The reason is in the editor, whose row may be closed.
                    onSaveFailed={() => setRowOpen(destination.id, true)}
                    onDeleted={() => {
                      setDestinations(
                        (prev) => prev?.filter((d) => d.id !== destination.id) ?? prev
                      );
                      changed();
                    }}
                  />
                  {count > 1 && (
                    <div className="flex flex-wrap items-center gap-2 pt-3 mt-3 border-t border-border/20">
                      <span className="text-xs text-muted-foreground">Place in the list</span>
                      <Button
                        variant="surface"
                        className="py-1! px-2.5! text-xs inline-flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
                        type="button"
                        onClick={() => void move(index, -1)}
                        disabled={index === 0}
                      >
                        <ArrowUp className="h-3 w-3" /> Up
                      </Button>
                      <Button
                        variant="surface"
                        className="py-1! px-2.5! text-xs inline-flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
                        type="button"
                        onClick={() => void move(index, 1)}
                        disabled={index === count - 1}
                      >
                        <ArrowDown className="h-3 w-3" /> Down
                      </Button>
                    </div>
                  )}
                </CollapsiblePanel>
              </Collapsible>
            );
          })}
        </ul>
      )}

      {adding && (
        <div ref={addingRef} className="border rounded-md p-3 bg-card space-y-3">
          <p
            data-new-destination-title
            tabIndex={-1}
            className="text-sm font-semibold outline-none"
          >
            New destination: {PRESETS.find((p) => p.id === adding)?.label}
          </p>
          <DestinationEditor
            slug={endpoint.slug}
            destination={null}
            preset={adding}
            googleOutcome={adding === "sheets" ? outcomeFor("new") : null}
            signingConfigured={signingConfigured}
            emailFieldNames={emailFieldNames}
            onSaved={(saved) => {
              setAdding(null);
              setRowOpen(saved.id, true);
              confirmSaved(saved, true);
              changed();
            }}
            onCancel={() => setAdding(null)}
          />
        </div>
      )}

      {count > 0 && !adding && (
        <div className="space-y-2">
          {picking ? (
            <>
              <PresetPicker
                email={!!endpoint.emailAddress}
                onPick={(preset) => {
                  setPicking(false);
                  setAdding(preset);
                }}
              />
              <button
                type="button"
                onClick={() => setPicking(false)}
                className="text-xs text-muted-foreground underline underline-offset-2 cursor-pointer"
              >
                Cancel
              </button>
            </>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <Button
                variant="surface"
                className={cn(
                  "py-1.5! px-3! text-xs",
                  count >= 10 && "opacity-50 cursor-not-allowed"
                )}
                type="button"
                onClick={() => setPicking(true)}
                disabled={count >= 10}
              >
                Add destination
              </Button>
              {count >= 10 && (
                <span className="text-xs text-muted-foreground">
                  An endpoint can send to at most 10 destinations.
                </span>
              )}
              {anyDelivered && (
                <button
                  type="button"
                  onClick={onSeeDeliveries}
                  className="text-xs underline underline-offset-2 cursor-pointer ml-auto"
                >
                  See deliveries
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </Section>
  );
}
