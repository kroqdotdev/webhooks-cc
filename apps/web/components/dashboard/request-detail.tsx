"use client";

import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { Tabs, TabsPanel } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import {
  Copy,
  Check,
  ChevronDown,
  Download,
  Send,
  Settings,
  Link as LinkIcon,
  StickyNote,
  X,
} from "lucide-react";
import { ReplayDialog } from "./replay-dialog";
import { useCopyWithFeedback } from "@/hooks/use-copy-with-feedback";
import { formatBytes, formatFullTimestamp } from "@/types/request";
import { hexDump, requestBodyBytes } from "@/lib/body-bytes";
import type { Request, ClickHouseRequest } from "@/types/request";
import { WEBHOOK_BASE_URL, SKIP_HEADERS_FOR_CURL } from "@/lib/constants";
import { detectFormat, formatBody, getFormatLabel, type BodyFormat } from "@/lib/format";
import { getHighlightLanguage, highlightBody, isTooLongToHighlight } from "@/lib/highlight";
import { trackRequestViewed, trackRequestDetailTabChanged } from "@/lib/analytics";
import { generatePayloadSchema, payloadSample } from "@webhooks-cc/sdk/schema";
import { hasSchemaSample, schemaRootName, type SchemaSource } from "@/lib/payload-schema";
import { JsonTree } from "./json-tree";
import { SectionTabList } from "./section-tabs";
import { SignatureTab, SignatureVerificationBadge } from "./signature-tab";
import { ProviderBadge } from "./provider-badge";
import { DeliveriesPane, type DeliveryEndpoint } from "./delivery-pane";
import { PayloadSchemaView } from "./payload-schema-view";
import { ShareRequestDialog } from "./share-request-dialog";
import { ResponseAnswer } from "./response-answer";
import { LiveResponseView } from "./live-response";
import { readLiveResponse } from "@/lib/live-response";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { CodeBox } from "@/components/ui/code";
import { Radio, RadioGroup } from "@/components/ui/radio-group";

/** Any request shape that has the fields needed for display. */
export type DisplayableRequest = Request | ClickHouseRequest;

/** Props for RequestDetail component. */
interface RequestDetailProps {
  /** The captured webhook request to display. */
  request: DisplayableRequest;
  /** Current active tab (controlled). */
  activeTab?: Tab;
  /** Callback when tab changes. */
  onTabChange?: (tab: Tab) => void;
  /** Changes whenever the owner sets the tab itself (not through onTabChange). */
  tabWrites?: number;
  /** Ref forwarded to the cURL copy button (for keyboard shortcuts). */
  curlBtnRef?: React.RefObject<HTMLButtonElement | null>;
  /** Persisted note for this request. */
  note?: string | null;
  /** Callback when note changes. */
  onNoteChange?: (note: string) => void;
  /** Callback to open endpoint settings (for the "Save to endpoint settings" link). */
  onOpenSettings?: () => void;
  /** Slug of the endpoint this request belongs to (used to prefill the manual-verify URL). */
  endpointSlug?: string;
  /** Shows the Deliveries tab: the endpoint's forwarding, and whether this user may redeliver. */
  deliveries?: {
    endpoint: DeliveryEndpoint;
    canRedeliver: boolean;
    onOpenForwarding?: () => void;
  };
  /** Recent requests the schema view looks through for ones with the same payload. */
  schemaCandidates?: SchemaSource[];
  /** Shows the Share button, for a signed-in user (share links take a session). */
  share?: { accessToken: string };
}

/**
 * Escapes a string for use inside shell double quotes.
 * In double-quoted strings, bash interprets: \ " ` $ and newlines.
 * This escapes those characters to prevent shell injection in curl commands.
 *
 * Note: Newlines and carriage returns are replaced with literal \n and \r
 * for display purposes. The curl command will send these as literals, not
 * as control characters. For exact reproduction of bodies with newlines,
 * users should use the Replay feature instead.
 */
function escapeForShellDoubleQuotes(str: string): string {
  return str
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/`/g, "\\`")
    .replace(/\$/g, "\\$")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r");
}

