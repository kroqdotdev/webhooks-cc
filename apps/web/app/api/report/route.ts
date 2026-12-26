import { z } from "zod";
import { reportError } from "@/lib/observability";
import { checkRateLimitByKey, getClientIp, rateLimitIpBucket } from "@/lib/rate-limit";
import { addressHosts, parseReportedAddress, resolveReportTarget } from "@/lib/abuse/targets";
import { isReportKind, REPORT_KINDS } from "@/lib/tunnels/report-kinds";
import { confirmReceived, createReport, tellStaffOfReport } from "@/lib/tunnels/reports";
import { passedTurnstile, turnstileMissingInProduction } from "@/lib/turnstile";
import { networkBlockFor } from "@/lib/network-blocks";

/*
 * Reports of a shared preview (while sharing is configured) or of a capture
 * endpoint: its URL, an address at the capture domain, or one at a verified
 * inbound domain (lib/abuse/targets.ts). What the EU Digital Services Act
 * (article 16) asks of a notice: why the content is illegal, its exact
 * address, the reporter's name and email, and a statement made in good
 * faith. Reports of child sexual abuse may be anonymous, and need no
 * description.
 */
const input = z
  .object({
    url: z.string().trim().min(1, "Paste the address you are reporting.").max(2000),
    kind: z.string().refine(isReportKind, "Choose what's wrong with it."),
    details: z.string().trim().max(2000, "Keep it under 2,000 characters."),
    name: z.string().trim().max(200, "Keep your name under 200 characters."),
    email: z.union([
      z.literal(""),
      z.string().trim().email("That email address doesn't look right.").max(320),
    ]),
    agree: z.literal(true, {
      error: "Confirm that the report is accurate to your knowledge.",
    }),
    turnstile: z.string().max(2048).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === "csam") return;
    if (!v.details)
      ctx.addIssue({ code: "custom", message: "Say what you saw and why it's wrong." });
    else if (!v.name) ctx.addIssue({ code: "custom", message: "Add your name." });
    else if (!v.email) ctx.addIssue({ code: "custom", message: "Add your email." });
  });

/** Why an address cannot be reported, in the form's words. */
function targetProblem(problem: "not_ours" | "unknown_endpoint"): string {
  if (problem === "unknown_endpoint")
    return "No endpoint has that address now. It may have been deleted already.";
  const hosts = addressHosts();
  const captureHost = new URL(hosts.captureOrigin).host;
  const kinds = [
    `an endpoint's URL (${captureHost}/w/...)`,
    `an address at ${hosts.captureDomain}`,
    ...(hosts.previewHost ? [`a shared preview (...${hosts.previewHost})`] : []),
  ];
  // A customer's own domain taken off its share no longer resolves to one.
  const seen = hosts.previewHost
    ? " If you saw a webhooks.cc preview there, write to support@webhooks.cc."
    : "";
  return `That isn't an address webhooks.cc serves now: report ${kinds.slice(0, -1).join(", ")} or ${kinds.at(-1)}.${seen}`;
}

/** Reported once per process, not once per refused report. */
const globalForReports = globalThis as { turnstileReported?: boolean };

const fail = (error: string, status = 400) => Response.json({ error }, { status });

/**
 * A report from /report: checked, kept, mailed to staff (without its
 * contents) and confirmed to the reporter. The cheap checks come first, so a
 * typo neither spends the Turnstile token nor counts against the hourly
 * limit.
 */
export async function POST(request: Request) {
  if (turnstileMissingInProduction()) {
    // Fail closed: without the browser check the form is open to scripts.
    if (!globalForReports.turnstileReported) {
      globalForReports.turnstileReported = true;
      reportError("Report form is closed: TURNSTILE_SITE_KEY or TURNSTILE_SECRET_KEY is missing");
    }
    return fail(
      "Reports can't be taken here right now. Write to support@webhooks.cc with the address you are reporting.",
      503
    );
  }
  // A blocked network is pointed at the support address, which stays open
  // to everyone, so a real notice always has a way in.
  if (await networkBlockFor(request, "reports")) {
    return Response.json(
      {
        error:
          "Reports from your network can't be sent through this form. Write to support@webhooks.cc with the address you are reporting.",
        code: "network_blocked",
      },
      { status: 403 }
    );
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return fail("Send the form again.");
  }
  const raw = (body ?? {}) as Record<string, unknown>;
  const parsed = input.safeParse({
    url: typeof raw.url === "string" ? raw.url : "",
    kind: typeof raw.kind === "string" ? raw.kind : "",
    details: typeof raw.details === "string" ? raw.details : "",
    name: typeof raw.name === "string" ? raw.name : "",
    email: typeof raw.email === "string" ? raw.email.trim() : "",
    agree: raw.agree === true,
    turnstile: typeof raw.turnstile === "string" ? raw.turnstile : undefined,
  });
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the form.");
  // Read without a lookup here; which endpoint it is, after the browser
  // check, so the form cannot be used to probe for endpoints.
  const hosts = addressHosts();
  const parsedAddress = parseReportedAddress(parsed.data.url, hosts);
  if (!parsedAddress) return fail(targetProblem("not_ours"));
  const kindInfo = REPORT_KINDS[parsed.data.kind as keyof typeof REPORT_KINDS];
  const preview = parsedAddress.kind === "preview" || parsedAddress.kind === "other_site";
  if (preview && "endpointOnly" in kindInfo) return fail("Choose what's wrong with it.");
  const address = getClientIp(request);
  if (!(await passedTurnstile(parsed.data.turnstile ?? null, address)))
    return fail("The browser check didn't pass. Send the report again.", 403);
  // Counted once the browser check passed, so bots sharing a network cannot
  // use up a real reporter's allowance.
  if (await checkRateLimitByKey(`tunnels:report:${rateLimitIpBucket(address)}`, 5, 3_600_000))
    return fail(
      "You've sent several reports in the last hour. Write to support@webhooks.cc instead.",
      429
    );
  try {
    const target = await resolveReportTarget(parsed.data.url, hosts);
    if ("problem" in target) return fail(targetProblem(target.problem));
    const kind = parsed.data.kind as Parameters<typeof createReport>[0]["kind"];
    const report = await createReport({
      url: parsed.data.url,
      target,
      kind,
      details: parsed.data.details,
      reporterName: parsed.data.name || null,
      reporterEmail: parsed.data.email || null,
      goodFaith: true,
      source: "form",
    });
    const [, receipt] = await Promise.all([
      tellStaffOfReport(report.id, "form", kind, report.target),
      confirmReceived(report),
    ]);
    return Response.json(
      { ok: true, receiptTo: receipt ? report.reporter_email : null },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    reportError("[report] saving a report failed", error);
    return fail("The report could not be saved. Try again, or write to support@webhooks.cc.", 500);
  }
}
