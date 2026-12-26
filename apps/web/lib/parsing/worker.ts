import type { Layout, LineItemsSpec, ParsedAttachment, ParsedEmail } from "@webhooks-cc/sdk/email";
import { createAdminClient } from "@/lib/supabase/admin";
import { getRequestsByIds, type RequestRecord } from "@/lib/supabase/requests";
import type { Json } from "@/lib/supabase/database";
import { emailFieldValues, storedEmailFields } from "@/lib/email-fields";
import { planEntitlements, teamEntitlements } from "@/lib/entitlements";
import { createFailureStreak, reportLoopFailure } from "@/lib/failure-streak";
import { reportError } from "@/lib/observability";
import { withStatus } from "@/lib/transient-errors";
import { serverEnv } from "@/lib/env";
import { startHeartbeat } from "@/lib/status/heartbeat";
import { attachmentKey } from "@/lib/storage/attachments";
import { getObjectBytes, isObjectStorageConfigured, putObject } from "@/lib/storage/object-store";
import { rest } from "@/lib/turns";
import { forAccount, JobError, runOnThread, timeWaited } from "@/lib/thread";
import type { FileRead } from "@/lib/thread-jobs";
import { fitParsed } from "./fit";
import {
  attachmentMatcher,
  chooseLayout,
  layoutFieldValues,
  lineItemsFromText,
  LINE_ITEMS_BUDGET_MS,
  storedLayouts,
  type LineItems,
} from "./layouts";
import {
  MAX_PAGES_PER_FILE,
  MAX_PARSE_BYTES,
  parserFormatFor,
  runParser,
  unreadable,
  type ParserFormat,
} from "./parser";

/**
 * Parses emails for endpoints with layouts (migration 00069). capture_webhook()
 * queues a job per email instead of its deliveries; this loop leases jobs
 * (fairly: one in flight per account), picks the layout, finds its fields
 * and line items, parses the attachments it asks for in the sandboxed
 * parser, charges each file's pages once (charge_parsed_file), stores each
 * file's full parse beside the email (m/{id}/p/{index}.json, failures too,
 * so a replay or the preview reads it again instead of parsing) and
 * completes the job with its claim, which queues the deliveries.
 *
 * Every step is bounded: a job has a time budget across its files and its
 * layout work and a limit on its waits for the thread (lib/thread.ts), the
 * result kept inline is cut to about 1 MB (fit.ts), and a job whose process
 * keeps dying is given up by the claim after five tries.
 */

const POLL_MS = 1000;
const CONCURRENCY = 3;
/** Longer than the most a job can take (its budget and waits plus a parse), so a lease never runs out mid-job. */
const LEASE_SECONDS = 600;
/** After this many tries a job completes without a result, so its deliveries still go. */
const MAX_ATTEMPTS = 5;
/** A failed try waits this long times its number before the next. */
const RETRY_BACKOFF_MS = 15_000;
/** Attachments parsed per email at most. */
const MAX_FILES = 20;
/** One job's time across its files and layouts, without what its searches wait for their turn on the thread. */
const JOB_BUDGET_MS = 90_000;
/**
 * How long those may wait, all together. Past it the job is tried again later
 * instead: parts left out because others kept the threads busy would be wrong.
 */
const JOB_WAIT_MS = 120_000;
/** How far past the budget a stored parse may still be read back. */
const STORED_READ_GRACE_MS = 60_000;
/** Rows of each sheet kept in the result inline; the rest stay in the stored parse. */
const INLINE_ROWS = 1000;
const INLINE_TEXT = 256 * 1024;
const SPREADSHEETS = new Set<ParserFormat>(["csv", "tsv", "xlsx", "xls", "ods"]);

function parsedKey(requestId: string, index: number): string {
  return `m/${requestId}/p/${index}.json`;
}

export interface Account {
  userId: string | null;
  teamId: string | null;
  layoutsCap: number;
}

