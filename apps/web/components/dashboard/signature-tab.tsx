"use client";

import { useState, useCallback } from "react";
import { cn } from "@/lib/utils";
import { ShieldCheck, ShieldAlert, Shield, Copy, Check, Loader2 } from "lucide-react";
import { useCopyWithFeedback } from "@/hooks/use-copy-with-feedback";
import {
  getWebProviderCredentialLabel,
  getWebProviderInfo,
  getWebProviderLabel,
  WEB_PROVIDER_CATALOG,
} from "@/lib/provider-catalog";
import { WEBHOOK_BASE_URL } from "@/lib/constants";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { DisplayableRequest } from "./request-detail";
import { CodeBox } from "@/components/ui/code";
import { Button } from "@/components/ui/button";
import { FieldControl } from "@/components/ui/field";

/**
 * Providers whose signature is computed over the request URL (and, for HubSpot,
 * the HTTP method). For these, verifySignature() requires `options.url`, so the
 * manual-verify UI must expose a URL field (and a method field for HubSpot).
 */
const URL_BOUND_PROVIDERS = new Set(["twilio", "square", "hubspot"]);
const METHOD_BOUND_PROVIDERS = new Set(["hubspot"]);

/** The length a stored raw query is cut to (`capture_webhook()`). */
const QUERY_RAW_MAX = 8192;

/**
 * The URL a request was sent to, with its query as sent where that is known.
 * A bare URL's trailing slash and percent-encoding in the path are not stored,
 * so the receiver, which signs against the raw URL, can see another one. A raw
 * query that may have been cut gives way to the parsed one, which is whole.
 */
export function capturedUrl(slug: string, request: DisplayableRequest): string {
  const path = request.path === "/" ? "" : request.path;
  const raw = request.queryRaw;
  const query =
    raw !== undefined && raw.length < QUERY_RAW_MAX
      ? raw.replace(/^\?/, "")
      : new URLSearchParams(request.queryParams).toString();
  return `${WEBHOOK_BASE_URL}/w/${slug}${path}${query ? `?${query}` : ""}`;
}

/** Parsed structured signature error from JSON string. */
interface SignatureErrorData {
  code?: string;
  received?: string;
  timestamp?: number;
  header?: string;
  message?: string;
}

function parseSignatureError(error: string | null | undefined): SignatureErrorData | null {
  if (!error) return null;
  try {
    return JSON.parse(error) as SignatureErrorData;
  } catch {
    return { message: error };
  }
}

/** Provider-specific debugging tips. */
function getProviderTip(provider: string): string | null {
  const tips: Record<string, string> = {
    stripe:
      "Check your signing secret in the Stripe dashboard (Developers → Webhooks → Signing secret). Make sure you're using the endpoint-specific secret, not the global one.",
    github:
      "Check Settings → Webhooks → Secret in your GitHub repository. The secret must match exactly.",
    shopify: "Find the API secret key in your Shopify app settings under App credentials.",
    slack: "Find the Signing Secret in your Slack app's Basic Information page, not the bot token.",
    paddle:
      "Check the webhook secret in your Paddle dashboard under Developer Tools → Notifications.",
    discord:
      "Use the Application Public Key from the General Information page in the Discord Developer Portal.",
    clerk: "Find the signing secret in your Clerk dashboard under Webhooks.",
    docusign: "Use the HMAC secret key configured for this DocuSign Connect configuration.",
    adyen: "Use the hex HMAC key from the Adyen webhook security settings.",
    paypal: "Use the Webhook ID assigned to this listener URL in your PayPal app settings.",
  };
  return tips[provider] ?? null;
}

interface SignatureTabProps {
  request: DisplayableRequest;
  onOpenSettings?: () => void;
  endpointSlug?: string;
}

export function SignatureTab({ request, onOpenSettings, endpointSlug }: SignatureTabProps) {
  const signatureVerified = request.signatureVerified;
  const signatureError = request.signatureError;
  const signingProvider = request.signingProvider;

  // Server-side result available
  if (signatureVerified !== null && signatureVerified !== undefined) {
    return (
      <ServerSideResult
        verified={signatureVerified}
        error={signatureError ?? null}
        provider={signingProvider ?? null}
      />
    );
  }

  // Client-side verification mode
  // key resets component state when switching between requests
  const requestId =
    "id" in request
      ? (request as { id: string }).id
      : "_id" in request
        ? (request as { _id: string })._id
        : "";
  return (
    <ClientSideVerification
      key={requestId}
      request={request}
      onOpenSettings={onOpenSettings}
      endpointSlug={endpointSlug}
    />
  );
}

