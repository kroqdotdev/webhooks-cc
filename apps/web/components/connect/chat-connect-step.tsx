"use client";

import { useState, type ReactNode } from "react";
import { useIsAuthenticated } from "@/components/providers/supabase-auth-provider";
import { ResultNextStep } from "@/components/tools/tool-parts";
import { signUpHref, toolSignupSource } from "@/lib/signup-source";
import { CONNECT_CHAT_PATH, saveChatHandoff, type ChatProvider } from "@/lib/tools/chat-handoff";
import { CHAT_CONNECT_LABEL, PROVIDER_NAMES } from "./chat-connect";

interface ChatConnectStepProps {
  tool: string;
  provider: ChatProvider;
  /** The webhook URL that just worked, as it will be saved on the endpoint. */
  url: string;
  docs: { href: string; label: string };
  /** A sentence on what carries over and what does not (a Discord thread). */
  note?: ReactNode;
}

/** The step's heading: what the person gets, in their channel. */
export function chatConnectTitle(provider: ChatProvider): string {
  return `Forward webhooks from your apps to this ${PROVIDER_NAMES[provider]} channel`;
}

/**
 * What taking the step asks. Signed in, the next page is /connect/chat, where
 * the URL is saved only on its Create endpoint; signed out, the next page is
 * the sign-up (or sign-in), and /connect/chat comes after it.
 */
export function chatConnectFootnote(signedIn: boolean): string {
  return signedIn
    ? "This webhook URL is saved only after you confirm on the next page."
    : "Needs a free account. After you sign up or sign in, this webhook URL is saved only once you confirm.";
}

/**
 * The step a chat tester shows once its webhook URL works: an endpoint whose
 * captures are posted to this same channel. Clicking hands the URL to
 * /connect/chat through this browser's storage (lib/tools/chat-handoff.ts),
 * which is the one way the URL leaves the page, and only on that click; the
 * URL is saved only when the person confirms there, so the copy says both.
 * A signed-out person signs up first (with this tool as the account's
 * source) and lands there.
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
        title={chatConnectTitle(provider)}
        docs={docs}
        action={
          notCarried ? undefined : { label: CHAT_CONNECT_LABEL, onClick: connect, busy: leaving }
        }
        // Without the hand-off nothing is carried over, so there is nothing to confirm.
        footnote={notCarried ? undefined : chatConnectFootnote(signedIn)}
      >
        webhooks.cc gives you a URL to paste into Stripe, GitHub, a form builder or any other app
        that sends webhooks, plus an email address. Each webhook or email that arrives, such as a
        payment, a push or a new form entry, is posted to this channel as a message.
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
