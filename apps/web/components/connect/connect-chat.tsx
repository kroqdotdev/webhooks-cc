"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CircleCheck } from "lucide-react";
import { useAuth } from "@/components/providers/supabase-auth-provider";
import { useSite } from "@/components/providers/site-provider";
import { CodeSample, PRIVATE_INPUT } from "@/components/tools/tool-parts";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CodeBox } from "@/components/ui/code";
import { FieldControl } from "@/components/ui/field";
import { Label } from "@/components/ui/label";
import { trackChatConnectCompleted } from "@/lib/analytics";
import {
  createDashboardEndpoint,
  createDestination,
  deleteDashboardEndpoint,
  emitDashboardEndpointsChanged,
  sendDestinationTest,
  type DashboardEndpoint,
} from "@/lib/dashboard-api";
import { getWebhookUrl } from "@/lib/constants";
import { twoSites } from "@/lib/site";
import { toolPath } from "@/lib/tools/catalog";
import {
  clearChatHandoff,
  readChatHandoff,
  restoreChatHandoff,
  type ChatHandoff,
} from "@/lib/tools/chat-handoff";
import { cn } from "@/lib/utils";
import {
  CHAT_CONNECT_LABEL,
  PROVIDER_NAMES,
  PROVIDER_TOOLS,
  connectChatChannel,
  defaultEndpointName,
  endpointHref,
  forwardingSettingsHref,
  maskChatWebhookUrl,
} from "./chat-connect";

type Phase =
  | { kind: "form"; problem: string | null }
  | { kind: "working" }
  /** The endpoint exists but its channel could not be added, and it could not be removed. */
  | { kind: "stuck"; problem: string; slug: string }
  | { kind: "done"; endpoint: DashboardEndpoint; destinationId: string };

type TestState =
  { kind: "idle" } | { kind: "sending" } | { kind: "sent" } | { kind: "failed"; problem: string };

/**
 * /connect/chat: makes an endpoint that posts every webhook and email it
 * captures to the Discord or Slack channel a free tester just checked. The
 * webhook URL arrives through this browser's storage (lib/tools/chat-handoff.ts)
 * and reaches our server only when the person confirms here. Rendered inside
 * RequireAuth, so it never runs signed out or before the second factor, and
 * only in the browser.
 */
export function ConnectChat() {
  // Read once: RequireAuth mounts this only in the browser, after the session check.
  const [handoff] = useState<ChatHandoff | null>(() => readChatHandoff());
  if (!handoff) return <NothingToConnect />;
  return <Connect handoff={handoff} />;
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="container mx-auto max-w-xl px-4 py-10">
      <Card className="space-y-5">{children}</Card>
    </main>
  );
}

