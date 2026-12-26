"use client";

import { useEffect } from "react";
import { readChatHandoff } from "@/lib/tools/chat-handoff";

/**
 * Removes an expired chat hand-off (lib/tools/chat-handoff.ts) on any page
 * load. Only /connect/chat uses one, so a sign-up abandoned after "Forward to
 * this channel" would otherwise leave the webhook URL, a credential, in this
 * browser's storage for good. Reading an expired one deletes it.
 */
export function ChatHandoffSweep() {
  useEffect(() => {
    readChatHandoff();
  }, []);
  return null;
}