/** The account the email was billed to; a failed read throws, so the job is retried rather than billed to the wrong account. */
export async function accountOf(
  requestId: string,
  endpointUserId: string | null
): Promise<Account> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("requests")
    .select("team_id, user_id")
    .eq("id", requestId)
    .maybeSingle<{ team_id: string | null; user_id: string | null }>();
  if (error) throw error;
  const teamId = data?.team_id ?? null;
  if (teamId) {
    const { data: team, error: teamError } = await admin
      .from("teams")
      .select("business")
      .eq("id", teamId)
      .maybeSingle<{ business: boolean }>();
    if (teamError) throw teamError;
    return {
      userId: null,
      teamId,
      layoutsCap: teamEntitlements(team?.business ?? false).layoutsPerEndpoint,
    };
  }
  const userId = data?.user_id ?? endpointUserId;
  if (!userId) return { userId: null, teamId: null, layoutsCap: 0 };
  const { data: user, error: userError } = await admin
    .from("users")
    .select("plan")
    .eq("id", userId)
    .maybeSingle<{ plan: string }>();
  if (userError) throw userError;
  return { userId, teamId: null, layoutsCap: planEntitlements(user?.plan).layoutsPerEndpoint };
}

interface ParseOptions {
  /** Charge and run the parser; a preview only reads stored parses. */
  mayCharge: boolean;
  /** Read line items from the first spreadsheet that matches and has rows. */
  lineItems: LineItemsSpec | null;
  /** Parse only what the line items need: matching spreadsheets, until one has rows. */
  onlyLineItems: boolean;
  /** When the job's time runs out: later by every wait for the thread. */
  deadlineNow: () => number;
}

/** The request was deleted while it was being parsed: nothing to store or complete. */
class GoneError extends Error {}

async function requestStillExists(requestId: string): Promise<boolean> {
  const { data, error } = await createAdminClient()
    .from("requests")
    .select("id")
    .eq("id", requestId)
    .maybeSingle<{ id: string }>();
  if (error) throw error;
  return data !== null;
}

async function pagesAvailable(account: Account): Promise<number> {
  const { data, error } = await createAdminClient().rpc("parsed_pages_available", {
    p_user_id: account.userId,
    p_team_id: account.teamId,
  });
  if (error) throw error;
  return Number(data ?? 0);
}

/** Charges a file's pages once (charge_parsed_file); the pages newly charged, or null when refused. */
async function chargeFile(
  request: RequestRecord,
  index: number,
  account: Account,
  pages: number
): Promise<number | null> {
  const { data, error } = await createAdminClient().rpc("charge_parsed_file", {
    p_request_id: request.id,
    p_index: index,
    p_user_id: account.userId,
    p_team_id: account.teamId,
    p_pages: pages,
  });
  if (error) throw error;
  const result = data as { granted?: boolean; charged?: number } | null;
  return result?.granted ? Number(result.charged ?? 0) : null;
}

/** What an email's attachments gave. */
interface ParsedFiles {
  attachments: ParsedAttachment[];
  lineItems: FileRead["lineItems"];
  pages: number;
}

/** How fast the thread reads a parse at least, one of many small cells. */
const FILE_BYTES_PER_MS = 15_000;