function Connect({ handoff }: { handoff: ChatHandoff }) {
  const { session } = useAuth();
  const site = useSite();
  const router = useRouter();
  const provider = PROVIDER_NAMES[handoff.provider];
  const [name, setName] = useState(() => defaultEndpointName(handoff.provider));
  const [phase, setPhase] = useState<Phase>({ kind: "form", problem: null });
  // One connect at a time: a second click before the re-render would make a second endpoint.
  const inFlight = useRef(false);

  async function connect(event: React.FormEvent) {
    event.preventDefault();
    const token = session?.access_token;
    if (!token || inFlight.current) return;
    // Another tab (an email sign-up leaves two open) may have used the hand-off already.
    const current = readChatHandoff();
    if (!current || current.id !== handoff.id || current.url !== handoff.url) {
      setPhase({
        kind: "form",
        problem: `This ${provider} channel was already connected, or the link expired. Open your dashboard to find the endpoint, or test the webhook again.`,
      });
      return;
    }
    inFlight.current = true;
    // Taken now, before anything is made, so a click in another tab finds it
    // gone; put back below when nothing was made.
    clearChatHandoff(handoff);
    setPhase({ kind: "working" });
    // The endpoint as the API returned it, for the page that follows.
    const made: { endpoint?: DashboardEndpoint } = {};
    const outcome = await connectChatChannel(
      {
        createEndpoint: async (endpointName) => {
          made.endpoint = await createDashboardEndpoint(token, {
            name: endpointName,
            ...(twoSites() ? { site: site.key } : {}),
          });
          return made.endpoint;
        },
        createDestination: (slug, input) => createDestination(token, slug, input),
        deleteEndpoint: (slug) => deleteDashboardEndpoint(token, slug),
      },
      handoff,
      name
    );
    if (outcome.ok && made.endpoint) {
      emitDashboardEndpointsChanged();
      trackChatConnectCompleted(handoff.tool, handoff.provider);
      setPhase({ kind: "done", endpoint: made.endpoint, destinationId: outcome.destinationId });
    } else if (!outcome.ok && outcome.step === "destination" && outcome.leftEndpoint) {
      emitDashboardEndpointsChanged();
      setPhase({ kind: "stuck", problem: outcome.message, slug: outcome.leftEndpoint });
    } else if (!outcome.ok) {
      restoreChatHandoff(current);
      setPhase({
        kind: "form",
        problem:
          outcome.step === "endpoint"
            ? `The endpoint was not made: ${outcome.message}`
            : `The ${provider} channel could not be added, so nothing was made: ${outcome.message}`,
      });
    }
    inFlight.current = false;
  }

  function cancel() {
    // A refusal: the URL is not kept for later.
    clearChatHandoff(handoff);
    router.push("/dashboard");
  }

  if (phase.kind === "done") {
    return (
      <Connected
        endpoint={phase.endpoint}
        destinationId={phase.destinationId}
        provider={provider}
        token={session?.access_token ?? null}
      />
    );
  }

  if (phase.kind === "stuck") {
    return (
      <Shell>
        <h1 className="text-lg font-bold">The channel was not added</h1>
        <p role="alert" className="text-sm text-destructive-ink">
          {phase.problem}
        </p>
        <p className="text-sm text-muted-foreground">
          The endpoint was made, but not its {provider} channel, and it could not be removed again.
          Add the channel under its Settings, Forwarding, or delete the endpoint there.
        </p>
        <Button render={<Link href={forwardingSettingsHref(phase.slug)} />} className="w-fit">
          Open its settings
        </Button>
      </Shell>
    );
  }

  const working = phase.kind === "working";
  return (
    <Shell>
      <div className="space-y-1.5">
        <h1 className="text-lg font-bold">Forward webhooks to this {provider} channel</h1>
        <p className="text-sm leading-relaxed text-muted-foreground">
          A new endpoint gets a URL and an email address. Every webhook or email it receives is
          posted to this {provider} channel as a message.
        </p>
      </div>

      <form onSubmit={(event) => void connect(event)} className="space-y-5">
        <div className="space-y-1.5">
          <p className="text-sm font-medium">{provider} channel</p>
          <CodeBox
            render={<p data-testid="connect-webhook" />}
            className={cn(PRIVATE_INPUT, "break-all text-sm")}
          >
            {maskChatWebhookUrl(handoff.url)}
          </CodeBox>
          <p className="text-sm text-muted-foreground">
            The webhook URL you tested, saved on the endpoint so it can post there. Remove it any
            time under the endpoint&apos;s Settings, Forwarding.
          </p>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="connect-name">Endpoint name</Label>
          <FieldControl
            id="connect-name"
            className="ph-no-capture w-full text-sm"
            value={name}
            maxLength={100}
            onChange={(event) => setName(event.target.value)}
          />
        </div>

        {phase.kind === "form" && phase.problem && (
          <p
            role="alert"
            className="rounded-lg border border-destructive/50 bg-destructive/5 p-3 text-sm text-destructive-ink"
          >
            {phase.problem}
          </p>
        )}

        <div className="flex flex-wrap gap-3">
          <Button type="submit" raised disabled={working || !session?.access_token}>
            {working ? "Creating" : "Create endpoint"}
          </Button>
          <Button type="button" variant="outline" raised disabled={working} onClick={cancel}>
            Cancel
          </Button>
        </div>
      </form>
    </Shell>
  );
}

