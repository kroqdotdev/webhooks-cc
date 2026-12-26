import type { NetworkBlockSurface } from "@/lib/supabase/database";

/**
 * The unauthenticated entry points a network block can refuse (migration
 * 00119's network_blocks_surfaces check), for the route checks and the
 * operations page. Signed-in requests are never refused by a block (OAuth client
 * registration comes before sign-in, so it is the one surface a signed-in
 * person on the network meets): an
 * account is moderated as an account (suspension), and a block on a shared
 * network (an office, a mobile carrier) must not lock paying people out.
 *
 * Sign-ups (migration 00120) refuse only a new account: GoTrue's
 * before-user-created hook checks the address it is given, and the agent
 * path that makes accounts through the admin API checks it here. Nobody is
 * signed out and an existing account keeps signing in, but a shared network
 * blocked there stops new customers too, so a new block leaves it unticked
 * (DEFAULT_SURFACES).
 *
 * The support form is not here: it needs a session, so a signed-out visitor
 * cannot open a ticket at all, and a signed-in one is an account.
 */
export const NETWORK_BLOCK_SURFACES: readonly {
  surface: NetworkBlockSurface;
  label: string;
  /** What a refused request is, for the page. */
  refuses: string;
}[] = [
  {
    surface: "guest_endpoints",
    label: "Guest endpoints",
    refuses: "New guest endpoints from the landing page (POST /api/go/endpoint).",
  },
  {
    surface: "guest_captures",
    label: "Guest captures",
    refuses:
      "Requests sent to guest endpoints and unclaimed agent sandboxes (the receiver answers 403). Endpoints that belong to an account still capture from anywhere.",
  },
  {
    surface: "agent_registration",
    label: "Agent registration",
    refuses:
      "Anonymous agent registrations and their proof-of-work challenges (auth.md). Tokens issued before the block keep working.",
  },
  {
    surface: "oauth_registration",
    label: "OAuth client registration",
    refuses:
      "Dynamic client registration for MCP clients (POST /api/oauth2/register). It comes before sign-in, so people on the network cannot connect a new MCP client either. Never block a provider's own servers (claude.ai, ChatGPT).",
  },
  {
    surface: "reports",
    label: "Report form",
    refuses:
      "Abuse reports from the /report form. The form tells them to email support@webhooks.cc instead, so a real notice always has a way in.",
  },
  {
    surface: "tools_send",
    label: "Free webhook sender",
    refuses:
      "Sends from the webhook sender and Zapier webhook tester under /tools (POST /api/tools/send). A send to one of our capture URLs is also refused when the network is blocked from guest captures, since the receiver only sees the proxy.",
  },
  {
    surface: "signups",
    label: "Sign-ups",
    refuses:
      "New accounts, by email, Google, GitHub or an agent. Existing accounts keep signing in and nobody is signed out, but new customers on the network cannot sign up either.",
  },
];

export const ALL_SURFACES: NetworkBlockSurface[] = NETWORK_BLOCK_SURFACES.map((s) => s.surface);

/**
 * What a new block refuses unless staff choose otherwise: everything but
 * sign-ups, which turn away new customers on a shared network too, so they
 * are chosen on purpose.
 */
export const DEFAULT_SURFACES: NetworkBlockSurface[] = ALL_SURFACES.filter(
  (surface) => surface !== "signups"
);

export function isNetworkBlockSurface(value: unknown): value is NetworkBlockSurface {
  return NETWORK_BLOCK_SURFACES.some((entry) => entry.surface === value);
}

export function surfaceLabel(surface: NetworkBlockSurface): string {
  return NETWORK_BLOCK_SURFACES.find((entry) => entry.surface === surface)?.label ?? surface;
}

/**
 * What a sign-up from a network blocked for sign-ups reads, word for word
 * the message GoTrue's before-user-created hook answers with (migration
 * 00120). Here, not in index.ts, because the sign-in pages show it.
 */
export const SIGNUPS_BLOCKED_MESSAGE =
  "New accounts cannot be created from this network. If you think this is a mistake, write to support@webhooks.cc.";