/** Parses (or reads the stored parse of) the email's attachments. */
async function parseAttachments(
  request: RequestRecord,
  account: Account,
  options: ParseOptions
): Promise<ParsedFiles> {
  const email = request.email!;
  const files: ParsedFiles = { attachments: [], lineItems: null, pages: 0 };
  const spec = options.lineItems;
  const matches = attachmentMatcher(spec?.attachment);
  let foundRows = false;
  for (const [index, attachment] of email.attachments.entries()) {
    if (files.attachments.length >= MAX_FILES || (options.onlyLineItems && foundRows)) break;
    await rest();
    const format = parserFormatFor(attachment.filename, attachment.contentType);
    if (!format) continue;
    const forLineItems =
      spec !== null && !foundRows && SPREADSHEETS.has(format) && matches(attachment.filename ?? "");
    if (options.onlyLineItems && !forLineItems) continue;
    const base = { index, filename: attachment.filename, format, pages: 0 };
    const keepError = (error: string) => files.attachments.push({ ...base, error });
    // A parse as JSON, read on the thread: it can be 40 MB.
    const read = (json: Uint8Array, storeWith: number | null) =>
      runOnThread(
        {
          kind: "file",
          json,
          index,
          filename: attachment.filename,
          maxRows: INLINE_ROWS,
          maxText: INLINE_TEXT,
          lineItems: forLineItems ? spec : null,
          storeWith,
        },
        json.byteLength / FILE_BYTES_PER_MS
      );
    const keep = (file: FileRead, charged: number) => {
      files.pages += charged;
      files.attachments.push({ ...file.attachment, pages: charged });
      if (!file.lineItems || file.output.error) return;
      // The first with rows past its header, else the first of them all.
      if (file.hasRows) files.lineItems = file.lineItems;
      else files.lineItems ??= file.lineItems;
      foundRows = file.hasRows;
    };
    if (!email.stored || !isObjectStorageConfigured()) {
      keepError("not_kept");
      continue;
    }
    if (attachment.size > MAX_PARSE_BYTES) {
      keepError("too_large");
      continue;
    }

    // Stored reads may run a little past the job's budget, since a parse
    // already paid for is cheap to deliver, but not without bound: a run of
    // slow reads must not keep a slot for good (the status heartbeat counts
    // on JOB_BUDGET_MS + STORED_READ_GRACE_MS and a few slow calls).
    if (Date.now() > options.deadlineNow() + STORED_READ_GRACE_MS) {
      keepError("time");
      continue;
    }
    // Parsed before (a retry, a replay or the preview): read it again,
    // unless it was cut off at a balance that has room for more now.
    const storedBytes = await getObjectBytes(parsedKey(request.id, index));
    const storedFile = storedBytes ? await read(storedBytes, null) : null;
    const stored = storedFile?.output ?? null;
    let available: number | null = null;
    const cutAtBalance =
      stored !== null &&
      !stored.error &&
      stored.truncated &&
      stored.maxPages !== undefined &&
      stored.maxPages < MAX_PAGES_PER_FILE;
    if (cutAtBalance && options.mayCharge) available = await pagesAvailable(account);
    if (storedFile && stored && !(cutAtBalance && available !== null && available > 0)) {
      if (!options.mayCharge) {
        keep(storedFile, 0);
        continue;
      }
      // Charges only what this file did not pay for yet (nothing on a retry).
      const charged = await chargeFile(request, index, account, stored.error ? 0 : stored.pages);
      if (charged === null) {
        keepError("limit");
        continue;
      }
      keep(storedFile, charged);
      continue;
    }
    if (!options.mayCharge) {
      keepError("not_parsed");
      continue;
    }
    if (Date.now() > options.deadlineNow()) {
      keepError("time");
      continue;
    }
    // Pages this file already paid for count toward what it may use again.
    available ??= await pagesAvailable(account);
    const paid = stored?.pages ?? 0;
    if (available + paid <= 0) {
      keepError("limit");
      continue;
    }
    const bytes = await getObjectBytes(attachmentKey(request.id, index));
    if (!bytes) {
      keepError("not_kept");
      continue;
    }
    const maxPages = Math.min(MAX_PAGES_PER_FILE, available + paid);
    const parsed = await runParser(bytes, format, maxPages, options.deadlineNow() - Date.now());
    const file = await read(parsed, maxPages).catch((error) => {
      // Only what the output says about the file; without a thread the job is retried.
      if (!(error instanceof JobError)) throw error;
      return read(unreadable(format), maxPages);
    });
    const { output } = file;
    // Stored before charging, definite failures too: a retry or a replay
    // reads it instead of parsing again, and charge_parsed_file charges it
    // once. A transient failure is not kept, so a replay parses again.
    if (!(await requestStillExists(request.id))) throw new GoneError();
    if (file.stored) {
      await putObject(parsedKey(request.id, index), file.stored, "application/json");
    }
    if (output.error || output.pages === 0) {
      keep({ ...file, lineItems: null }, 0);
      continue;
    }
    const charged = await chargeFile(request, index, account, output.pages);
    if (charged === null) {
      // Another email used the last pages meanwhile.
      keepError("limit");
      continue;
    }
    keep(file, charged);
  }
  return files;
}