/** Display server-side verification result (read-only). */
function ServerSideResult({
  verified,
  error,
  provider,
}: {
  verified: boolean;
  error: string | null;
  provider: string | null;
}) {
  const errorData = parseSignatureError(error);
  const providerInfo = getWebProviderInfo(provider);
  const tip = provider ? getProviderTip(provider) : null;

  if (verified) {
    return (
      <div className="border border-border border-l-4 border-l-primary rounded-lg p-4 space-y-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-primary" />
            <span className="font-bold text-xs text-primary">Signature Valid</span>
          </div>
          {providerInfo && (
            <span className="text-xs font-mono text-muted-foreground">{providerInfo.label}</span>
          )}
        </div>
        <CodeBox className="p-3 text-sm">
          <table className="font-mono w-full">
            <tbody>
              <Row label="Provider" value={providerInfo?.label ?? provider ?? "Unknown"} />
              <Row label="Algorithm" value={providerInfo?.algorithm ?? "HMAC-SHA256"} />
              {providerInfo?.header && <Row label="Header" value={providerInfo.header} />}
            </tbody>
          </table>
        </CodeBox>
      </div>
    );
  }

  // Invalid or skipped
  const isSkipped = errorData?.code === "missing_header" || errorData?.code === "unsupported";

  if (isSkipped) {
    return (
      <div className="border border-border border-l-4 border-l-yellow-500 rounded-lg p-4 space-y-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-yellow-600" />
            <span className="font-bold text-xs text-yellow-600">Verification Skipped</span>
          </div>
          {providerInfo && (
            <span className="text-xs font-mono text-muted-foreground">{providerInfo.label}</span>
          )}
        </div>
        {errorData?.message && <p className="text-sm text-muted-foreground">{errorData.message}</p>}
      </div>
    );
  }

  return (
    <div className="border border-border border-l-4 border-l-destructive rounded-lg p-4 space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <ShieldAlert className="h-4 w-4 text-destructive-ink" />
          <span className="font-bold text-xs text-destructive-ink">
            {errorData?.code === "mismatch" ? "Signature Mismatch" : "Signature Invalid"}
          </span>
        </div>
        {providerInfo && (
          <span className="text-xs font-mono text-muted-foreground">{providerInfo.label}</span>
        )}
      </div>

      {errorData?.message && <p className="text-sm text-muted-foreground">{errorData.message}</p>}

      {(errorData?.received || errorData?.header || errorData?.timestamp != null) && (
        <CodeBox className="p-3 text-sm space-y-1">
          <table className="font-mono w-full">
            <tbody>
              {errorData?.header && <Row label="Header" value={errorData.header} />}
              {errorData?.received && <CopyableRow label="Received" value={errorData.received} />}
              {errorData?.timestamp != null && (
                <Row
                  label="Timestamp"
                  value={`${errorData.timestamp} (${new Date(errorData.timestamp * 1000).toISOString()})`}
                />
              )}
            </tbody>
          </table>
        </CodeBox>
      )}

      {tip && (
        <div className="bg-muted border border-foreground/20 rounded-lg p-3 text-xs text-muted-foreground">
          <span className="font-bold">Tip: </span>
          {tip}
        </div>
      )}
    </div>
  );
}

