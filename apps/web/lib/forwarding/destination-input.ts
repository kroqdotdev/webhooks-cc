import {
  EMAIL_TEMPLATE_ROOTS,
  REQUEST_TEMPLATE_ROOTS,
  unknownJsonPlaceholders,
  unknownPlaceholders,
  type Condition,
} from "@webhooks-cc/sdk";
import { conditionProblems } from "@/lib/rules";
import type { Json } from "@/lib/supabase/database";
import {
  ATTACHMENT_MODES,
  DESTINATION_FORMAT_SETTINGS,
  type DestinationAttachments,
  type DestinationChanges,
  type DestinationFormatSetting,
  type DestinationHeaderInput,
} from "@/lib/supabase/destinations";
import { allowPrivateTargets } from "./config";
import { checkOwnerHeaders } from "./owner-headers";
import { checkForwardUrl } from "./target";
import { checkSentField } from "./timing";
import { parseSheetsConfig } from "@/lib/integrations/sheets";
import {
  dropUrl,
  parseDropSecret,
  parseFileDropConfig,
  secretFits,
  storedFileDropConfig,
  type DropSecret,
} from "@/lib/drops/config";
import { dropsOffered } from "@/lib/drops/connect";
import { createAdminClient } from "@/lib/supabase/admin";
import { spreadsheetUrl } from "@/lib/integrations/google-return";
import { googleRefreshToken } from "@/lib/supabase/google-connections";

/**
 * Checks a destination as the API receives it (camelCase, every field
 * optional for a change; `url` required to create) and turns it into the
 * changes the data layer stores. Messages are for the person who sent it.
 */

const RETRY_CHOICES = [0, 3600, 86400];
const MAX_TEMPLATE_CHARS = 64 * 1024;
const MAX_MESSAGE_CHARS = 4000;
const MAX_NAME_CHARS = 100;
const MAX_SECONDS = 3600;
const MAX_MAILGUN_KEY_CHARS = 200;

export type DestinationInputResult =
  { ok: true; changes: DestinationChanges } | { ok: false; error: string };

function boolean(body: Record<string, unknown>, key: string): boolean | undefined | string {
  const value = body[key];
  if (value === undefined) return undefined;
  return typeof value === "boolean" ? value : `${key} must be true or false.`;
}

function seconds(body: Record<string, unknown>, key: string): number | undefined | string {
  const value = body[key];
  if (value === undefined) return undefined;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_SECONDS
    ? value
    : `${key} must be a whole number of seconds from 0 to ${MAX_SECONDS}.`;
}

/** The headers as submitted; a null value keeps what is stored under that name. */
export function checkHeadersInput(input: unknown): DestinationHeaderInput[] | string {
  if (!Array.isArray(input)) return "headers must be a list.";
  const named = input.map((item) => ({
    name: typeof item?.name === "string" ? item.name.trim() : "",
    // A placeholder stands in for values that stay as they are.
    value: item?.value === null || item?.value === undefined ? "kept" : item.value,
  }));
  const check = checkOwnerHeaders(named);
  if (!check.ok) return check.error;
  return input.map((item, index) => ({
    name: named[index].name,
    value: item?.value === null || item?.value === undefined ? null : String(item.value),
  }));
}

/** Template roots for the kinds a destination takes: a field of either kind is fine. */
function rootsFor(http: boolean, email: boolean): string[] {
  return [
    ...new Set([...(http ? REQUEST_TEMPLATE_ROOTS : []), ...(email ? EMAIL_TEMPLATE_ROOTS : [])]),
  ];
}