/**
 * Escapes a string for use inside shell single quotes.
 * Single-quoted strings interpret nothing except the quote itself.
 * To include a literal quote: end the string, add escaped quote, restart: 'foo'\''bar'
 */
function escapeForShellSingleQuotes(str: string): string {
  return str.replace(/'/g, "'\\''");
}

/** Valid HTTP methods - alphanumeric only to prevent shell injection */
const VALID_HTTP_METHOD = /^[A-Z]+$/;

/**
 * Generates a curl command that reproduces the captured request.
 * Skips host (set by curl), content-length (calculated by curl),
 * and connection (managed by curl) headers to avoid conflicts.
 */
function generateCurlCommand(request: DisplayableRequest): string {
  // Validate method is alphanumeric to prevent shell injection
  const safeMethod = VALID_HTTP_METHOD.test(request.method) ? request.method : "GET";
  const parts = [`curl -X ${safeMethod}`];
  for (const [key, value] of Object.entries(request.headers)) {
    if (!SKIP_HEADERS_FOR_CURL.includes(key.toLowerCase())) {
      const safeKey = escapeForShellDoubleQuotes(key);
      const safeValue = escapeForShellDoubleQuotes(value);
      parts.push(`-H "${safeKey}: ${safeValue}"`);
    }
  }
  if (request.body) {
    parts.push(`-d '${escapeForShellSingleQuotes(request.body)}'`);
  }
  // Ensure path starts with / and normalize
  const normalizedPath = request.path.startsWith("/") ? request.path : `/${request.path}`;
  let url = `${WEBHOOK_BASE_URL}${normalizedPath}`;
  const queryString = new URLSearchParams(request.queryParams).toString();
  if (queryString) url += `?${queryString}`;
  parts.push(`"${escapeForShellDoubleQuotes(url)}"`);
  return parts.join(" \\\n  ");
}

type BodyView = "tree" | "formatted" | "schema";
const BODY_VIEWS: BodyView[] = ["tree", "formatted", "schema"];
const BODY_VIEW_LABELS: Record<BodyView, string> = {
  tree: "Tree",
  formatted: "Formatted",
  schema: "Schema",
};

export type Tab = "body" | "response" | "headers" | "query" | "raw" | "signature" | "deliveries";
/** The tabs the number keys open, in order; the Response tab is shown only for live captures. */
export const TABS: Tab[] = ["body", "headers", "query", "raw", "signature", "deliveries"];
/** Every tab a URL may name. */
export const ALL_TABS: Tab[] = [...TABS, "response"];

export function RequestDetail({
  request,
  activeTab,
  tabWrites = 0,
  onTabChange,
  curlBtnRef,
  note,
  onNoteChange,
  onOpenSettings,
  endpointSlug,
  deliveries,
  schemaCandidates,
  share,
}: RequestDetailProps) {
  // What the app behind `whk tunnel --live` answered, for live captures only.
  const liveResponse = useMemo(
    () => readLiveResponse("liveResponse" in request ? request.liveResponse : undefined),
    [request]
  );
  // The Deliveries tab exists once the endpoint has (or had) a forwarding URL;
  // the Response tab, after Body, once the app behind a live tunnel answered.
  const tabs = (deliveries ? TABS : TABS.filter((entry) => entry !== "deliveries")).flatMap(
    (entry): Tab[] => (entry === "body" && liveResponse ? ["body", "response"] : [entry])
  );
  // A tab picked here shows at once: the owner's value (the dashboard's URL)
  // arrives a render later, and a tab bar that is told late selects twice.
  // Any change of the owner's value, or a tab the owner set itself, takes
  // over again. Without an owner, the pick is the tab.
  const [picked, setPicked] = useState<Tab | null>(null);
  const [owner, setOwner] = useState({ tab: activeTab, writes: tabWrites });
  if (owner.tab !== activeTab || owner.writes !== tabWrites) {
    setOwner({ tab: activeTab, writes: tabWrites });
    setPicked(null);
  }
  const requested = picked ?? activeTab ?? "body";
  const tab = tabs.includes(requested) ? requested : "body";
  const showTab = (next: Tab) => {
    setPicked(next);
    onTabChange?.(next);
  };

  const { copy: handleCopy, copiedKey: copied } = useCopyWithFeedback();
  const requestId = "id" in request ? request.id : request._id;

  // A layout CSS hides (the guest page mounts both, the dashboard keeps one
  // that was on screen) shows nobody anything, so it counts no view.
  const summaryRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (summaryRef.current?.getClientRects().length) trackRequestViewed(request.method);
  }, [requestId]); // eslint-disable-line react-hooks/exhaustive-deps

  const tabCounts = {
    headers: Object.keys(request.headers).length,
    query: Object.keys(request.queryParams).length,
  };
  const fullTime = formatFullTimestamp(request.receivedAt);
  // The exact bytes when the body was not UTF-8 (body_raw); shown as hex and replayed as is.
  // An octet-stream body that was valid UTF-8 is kept as text, so it reads as text.
  const isBinary = !!request.bodyRaw;
  const declaredFormat = useMemo(
    () => detectFormat(request.contentType, request.body),
    [request.contentType, request.body]
  );
  const bodyFormat = declaredFormat === "binary" && !isBinary ? "text" : declaredFormat;
  const bodyBytes = useMemo(
    () => (isBinary ? requestBodyBytes(request) : null),
    [isBinary, request]
  );
  // Kept here, so the choice outlives a look at another tab.
  const [bodyViewChoice, setBodyView] = useState<BodyView>("tree");
  return (
    <Tabs
      value={tab}
      onValueChange={(next: Tab) => {
        showTab(next);
        trackRequestDetailTabChanged(next);
      }}
      className="ph-no-capture flex flex-col h-full"
    >
      {/* Summary bar */}
      {/* Sized by the pane, not the window: beside the list the pane can be narrow. */}
      <div ref={summaryRef} className="@container border-b px-4 py-3 shrink-0">
        <div className="flex flex-col gap-3 @xl:flex-row @xl:items-center @xl:justify-between @xl:gap-4">
          <div className="min-w-0">
            <div className="font-mono font-bold text-sm break-all @xl:truncate">
              {request.method} {request.path}
            </div>
            <div className="text-xs text-muted-foreground font-mono mt-0.5 flex items-center gap-3 flex-wrap">
              {request.detectedProvider && <ProviderBadge provider={request.detectedProvider} />}
              {request.detectedEvent && (
                <span className="min-w-0 max-w-full truncate">{request.detectedEvent}</span>
              )}
              {request.ip && <span>{request.ip}</span>}
              <span>{formatBytes(request.size)}</span>
              <span>{fullTime}</span>
              {request.signatureVerified != null && (
                <SignatureVerificationBadge
                  signatureVerified={request.signatureVerified}
                  signatureError={request.signatureError}
                  signingProvider={request.signingProvider}
                  onClick={() => showTab("signature")}
                />
              )}
              <ResponseAnswer request={request} />
            </div>
          </div>
          {/* On phones every action is at least 36px tall (Share and Replay render their own buttons). */}
          <div className="flex items-center gap-2 shrink-0 max-md:[&_button]:min-h-9">
            <Button
              variant="surface"
              className="py-1.5! px-3! text-xs flex items-center gap-1.5"
              ref={curlBtnRef}
              onClick={() => handleCopy(generateCurlCommand(request), "curl")}
            >
              {copied === "curl" ? (
                <>
                  <Check className="h-3 w-3" />
                  Copied!
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" />
                  cURL
                </>
              )}
            </Button>
            {share && request.kind !== "email" && (
              <ShareRequestDialog
                requestId={requestId}
                headers={request.headers}
                queryParams={request.queryParams}
                accessToken={share.accessToken}
              />
            )}
            <ReplayDialog
              method={request.method}
              headers={request.headers}
              body={request.body}
              bodyBytes={bodyBytes ?? undefined}
            />
          </div>
        </div>
      </div>

      {/* Note bar */}
      {onNoteChange && <NoteBar note={note ?? null} onChange={onNoteChange} />}

      <SectionTabList
        label="Request sections"
        tabs={tabs.map((t) => ({
          id: t,
          label: t,
          count: t === "headers" || t === "query" ? tabCounts[t] : undefined,
        }))}
        active={tab}
      />

      {/* Tab content */}
      <TabsPanel value={tab} scroller className="flex-1 overflow-auto p-4">
        {tab === "body" && (
          <BodyPane
            request={request}
            requestId={requestId}
            format={bodyFormat}
            bytes={bodyBytes}
            viewChoice={bodyViewChoice}
            onViewChange={setBodyView}
            schemaCandidates={schemaCandidates}
            onCopy={handleCopy}
            copied={copied}
          />
        )}

        {tab === "headers" && (
          <CodeBox className="overflow-x-auto">
            <table className="text-sm font-mono w-full">
              <tbody>
                {Object.entries(request.headers).map(([key, value]) => (
                  <tr key={key} className="border-b border-foreground/20 last:border-0">
                    <td className="w-px pr-6 py-1.5 text-muted-foreground font-semibold whitespace-nowrap align-top">
                      {key}
                    </td>
                    <td className="py-1.5 break-all">{value}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CodeBox>
        )}

        {tab === "query" && (
          <div>
            {Object.keys(request.queryParams).length > 0 ? (
              <CodeBox className="overflow-x-auto">
                <table className="text-sm font-mono w-full">
                  <tbody>
                    {Object.entries(request.queryParams).map(([key, value]) => (
                      <tr key={key} className="border-b border-foreground/20 last:border-0">
                        <td className="w-px pr-6 py-1.5 text-muted-foreground font-semibold whitespace-nowrap align-top">
                          {key}
                        </td>
                        <td className="py-1.5 break-all">{value}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </CodeBox>
            ) : (
              <p className="text-sm text-muted-foreground">This request had no query string.</p>
            )}
          </div>
        )}

        {tab === "raw" && (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-muted-foreground">
                Raw body, {formatBytes(request.size)}
              </span>
              {request.body && (
                <Button
                  variant="surface"
                  className="py-1! max-md:min-h-9 px-2.5! text-xs flex items-center gap-1.5"
                  type="button"
                  onClick={() => handleCopy(request.body ?? "", "raw")}
                >
                  {copied === "raw" ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copied === "raw" ? "Copied" : "Copy"}
                </Button>
              )}
            </div>
            <CodeBox
              className="overflow-x-auto text-sm whitespace-pre-wrap break-all"
              render={<pre />}
            >
              {request.body || "(empty body)"}
            </CodeBox>
          </div>
        )}

        {tab === "response" && liveResponse && <LiveResponseView response={liveResponse} />}

        {tab === "signature" && (
          <SignatureTab
            request={request}
            onOpenSettings={onOpenSettings}
            endpointSlug={endpointSlug}
          />
        )}

        {tab === "deliveries" && deliveries && (
          <DeliveriesPane
            key={requestId}
            request={request}
            endpoint={deliveries.endpoint}
            canRedeliver={deliveries.canRedeliver}
            onOpenForwarding={deliveries.onOpenForwarding}
          />
        )}
      </TabsPanel>
    </Tabs>
  );
}

/**
 * The Body tab. It is mounted only while the tab shows, and each view works
 * out what it needs when it is the one on screen: formatting, highlighting
 * and parsing a large body all take long enough to feel.
 */
function BodyPane({
  request,
  requestId,
  format,
  bytes,
  viewChoice,
  onViewChange,
  schemaCandidates,
  onCopy,
  copied,
}: {
  request: DisplayableRequest;
  requestId: string;
  format: BodyFormat;
  /** The exact bytes of a body that was not UTF-8. */
  bytes: Uint8Array<ArrayBuffer> | null;
  viewChoice: BodyView;
  onViewChange: (view: BodyView) => void;
  schemaCandidates?: SchemaSource[];
  onCopy: (text: string, key: string) => void;
  copied: string | null;
}) {
  const schemaAvailable = useMemo(() => hasSchemaSample(request), [request]);
  // JSON tree view: parse once, show tree or formatted view
  const parsedJson = useMemo(() => {
    if (format !== "json" || !request.body) return null;
    try {
      return JSON.parse(request.body) as unknown;
    } catch {
      return null;
    }
  }, [request.body, format]);
  const bodyViews = BODY_VIEWS.filter(
    (view) => (view !== "tree" || parsedJson !== null) && (view !== "schema" || schemaAvailable)
  );
  const bodyView = bodyViews.includes(viewChoice) ? viewChoice : "formatted";

  return (
    <div className="relative">
      <div className="flex items-center gap-2 mb-2">
        <span className="text-[11px] font-mono font-bold text-muted-foreground">
          {getFormatLabel(format)}
        </span>
        {bodyViews.length > 1 && (
          <RadioGroup
            value={bodyView}
            onValueChange={(next) => onViewChange(next as BodyView)}
            aria-label="Body view"
            // A view switch keeps the light hairline it had as plain buttons,
            // not the darker control edge globals.css gives a radio group.
            className="flex items-center overflow-hidden rounded-sm border border-border!"
          >
            {bodyViews.map((view, i) => (
              <Radio
                key={view}
                value={view}
                className={cn(
                  "px-2.5 py-1 max-md:py-1.5 text-[11px] font-bold cursor-pointer transition-colors",
                  i > 0 && "border-l border-border",
                  bodyView === view
                    ? "bg-selected text-selected-foreground shadow-[inset_0_-2px_0_hsl(var(--primary))]"
                    : "hover:bg-muted"
                )}
              >
                {BODY_VIEW_LABELS[view]}
              </Radio>
            ))}
          </RadioGroup>
        )}
      </div>
      {request.body && bodyView !== "schema" && !bytes && (
        <BodyCopyDropdown
          request={request}
          body={request.body}
          format={format}
          schemaAvailable={schemaAvailable}
          onCopy={onCopy}
          copied={copied}
        />
      )}
      {bytes ? (
        <BinaryBody bytes={bytes} id={requestId} />
      ) : bodyView === "schema" ? (
        <PayloadSchemaView
          request={request}
          candidates={schemaCandidates}
          onCopy={onCopy}
          copied={copied}
        />
      ) : parsedJson !== null && bodyView === "tree" ? (
        <CodeBox className="overflow-x-auto p-3">
          <JsonTree data={parsedJson} />
        </CodeBox>
      ) : (
        <FormattedBody body={request.body} format={format} />
      )}
    </div>
  );
}

/** Over a text that highlightBody() leaves without colours for its length. */
export function NoColorNote() {
  return (
    <p className="mb-2 text-xs text-muted-foreground">
      Full body shown without syntax color to keep the page fast.
    </p>
  );
}

/** The body laid out for reading, in colour up to a size. */
function FormattedBody({ body, format }: { body: string | undefined; format: BodyFormat }) {
  const formatted = useMemo(
    () => (body ? formatBody(body, format) : "(empty body)"),
    [body, format]
  );
  const highlighted = useMemo(() => highlightBody(formatted, format), [formatted, format]);
  return (
    <>
      {isTooLongToHighlight(formatted, format) && <NoColorNote />}
      <CodeBox
        className="syntax-highlight overflow-x-auto text-sm whitespace-pre-wrap break-words"
        render={<pre />}
      >
        {/* Safe: highlightBody escapes plain/form/text/binary output and Prism.highlight encodes token text for json/xml. */}
        <code
          className={`language-${getHighlightLanguage(format)}`}
          dangerouslySetInnerHTML={{ __html: highlighted }}
        />
      </CodeBox>
    </>
  );
}

function jsonToCsvValue(json: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;

  const rows = Array.isArray(parsed) ? parsed : [parsed];
  if (rows.length === 0) return null;

  const allKeys = new Set<string>();
  for (const row of rows) {
    if (row && typeof row === "object") {
      for (const key of Object.keys(row as Record<string, unknown>)) {
        allKeys.add(key);
      }
    }
  }
  const keys = [...allKeys];
  if (keys.length === 0) return null;

  const escape = (val: unknown): string => {
    const str =
      val === null || val === undefined
        ? ""
        : typeof val === "object"
          ? JSON.stringify(val)
          : String(val);
    return str.includes(",") || str.includes('"') || str.includes("\n")
      ? `"${str.replace(/"/g, '""')}"`
      : str;
  };

  const header = keys.map(escape).join(",");
  const lines = rows.map((row) => {
    const obj = (row ?? {}) as Record<string, unknown>;
    return keys.map((k) => escape(obj[k])).join(",");
  });

  return [header, ...lines].join("\n");
}

function BodyCopyDropdown({
  request,
  body,
  format,
  schemaAvailable,
  onCopy,
  copied,
}: {
  request: DisplayableRequest;
  body: string;
  format: BodyFormat;
  schemaAvailable: boolean;
  onCopy: (text: string, key: string) => void;
  copied: string | null;
}) {
  const isCopied =
    copied === "body" || copied === "body-formatted" || copied === "ts" || copied === "csv";

  return (
    <div className="absolute top-0 right-0">
      {/* Not modal: a click elsewhere closes it and still lands, as before. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger
          render={
            <Button
              variant="surface"
              className="py-1! max-md:min-h-9 px-2! text-xs flex items-center gap-1"
            />
          }
        >
          {isCopied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
          {isCopied ? "Copied!" : "Copy"}
          <ChevronDown className="h-3 w-3" />
        </DropdownMenuTrigger>
        <DropdownMenuContent look="list" align="end" className="min-w-[180px]">
          <BodyCopyItems
            request={request}
            body={body}
            format={format}
            schemaAvailable={schemaAvailable}
            onCopy={onCopy}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** What the copy menu offers. Mounted while the menu is open; each text is made when it is picked. */
function BodyCopyItems({
  request,
  body,
  format,
  schemaAvailable,
  onCopy,
}: {
  request: DisplayableRequest;
  body: string;
  format: BodyFormat;
  schemaAvailable: boolean;
  onCopy: (text: string, key: string) => void;
}) {
  // Whether there is a CSV to offer is only known by making it.
  const csvBody = useMemo(() => jsonToCsvValue(body), [body]);
  const options: { key: string; label: string; value: () => string }[] = [
    { key: "body", label: "Raw body", value: () => body },
    { key: "body-formatted", label: "Formatted", value: () => formatBody(body, format) },
    ...(schemaAvailable
      ? [
          {
            key: "ts",
            label: "TypeScript interface",
            value: () =>
              generatePayloadSchema([payloadSample(request)], { name: schemaRootName(request) }),
          },
        ]
      : []),
    ...(csvBody ? [{ key: "csv", label: "CSV", value: () => csvBody }] : []),
  ];

  return options.map((opt, i) => (
    <DropdownMenuItem
      key={opt.key}
      look="list"
      onClick={() => onCopy(opt.value(), opt.key)}
      className={cn(i < options.length - 1 && "border-b")}
    >
      {opt.label}
    </DropdownMenuItem>
  ));
}

export function NoteBar({
  note,
  onChange,
}: {
  note: string | null;
  onChange: (note: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(note ?? "");
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelledRef = useRef(false);

  useEffect(() => {
    setDraft(note ?? "");
  }, [note]);

  useEffect(() => {
    if (editing) {
      cancelledRef.current = false;
      inputRef.current?.focus();
    }
  }, [editing]);

  const save = useCallback(() => {
    if (cancelledRef.current) return;
    onChange(draft);
    setEditing(false);
  }, [draft, onChange]);

  if (!editing && !note) {
    return (
      <button
        onClick={() => setEditing(true)}
        className="border-b px-4 py-1.5 max-md:py-2.5 text-xs text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors cursor-pointer flex items-center gap-1.5 shrink-0 w-full text-left"
      >
        <StickyNote className="h-3 w-3" />
        Add note...
      </button>
    );
  }

  if (editing) {
    return (
      <div className="border-b px-4 py-1.5 max-md:min-h-9 flex items-center gap-2 shrink-0">
        <StickyNote className="h-3 w-3 text-muted-foreground shrink-0" />
        <input
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          maxLength={280}
          onKeyDown={(e) => {
            if (e.key === "Enter") save();
            if (e.key === "Escape") {
              e.stopPropagation();
              cancelledRef.current = true;
              setDraft(note ?? "");
              setEditing(false);
            }
          }}
          onBlur={save}
          aria-label="Request note"
          className="flex-1 text-xs bg-transparent outline-none font-mono placeholder:text-muted-foreground min-w-0"
          placeholder="Type a note..."
        />
      </div>
    );
  }

  return (
    <div className="border-b px-4 py-1.5 max-md:py-0 flex items-center gap-2 shrink-0 group">
      <StickyNote className="h-3 w-3 text-muted-foreground shrink-0" />
      <button
        type="button"
        className="flex-1 text-xs font-mono truncate cursor-pointer text-left bg-transparent border-0 p-0 max-md:min-h-9"
        onClick={() => setEditing(true)}
        aria-label="Edit request note"
      >
        {note}
      </button>
      <button
        type="button"
        onClick={() => onChange("")}
        aria-label="Delete request note"
        className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 max-md:opacity-100 max-md:size-9 max-md:-mr-2 max-md:inline-flex max-md:items-center max-md:justify-center text-muted-foreground hover:text-foreground transition-opacity cursor-pointer"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  );
}

interface RequestDetailEmptyProps {
  slug?: string;
  onSendTest?: () => void;
  onOpenSettings?: () => void;
}

export function RequestDetailEmpty({ slug, onSendTest, onOpenSettings }: RequestDetailEmptyProps) {
  const { copy, isCopied } = useCopyWithFeedback();
  const copied = isCopied();
  const url = slug ? `${WEBHOOK_BASE_URL}/w/${slug}` : null;

  const handleCopy = () => {
    if (url) void copy(url);
  };

  // Minimal fallback when no slug is passed (shouldn't happen in practice)
  if (!slug) {
    return (
      <div className="flex items-center justify-center h-full text-muted-foreground">
        <p className="font-bold text-sm">Select a request to view details</p>
      </div>
    );
  }

  return (
    <div className="flex items-center justify-center h-full p-6">
      <div className="max-w-sm w-full space-y-5 text-center">
        <p className="font-bold text-sm text-muted-foreground">Select a request to view details</p>

        {/* Quick actions */}
        <div className="flex items-center justify-center gap-2 flex-wrap">
          {onSendTest && (
            <Button
              variant="surface"
              className="py-1.5! px-3! text-xs flex items-center gap-1.5"
              onClick={onSendTest}
            >
              <Send className="h-3 w-3" />
              Send Test
            </Button>
          )}
          {url && (
            <Button
              variant="surface"
              className="py-1.5! px-3! text-xs flex items-center gap-1.5"
              onClick={handleCopy}
            >
              {copied ? <Check className="h-3 w-3" /> : <LinkIcon className="h-3 w-3" />}
              {copied ? "Copied!" : "Copy URL"}
            </Button>
          )}
          {onOpenSettings && (
            <Button
              variant="surface"
              className="py-1.5! px-3! text-xs flex items-center gap-1.5"
              onClick={onOpenSettings}
            >
              <Settings className="h-3 w-3" />
              Settings
            </Button>
          )}
        </div>

        {/* Keyboard hint */}
        <p className="text-[11px] text-muted-foreground">
          Press{" "}
          <kbd className="px-1 py-0.5 rounded-sm border border-foreground/30 bg-muted font-mono text-[11px]">
            ?
          </kbd>{" "}
          for keyboard shortcuts
        </p>
      </div>
    </div>
  );
}

const HEX_PREVIEW_BYTES = 512;

/** A binary body: a hex preview of its first bytes and a download of all of them. */
function BinaryBody({ bytes, id }: { bytes: Uint8Array<ArrayBuffer>; id: string }) {
  const download = () => {
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `body-${id.slice(0, 8)}.bin`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
        <span>
          Binary body, {formatBytes(bytes.length)}.
          {bytes.length > HEX_PREVIEW_BYTES ? ` Showing the first ${HEX_PREVIEW_BYTES} bytes.` : ""}
        </span>
        <Button
          variant="surface"
          className="py-1! px-2.5! text-xs flex items-center gap-1.5"
          type="button"
          onClick={download}
        >
          <Download className="h-3.5 w-3.5" />
          Download body
        </Button>
      </div>
      <CodeBox className="overflow-x-auto text-xs leading-relaxed" render={<pre />}>
        {hexDump(bytes, HEX_PREVIEW_BYTES)}
      </CodeBox>
    </div>
  );
}