/** Client-side verification UI: paste a secret, verify in the browser. */
function ClientSideVerification({
  request,
  onOpenSettings,
  endpointSlug,
}: {
  request: DisplayableRequest;
  onOpenSettings?: () => void;
  endpointSlug?: string;
}) {
  const detectedProvider = request.detectedProvider ?? null;
  const [provider, setProvider] = useState<string>(detectedProvider ?? "");
  const [secret, setSecret] = useState("");
  // Until one is typed, the URL is the request's own.
  const [typedUrl, setTypedUrl] = useState<string | null>(null);
  const url = typedUrl ?? (endpointSlug ? capturedUrl(endpointSlug, request) : "");
  const [method, setMethod] = useState(request.method || "POST");
  const [verifying, setVerifying] = useState(false);
  const [result, setResult] = useState<{ verified: boolean; error: string | null } | null>(null);

  const providerInfo = getWebProviderInfo(provider);
  const needsUrl = URL_BOUND_PROVIDERS.has(provider);
  const needsMethod = METHOD_BOUND_PROVIDERS.has(provider);

  const handleVerify = useCallback(async () => {
    if (!provider || !secret) return;
    if (needsUrl && !url) return;
    setVerifying(true);
    setResult(null);

    // Load the SDK separately from running verification so a chunk-load
    // failure and a real verification error report distinct messages.
    let verifySignature: (typeof import("@webhooks-cc/sdk"))["verifySignature"];
    try {
      ({ verifySignature } = await import("@webhooks-cc/sdk"));
    } catch {
      setResult({
        verified: false,
        error: JSON.stringify({
          code: "load_error",
          message:
            "Failed to load verification library. Check your network connection and try again.",
        }),
      });
      setVerifying(false);
      return;
    }

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const options: any =
        provider === "discord" ? { provider: "discord", publicKey: secret } : { provider, secret };
      if (needsUrl) options.url = url;
      if (needsMethod) options.method = method;
      // Inspecting a capture: HubSpot's v1 and v2 are read as the receiver reads them.
      if (provider === "hubspot") options.hubspotLegacy = "any";
      const res = await verifySignature(
        { body: request.body ?? "", headers: request.headers },
        options
      );
      setResult({
        verified: res.valid,
        error: res.valid
          ? null
          : JSON.stringify({
              code: "mismatch",
              message: "Computed signature does not match the received signature",
              header: providerInfo?.header,
            }),
      });
    } catch (err) {
      setResult({
        verified: false,
        error: JSON.stringify({
          code: "verification_error",
          message: err instanceof Error ? err.message : "Verification failed",
        }),
      });
    } finally {
      setVerifying(false);
    }
  }, [
    provider,
    secret,
    needsUrl,
    needsMethod,
    url,
    method,
    request.body,
    request.headers,
    providerInfo,
  ]);

  // Show result if verification was performed
  if (result) {
    return (
      <div className="space-y-4">
        <ServerSideResult verified={result.verified} error={result.error} provider={provider} />
        <Button variant="surface" className="py-1.5! px-3! text-xs" onClick={() => setResult(null)}>
          Verify Again
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div>
        <p className="font-bold text-xs mb-1">Verify signature</p>
        <p className="text-xs text-muted-foreground">
          Paste the provider credential to verify this request&apos;s signature. Verification runs
          in your browser, and the credential is never sent to our servers.
        </p>
      </div>

      {detectedProvider && (
        <div className="text-xs text-muted-foreground">
          <span className="font-bold">Detected: </span>
          {getWebProviderLabel(detectedProvider) ?? detectedProvider}
        </div>
      )}

      <div className="space-y-3 max-w-xl">
        <div className="flex flex-col gap-1">
          <label htmlFor="sig-provider" className="font-bold text-xs">
            Provider
          </label>
          <Select
            value={provider}
            onValueChange={(value) => {
              setProvider(value);
              setResult(null);
            }}
          >
            <SelectTrigger id="sig-provider" field className="w-full text-sm h-auto">
              <SelectValue placeholder="Select provider..." />
            </SelectTrigger>
            <SelectContent className="max-h-80">
              {Object.entries(WEB_PROVIDER_CATALOG).map(([key, info]) => (
                <SelectItem key={key} value={key}>
                  {info.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {provider && getWebProviderInfo(provider)?.verificationMode !== "unsupported" && (
          <div className="space-y-1">
            <label htmlFor="sig-secret" className="font-bold text-xs">
              {getWebProviderCredentialLabel(provider)}
            </label>
            <FieldControl
              className="w-full text-sm font-mono"
              id="sig-secret"
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder={providerInfo?.secretPlaceholder ?? "your secret"}
              disabled={verifying}
            />
          </div>
        )}

        {needsUrl && (
          <div className="space-y-1">
            <label htmlFor="sig-url" className="font-bold text-xs">
              Request URL
            </label>
            <FieldControl
              className="w-full text-sm font-mono"
              id="sig-url"
              type="text"
              value={url}
              onChange={(e) => setTypedUrl(e.target.value)}
              placeholder="https://go.webhooks.cc/w/your-slug"
              disabled={verifying}
            />
            <p className="text-xs text-muted-foreground">
              {getWebProviderInfo(provider)?.label} signs the request URL, so it must match exactly.
            </p>
          </div>
        )}

        {needsMethod && (
          <div className="space-y-1">
            <label htmlFor="sig-method" className="font-bold text-xs">
              HTTP Method
            </label>
            <FieldControl
              className="w-full text-sm font-mono"
              id="sig-method"
              type="text"
              value={method}
              onChange={(e) => setMethod(e.target.value.toUpperCase())}
              placeholder="POST"
              disabled={verifying}
            />
          </div>
        )}

        {provider && getWebProviderInfo(provider)?.verificationMode === "unsupported" && (
          <p className="text-xs text-muted-foreground">
            {provider === "plaid"
              ? "Plaid verification requires Plaid JWT/JWK lookup credentials, so browser verification is not available yet."
              : "SendGrid signs Event Webhooks with ECDSA (X-Twilio-Email-Event-Webhook-Signature), which webhooks.cc does not verify yet."}
          </p>
        )}

        {provider && getWebProviderInfo(provider)?.verificationMode !== "unsupported" && (
          <Button
            variant="primary"
            className="py-1.5! px-4! text-xs flex items-center gap-1.5"
            onClick={handleVerify}
            disabled={verifying || !secret || (needsUrl && !url)}
          >
            {verifying ? (
              <>
                <Loader2 className="h-3 w-3 animate-spin" />
                Verifying...
              </>
            ) : (
              "Verify"
            )}
          </Button>
        )}
      </div>

      {onOpenSettings && (
        <>
          <div className="border-t border-foreground/20" />
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">
              Want automatic verification on every request?
            </p>
            <Button variant="surface" className="py-1.5! px-3! text-xs" onClick={onOpenSettings}>
              Set up in endpoint settings
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <tr className="border-b border-foreground/10 last:border-0">
      <td className="pr-4 py-1 text-muted-foreground font-semibold whitespace-nowrap align-top text-xs">
        {label}
      </td>
      <td className="py-1 break-all text-xs">{value}</td>
    </tr>
  );
}

function CopyableRow({ label, value }: { label: string; value: string }) {
  const { copy, isCopied } = useCopyWithFeedback();
  const copied = isCopied();
  const handleCopy = () => void copy(value);

  return (
    <tr className="border-b border-foreground/10 last:border-0">
      <td className="pr-4 py-1 text-muted-foreground font-semibold whitespace-nowrap align-top text-xs">
        {label}
      </td>
      <td className="py-1 break-all text-xs">
        <span className="font-mono">{value}</span>
        <button
          onClick={handleCopy}
          className="ml-2 inline-flex items-center text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
          aria-label={`Copy ${label.toLowerCase()}`}
        >
          {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
        </button>
      </td>
    </tr>
  );
}

/** Small inline badge for the request list and summary bar. */
export function SignatureVerificationBadge({
  signatureVerified,
  signatureError,
  signingProvider,
  className,
  onClick,
}: {
  signatureVerified?: boolean | null;
  signatureError?: string | null;
  signingProvider?: string | null;
  className?: string;
  onClick?: () => void;
}) {
  if (signatureVerified === null || signatureVerified === undefined) return null;

  const errorData = parseSignatureError(signatureError);
  const providerLabel = getWebProviderLabel(signingProvider);

  const isSkipped =
    !signatureVerified &&
    errorData?.code &&
    (errorData.code === "missing_header" || errorData.code === "unsupported");

  const title = signatureVerified
    ? `Signature verified${providerLabel ? ` (${providerLabel})` : ""}`
    : isSkipped
      ? `Verification skipped${errorData?.code ? `: ${errorData.code}` : ""}${providerLabel ? ` (${providerLabel})` : ""}`
      : `Signature invalid${errorData?.code ? `: ${errorData.code}` : ""}${providerLabel ? ` (${providerLabel})` : ""}`;
  const icon = signatureVerified ? (
    <ShieldCheck className="h-3.5 w-3.5 text-primary" />
  ) : isSkipped ? (
    <ShieldCheck className="h-3.5 w-3.5 text-muted-foreground" />
  ) : (
    <ShieldAlert className="h-3.5 w-3.5 text-destructive-ink" />
  );

  if (onClick) {
    return (
      <button
        type="button"
        className={cn("inline-flex items-center gap-0.5 cursor-pointer", className)}
        title={title}
        onClick={onClick}
        aria-label={title}
      >
        {icon}
      </button>
    );
  }

  return (
    <span
      className={cn("inline-flex items-center gap-0.5 cursor-default", className)}
      title={title}
    >
      {icon}
    </span>
  );
}