export function parseDestinationInput(
  body: Record<string, unknown>,
  options: {
    creating: boolean;
    /** The stored kinds, for checking templates when a change leaves them out. */
    current?: {
      http: boolean;
      email: boolean;
      format?: DestinationFormatSetting;
      config?: Json | null;
    };
    /** Let private targets through (development); read from the environment when left out. */
    allowPrivate?: boolean;
  }
): DestinationInputResult {
  const fail = (error: string): DestinationInputResult => ({ ok: false, error });
  const changes: DestinationChanges = {};

  // A file drop has no URL of its own: its address comes from its config.
  const drop =
    body.format === "file_drop" ||
    (body.format === undefined && options.current?.format === "file_drop");
  if (drop && options.creating && body.config === undefined) {
    return fail("A file drop needs its config: where the files go and what they hold.");
  }

  if (!drop && (body.url !== undefined || options.creating)) {
    if (typeof body.url !== "string" || !body.url.trim() || body.url.length > 2048) {
      return fail("Enter the URL to send to.");
    }
    const url = body.url.trim();
    const check = checkForwardUrl(url, {
      allowPrivate: options.allowPrivate ?? allowPrivateTargets(),
    });
    if (!check.ok) return fail(check.reason);
    changes.url = url;
  }

  if (body.name !== undefined) {
    if (body.name === null || body.name === "") changes.name = null;
    else if (typeof body.name !== "string" || body.name.trim().length > MAX_NAME_CHARS) {
      return fail(`name is text of at most ${MAX_NAME_CHARS} characters.`);
    } else changes.name = body.name.trim() || null;
  }

  for (const key of ["enabled", "http", "email", "appendPath", "keepOrder"] as const) {
    const value = boolean(body, key);
    if (typeof value === "string") return fail(value);
    if (value !== undefined) changes[key] = value;
  }
  const http = changes.http ?? options.current?.http ?? true;
  const email = changes.email ?? options.current?.email ?? true;
  if (!http && !email) return fail("Pick at least one: HTTP requests or emails.");

  if (body.position !== undefined) {
    if (
      typeof body.position !== "number" ||
      !Number.isInteger(body.position) ||
      body.position < 0
    ) {
      return fail("position must be a whole number from 0.");
    }
    changes.position = body.position;
  }

  if (body.format !== undefined) {
    if (!(DESTINATION_FORMAT_SETTINGS as readonly unknown[]).includes(body.format)) {
      return fail(`format must be one of ${DESTINATION_FORMAT_SETTINGS.join(", ")}.`);
    }
    changes.format = body.format as DestinationFormatSetting;
  }

  // Only Sheets destinations and file drops carry a config, and their URL
  // comes from it (the spreadsheet's, or the drop's server and folder).
  // - Moving into either, from any other format or from one to the other,
  //   needs the new config in the same change (never a stale one left on
  //   the row); the URL is then set from that config below, so the other
  //   format's URL never stays.
  // - Moving out of both to a format without a config needs a URL of its
  //   own in the same change, and the config is cleared.
  // - Leaving a file drop, for whatever format, clears its secret.
  const currentFormat = options.current?.format;
  const nextFormat = changes.format ?? (options.creating ? "auto" : currentFormat);
  const configured = (format: DestinationFormatSetting | undefined) =>
    format === "sheets" || format === "file_drop";
  const leaving =
    !options.creating &&
    configured(currentFormat) &&
    nextFormat !== undefined &&
    !configured(nextFormat);
  // A drop's secret goes with the drop, whatever the destination becomes.
  const leavingDrop =
    !options.creating &&
    currentFormat === "file_drop" &&
    nextFormat !== undefined &&
    nextFormat !== "file_drop";
  if (leavingDrop) changes.dropSecret = null;
  if (
    !options.creating &&
    configured(nextFormat) &&
    nextFormat !== currentFormat &&
    (body.config === undefined || body.config === null)
  ) {
    return fail(
      nextFormat === "sheets"
        ? 'Send the config with format "sheets": the spreadsheet, its tab and its columns.'
        : 'Send the config with format "file_drop": where the files go and what they hold.'
    );
  }
  if (leaving) {
    if (body.url === undefined) {
      return fail(
        currentFormat === "sheets"
          ? "Enter the URL to send to: a Google Sheets destination moved to another format no longer writes to its spreadsheet."
          : "Enter the URL to send to: a file drop moved to another format no longer writes files."
      );
    }
    changes.config = null;
  }
  if (body.config !== undefined && body.config !== null && !configured(nextFormat)) {
    return fail(
      'config is for Google Sheets destinations and file drops: send format "sheets" or "file_drop" with it.'
    );
  }
  if (
    !options.creating &&
    currentFormat === "sheets" &&
    nextFormat === "sheets" &&
    body.url !== undefined &&
    (body.config === undefined || body.config === null)
  ) {
    return fail(
      "A Google Sheets destination's URL is its spreadsheet's: send its config to change the spreadsheet."
    );
  }

  if (body.filter !== undefined) {
    if (body.filter === null) changes.filter = null;
    else {
      if (typeof body.filter !== "object" || Array.isArray(body.filter)) {
        return fail("filter is { logic, conditions } or null.");
      }
      const filter = body.filter as { logic?: unknown; conditions?: unknown };
      if (filter.logic !== undefined && filter.logic !== "and" && filter.logic !== "or") {
        return fail('filter.logic must be "and" or "or".');
      }
      const problems = conditionProblems(filter.conditions, "filter", "filter.conditions");
      if (problems.length > 0) return fail(problems[0]);
      const conditions = filter.conditions as Condition[];
      changes.filter =
        conditions.length === 0
          ? null
          : { logic: filter.logic === "or" ? "or" : "and", conditions };
    }
  }

  const roots = rootsFor(http, email);
  if (body.bodyTemplate !== undefined) {
    if (body.bodyTemplate === null) changes.bodyTemplate = null;
    else {
      const text = JSON.stringify(body.bodyTemplate);
      if (text === undefined || text.length > MAX_TEMPLATE_CHARS) {
        return fail(`bodyTemplate is a JSON value of at most ${MAX_TEMPLATE_CHARS} characters.`);
      }
      const unknown = unknownJsonPlaceholders(body.bodyTemplate, roots);
      if (unknown.length > 0) {
        return fail(
          `${unknown.join(", ")} ${unknown.length === 1 ? "is not a field" : "are not fields"} of what this destination receives.`
        );
      }
      changes.bodyTemplate = body.bodyTemplate as Json;
    }
  }
  if (body.messageTemplate !== undefined) {
    if (body.messageTemplate === null || body.messageTemplate === "")
      changes.messageTemplate = null;
    else {
      if (
        typeof body.messageTemplate !== "string" ||
        body.messageTemplate.length > MAX_MESSAGE_CHARS
      ) {
        return fail(`messageTemplate is text of at most ${MAX_MESSAGE_CHARS} characters.`);
      }
      const unknown = unknownPlaceholders(body.messageTemplate, roots);
      if (unknown.length > 0) {
        return fail(
          `${unknown.join(", ")} ${unknown.length === 1 ? "is not a field" : "are not fields"} of what this destination receives.`
        );
      }
      changes.messageTemplate = body.messageTemplate;
    }
  }

  if (body.mailgunSigningKey !== undefined) {
    if (body.mailgunSigningKey === null || body.mailgunSigningKey === "") {
      changes.mailgunSigningKey = null;
    } else if (
      typeof body.mailgunSigningKey !== "string" ||
      body.mailgunSigningKey.trim().length > MAX_MAILGUN_KEY_CHARS
    ) {
      return fail(`mailgunSigningKey is text of at most ${MAX_MAILGUN_KEY_CHARS} characters.`);
    } else {
      changes.mailgunSigningKey = body.mailgunSigningKey.trim();
    }
  }

  if (body.headers !== undefined) {
    const headers = checkHeadersInput(body.headers);
    if (typeof headers === "string") return fail(headers);
    changes.headers = headers;
  }

  if (body.retrySeconds !== undefined) {
    if (!RETRY_CHOICES.includes(body.retrySeconds as number)) {
      return fail("retrySeconds must be 0, 3600 or 86400.");
    }
    changes.retrySeconds = body.retrySeconds as number;
  }

  if (body.sentField !== undefined) {
    if (body.sentField === null || body.sentField === "") changes.sentField = null;
    else if (typeof body.sentField !== "string") return fail("sentField must be text.");
    else {
      const problem = checkSentField(body.sentField.trim());
      if (problem) return fail(problem);
      changes.sentField = body.sentField.trim();
    }
  }

  for (const key of ["throttleSeconds", "delaySeconds"] as const) {
    const value = seconds(body, key);
    if (typeof value === "string") return fail(value);
    if (value !== undefined) changes[key] = value;
  }

  if (body.config !== undefined && drop) {
    if (body.config === null) return fail("A file drop needs its config.");
    const config = parseFileDropConfig(body.config, {
      http: changes.http ?? options.current?.http ?? true,
      email: changes.email ?? options.current?.email ?? true,
    });
    if (typeof config === "string") return fail(config);
    changes.config = config as unknown as Json;
    changes.url = dropUrl(config);
  } else if (body.config !== undefined && !leaving) {
    if (body.config === null) {
      if (nextFormat === "sheets") return fail("A Google Sheets destination needs its config.");
      changes.config = null;
    } else {
      const config = parseSheetsConfig(body.config, {
        http: changes.http ?? options.current?.http ?? true,
        email: changes.email ?? options.current?.email ?? true,
      });
      if (typeof config === "string") return fail(config);
      changes.config = config as unknown as Json;
      // The row's URL is the spreadsheet's, whatever was sent.
      changes.url = spreadsheetUrl(config.spreadsheetId);
    }
  }

  // Leaving a file drop already clears its secret; null says the same.
  if (body.dropSecret !== undefined && !(leavingDrop && body.dropSecret === null)) {
    if (!drop) return fail("dropSecret is for file drops only.");
    if (body.dropSecret === null) changes.dropSecret = null;
    else {
      const protocol =
        (changes.config as { protocol?: unknown } | undefined)?.protocol ??
        storedFileDropConfig(options.current?.config ?? null)?.protocol;
      if (protocol !== "sftp" && protocol !== "ftp" && protocol !== "ftps" && protocol !== "s3") {
        return fail("Set the drop's config before its secret.");
      }
      const secret = parseDropSecret(body.dropSecret, protocol);
      if (typeof secret === "string") return fail(secret);
      changes.dropSecret = secret;
    }
  }

  if (body.attachments !== undefined) {
    if (!(ATTACHMENT_MODES as readonly unknown[]).includes(body.attachments)) {
      return fail('attachments must be "links", "inline" or "none".');
    }
    changes.attachments = body.attachments as DestinationAttachments;
  }

  return { ok: true, changes };
}