function Connected({
  endpoint,
  destinationId,
  provider,
  token,
}: {
  endpoint: DashboardEndpoint;
  destinationId: string;
  provider: string;
  token: string | null;
}) {
  const [test, setTest] = useState<TestState>({ kind: "idle" });

  async function sendTest() {
    if (!token) return;
    setTest({ kind: "sending" });
    try {
      // With nothing captured yet, the route sends a sample request.
      const result = await sendDestinationTest(token, endpoint.slug, destinationId, {
        kind: "http",
      });
      setTest(
        result.delivered
          ? { kind: "sent" }
          : {
              kind: "failed",
              problem:
                result.error ??
                (result.status !== null
                  ? `${provider} answered ${result.status}.`
                  : "It did not arrive."),
            }
      );
    } catch (error) {
      setTest({
        kind: "failed",
        problem: error instanceof Error ? error.message : "The test was not sent.",
      });
    }
  }

  return (
    <Shell>
      <div
        role="status"
        className="flex gap-3 rounded-lg border border-primary/40 bg-selected p-4 text-selected-foreground"
      >
        <CircleCheck aria-hidden className="mt-0.5 h-5 w-5 shrink-0" />
        <div className="min-w-0 space-y-1">
          <h1 className="font-bold">
            <span className="ph-no-capture">{endpoint.name || endpoint.slug}</span> posts to{" "}
            {provider}
          </h1>
          <p className="text-sm leading-relaxed">
            Send it a webhook or an email, and it appears in the channel as a message.
          </p>
        </div>
      </div>

      <CodeSample label="Webhook URL" code={getWebhookUrl(endpoint.slug)} testId="connect-url" />
      {endpoint.emailAddress && <CodeSample label="Email address" code={endpoint.emailAddress} />}

      <div className="space-y-3">
        <div className="flex flex-wrap gap-3">
          <Button
            type="button"
            raised
            disabled={test.kind === "sending" || !token}
            onClick={() => void sendTest()}
          >
            {test.kind === "sending" ? "Sending" : "Send a test message"}
          </Button>
          <Button variant="outline" raised render={<Link href={endpointHref(endpoint.slug)} />}>
            Open in dashboard
          </Button>
        </div>
        {test.kind === "sent" && (
          <p role="status" className="text-sm">
            Test message sent. Check the {provider} channel.
          </p>
        )}
        {test.kind === "failed" && (
          <p role="alert" className="text-sm text-destructive-ink">
            The test message was not posted: {test.problem} Check the channel&apos;s webhook under{" "}
            <Link
              href={forwardingSettingsHref(endpoint.slug)}
              className="font-bold text-primary hover:underline"
            >
              Settings, Forwarding
            </Link>
            .
          </p>
        )}
      </div>
    </Shell>
  );
}

function NothingToConnect() {
  return (
    <Shell>
      <h1 className="text-lg font-bold">No channel to connect</h1>
      <p className="text-sm leading-relaxed text-muted-foreground">
        This page finishes connecting a Discord or Slack channel you tested with one of the free
        webhook testers. Nothing is waiting in this browser: the hand-off lasts an hour and works in
        the browser where you ran the test. Test the webhook again and choose &ldquo;
        {CHAT_CONNECT_LABEL}&rdquo;.
      </p>
      <ul className="space-y-2 text-sm">
        {(["discord", "slack"] as const).map((provider) => (
          <li key={provider}>
            {/* Plain anchors: a tester needs the policy of its own document (lib/tools/own-document.ts). */}
            <a
              href={toolPath(PROVIDER_TOOLS[provider])}
              className="font-bold text-primary hover:underline"
            >
              {PROVIDER_NAMES[provider]} webhook tester
            </a>
          </li>
        ))}
        <li>
          <Link href="/dashboard" className="font-bold text-primary hover:underline">
            Add a channel to an endpoint in the dashboard
          </Link>
        </li>
      </ul>
    </Shell>
  );
}