/**
 * The parsed email for a request and its endpoint's layouts. With
 * `mayCharge` it parses and charges pages; without (the preview) it only
 * reads parses stored earlier. Past `budgetMs` of its own time the rest is
 * left out, and `outOfTime` says so.
 */
export async function parseEmail(
  request: RequestRecord,
  layouts: Layout[],
  emailFields: Json,
  account: Account,
  mayCharge = true,
  budgetMs = JOB_BUDGET_MS
): Promise<{ result: ParsedEmail; pages: number; outOfTime: boolean }> {
  const started = Date.now() - timeWaited();
  // Later by every wait for the thread: that is others' time, not this email's.
  const deadlineNow = () => started + timeWaited() + budgetMs;
  const outOfTime = () => Date.now() > deadlineNow();
  const fieldValues = await emailFieldValues(request, storedEmailFields(emailFields), {
    cache: false,
  });
  const layout = await chooseLayout(layouts, account.layoutsCap, request, fieldValues, outOfTime);
  if (!layout) {
    return {
      result: {
        status: "no_layout",
        layout: null,
        fields: {},
        lineItems: [],
        lineItemColumns: [],
        attachments: [],
        pages: 0,
      },
      pages: 0,
      outOfTime: outOfTime(),
    };
  }
  const spec = layout.lineItems ?? null;
  const fromAttachment = spec?.from === "attachment";
  const files: ParsedFiles =
    layout.parseAttachments === true || fromAttachment
      ? await parseAttachments(request, account, {
          mayCharge,
          deadlineNow,
          lineItems: fromAttachment ? spec : null,
          onlyLineItems: layout.parseAttachments !== true,
        })
      : { attachments: [], lineItems: null, pages: 0 };
  let lineItems: LineItems = { rows: [], columns: [] };
  if (spec && !outOfTime()) {
    if (fromAttachment) lineItems = files.lineItems ?? lineItems;
    else {
      lineItems = await lineItemsFromText(
        request,
        spec,
        Math.min(LINE_ITEMS_BUDGET_MS, deadlineNow() - Date.now())
      );
    }
  }
  const fields = outOfTime() ? {} : await layoutFieldValues(request, layout);
  const late = outOfTime();
  return {
    result: fitParsed(
      {
        status: "matched",
        layout: { id: layout.id, name: layout.name },
        fields,
        lineItems: lineItems.rows,
        lineItemColumns: lineItems.columns,
        attachments: files.attachments,
        pages: files.pages,
        ...(late || lineItems.truncated ? { truncated: true } : {}),
      },
      fromAttachment && files.lineItems?.cut === true
    ),
    pages: files.pages,
    outOfTime: late,
  };
}

type Job = { request_id: string; endpoint_id: string; attempts: number; claim: string };

async function complete(
  job: Job,
  status: "done" | "failed",
  result: ParsedEmail | null,
  pages: number,
  error: string | null = null
): Promise<void> {
  const { error: rpcError } = await createAdminClient().rpc("complete_request_parse", {
    p_request_id: job.request_id,
    p_claim: job.claim,
    p_status: status,
    p_result: result as unknown as Json,
    p_pages: pages,
    p_error: error,
  });
  if (rpcError) throw rpcError;
}