/** A template destination needs its template; checked against the result of a change. */
export function templateProblem(next: {
  format: DestinationFormatSetting;
  bodyTemplate: Json | null;
}): string | null {
  return next.format === "template" &&
    (next.bodyTemplate === null || next.bodyTemplate === undefined)
    ? "A JSON template destination needs its bodyTemplate."
    : null;
}

/**
 * A Sheets destination needs a spreadsheet, through a Google account of the
 * endpoint's owner; checked against the result of a change.
 */
export async function sheetsProblem(
  ownerId: string,
  next: { format: DestinationFormatSetting; config: Json | null }
): Promise<string | null> {
  if (next.format !== "sheets") return null;
  const config = next.config as { connectionId?: unknown } | null;
  if (!config || typeof config.connectionId !== "string") {
    return "Choose a spreadsheet for the Google Sheets destination.";
  }
  return (await googleRefreshToken(ownerId, config.connectionId)) === null
    ? "That Google account is not connected to your account."
    : null;
}

/**
 * A file drop needs a config, the secret its protocol uses, a server that
 * can make drops, and a plan with file drops (Business); checked against the
 * result of a change. A missing plan carries `code: "plan_required"` and
 * 403, the shape every plan gate answers (custom domains, add-ons); the rest
 * are the request's own problems (400).
 */
export interface FileDropProblem {
  error: string;
  status: 400 | 403;
  code?: "plan_required";
}

export async function fileDropProblem(
  endpointId: string,
  next: {
    format: DestinationFormatSetting;
    config: Json | null;
    secret: DropSecret | null;
  }
): Promise<FileDropProblem | null> {
  if (next.format !== "file_drop") return null;
  const invalid = (error: string): FileDropProblem => ({ error, status: 400 });
  if (!dropsOffered()) return invalid("File drops are not set up on this server.");
  const config = storedFileDropConfig(next.config);
  if (!config) return invalid("Set where the files go and what they hold.");
  if (!secretFits(next.secret, config.protocol)) {
    return invalid(
      config.protocol === "s3"
        ? "Enter the storage's secret key."
        : config.protocol === "sftp"
          ? "Enter the password or a private key for the SFTP server."
          : "Enter the FTP password."
    );
  }
  const { data, error } = await createAdminClient().rpc("file_drops_allowed", {
    p_endpoint_id: endpointId,
  });
  if (error) throw error;
  return data === true
    ? null
    : { error: "File drops are part of Business.", code: "plan_required", status: 403 };
}
