import { ConnectChat } from "@/components/connect/connect-chat";

/**
 * Where a Discord or Slack tester sends someone who wants their webhooks
 * posted to the channel they just tested (lib/tools/chat-handoff.ts). The
 * layout signs them in first.
 */
export default function ConnectChatPage() {
  return <ConnectChat />;
}