/** Parses one leased job and completes it with its claim. */
export async function parseJob(job: Job): Promise<void> {
  const admin = createAdminClient();
  try {
    const [request] = await getRequestsByIds([job.request_id]);
    const { data: endpoint, error } = await admin
      .from("endpoints")
      .select("layouts, email_fields, user_id")
      .eq("id", job.endpoint_id)
      .maybeSingle<{ layouts: Json; email_fields: Json; user_id: string | null }>();
    if (error) throw error;
    if (!request || request.kind !== "email" || !request.email || !endpoint) {
      await complete(job, "failed", null, 0, "The email or its endpoint is gone.");
      return;
    }
    const account = await accountOf(request.id, endpoint.user_id);
    const { result, pages } = await forAccount(
      endpoint.user_id,
      () => parseEmail(request, storedLayouts(endpoint.layouts), endpoint.email_fields, account),
      { mayWaitMs: JOB_WAIT_MS }
    );
    await complete(job, "done", result, pages);
  } catch (error) {
    if (error instanceof GoneError) return;
    reportError("[parsing] parse failed", error, { attempts: job.attempts });
    if (job.attempts >= MAX_ATTEMPTS) {
      // Never hold the deliveries back for good.
      await complete(job, "failed", null, 0, "The email could not be parsed.").catch(
        (completeError) => reportError("[parsing] could not complete a failed parse", completeError)
      );
      return;
    }
    // Free the account's slot soon, not when the long lease runs out: its
    // other emails wait while this one holds it.
    const { error: releaseError } = await admin
      .from("request_parses")
      .update({
        locked_until: new Date(Date.now() + RETRY_BACKOFF_MS * job.attempts).toISOString(),
      })
      .eq("request_id", job.request_id)
      .eq("claim", job.claim);
    if (releaseError) reportError("[parsing] could not release a failed parse", releaseError);
  }
}

async function claim(limit: number): Promise<Job[]> {
  const { data, error, status } = await createAdminClient().rpc("claim_request_parses", {
    p_limit: limit,
    p_lease_seconds: LEASE_SECONDS,
  });
  if (error) throw withStatus(error, status);
  return (data ?? []) as Job[];
}

/** Claims and parses up to `limit` jobs; resolves once all are done. */
export async function runParseBatch(limit = CONCURRENCY): Promise<number> {
  const jobs = await claim(limit);
  await Promise.all(jobs.map((job) => parseJob(job)));
  return jobs.length;
}

const globalForParsing = globalThis as unknown as { __parseWorker?: NodeJS.Timeout };

/**
 * CONCURRENCY slots, each taking the next job as soon as its last one is
 * done, so one slow email never holds back the other slot.
 */
export function startParseWorker(): void {
  if (globalForParsing.__parseWorker) return;
  let busy = 0;
  let claiming = false;
  let lastClaimDoneAt = Date.now();
  let lastJobDoneAt = Date.now();
  const claimFailures = createFailureStreak();
  const fill = async () => {
    if (claiming || busy >= CONCURRENCY) return;
    claiming = true;
    try {
      const jobs = await claim(CONCURRENCY - busy);
      claimFailures.succeeded();
      lastClaimDoneAt = Date.now();
      for (const job of jobs) {
        busy++;
        void parseJob(job).finally(() => {
          busy--;
          lastJobDoneAt = Date.now();
          void fill();
        });
      }
    } catch (error) {
      reportLoopFailure("[parsing] claim failed", error, claimFailures);
    } finally {
      claiming = false;
    }
  };
  // The status page's Email parsing monitor: alive while claims complete,
  // or, with every slot busy (then no claim is tried), while jobs still
  // finish within their budget; slots that all hang go quiet.
  startHeartbeat({
    url: serverEnv().STATUS_HEARTBEAT_PARSING_URL,
    label: "parsing",
    alive: () => {
      const now = Date.now();
      if (busy >= CONCURRENCY) {
        // A job's worst case: its budget, its waits, the stored-read grace,
        // and a few slow storage and database calls past them.
        return (
          now - Math.max(lastJobDoneAt, lastClaimDoneAt) <
          JOB_BUDGET_MS + JOB_WAIT_MS + STORED_READ_GRACE_MS + 3 * 30_000
        );
      }
      return now - lastClaimDoneAt < 2 * 60_000;
    },
  });
  globalForParsing.__parseWorker = setInterval(() => void fill(), POLL_MS);
  globalForParsing.__parseWorker.unref();
  void fill();
}
