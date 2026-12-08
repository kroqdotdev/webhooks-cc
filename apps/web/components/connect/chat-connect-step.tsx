"use client";

import { useState, type ReactNode } from "react";
import { useIsAuthenticated } from "@/components/providers/supabase-auth-provider";
import { ResultNextStep } from "@/components/tools/tool-parts";
import { signUpHref, toolSignupSource } from "@/lib/signup-source";
import { CONNECT_CHAT_PATH, saveChatHandoff, type ChatProvider } from "@/lib/tools/chat-handoff";
import { PROVIDER_NAMES } from "./chat-connect";

interface ChatConnectStepProps {
  tool: string;
  provider: ChatProvider;
  /** The webhook URL that just worked, as it will be saved on the endpoint. */
  url: string;
  docs: { href: string; label: string };
  /** A sentence on what carries over and what does not (a Discord thread). */
  note?: ReactNode;
}

/**
 * The step a chat tester shows once its webhook URL works: an endpoint whose
 * captures are posted to this same channel. Clicking hands the URL to
 * /connect/chat through this browser's storage (lib/tools/chat-handoff.ts),
 * which is the one way the URL leaves the page, and only on that click, so
 * the copy says so. A signed-out person signs up first and lands there.
 */
export function ChatConnectStep({ tool, provider, url, docs, note }: ChatConnectStepProps) {
  const signedIn = useIsAuthenticated();
  const [leaving, setLeaving] = useState(false);
  const [notCarried, setNotCarried] = useState<"invalid_url" | "no_storage" | null>(null);
  const name = PROVIDER_NAMES[provider];

  function connect() {
    const saved = saveChatHandoff({ provider, url, tool });
    if (saved !== "saved") {
      // Storage off (a private window, blocked site data), or a URL the
      // connect page would refuse: the plain sign-up link takes over, and the
      // URL is added by hand afterwards.
      setNotCarried(saved);
      return;
    }
    setLeaving(true);
    // A full page load: this page's policy allows its provider's origin,
    // which no other page should keep (lib/tools/own-document.ts).
    window.location.assign(
      signedIn ? CONNECT_CHAT_PATH : signUpHref(toolSignupSource(tool), CONNECT_CHAT_PATH)
    );
  }

  return (
    <div className="space-y-3">
      <ResultNextStep
        tool={tool}
        title={`Get your webhooks and emails in this ${name} channel`}
        docs={docs}
        action={
          notCarried
            ? undefined
            : { label: "Post my webhooks here", onClick: connect, busy: leaving }
        }
      >
        webhooks.cc gives you a URL and an email address, and posts every webhook or email they
        receive (a Stripe payment, a GitHub push, a form) here as a message. Free account.
        Continuing saves this webhook URL on your new endpoint.
        {note ? <> {note}</> : null}
      </ResultNextStep>
      {notCarried && (
        <p role="alert" className="text-sm text-destructive-ink">
          {notCarried === "no_storage"
            ? "This browser would not let the page keep the webhook URL for the next step, so it was not carried over."
            : `This URL is not in the form ${name} gives webhooks, so it was not carried over.`}{" "}
          Sign up, then add it to an endpoint under Settings, Forwarding.
        </p>
      )}
    </div>
  );
}
