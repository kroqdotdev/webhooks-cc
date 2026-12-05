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
];

export const ALL_SURFACES: NetworkBlockSurface[] = NETWORK_BLOCK_SURFACES.map((s) => s.surface);

export function isNetworkBlockSurface(value: unknown): value is NetworkBlockSurface {
  return NETWORK_BLOCK_SURFACES.some((entry) => entry.surface === value);
}

export function surfaceLabel(surface: NetworkBlockSurface): string {
  return NETWORK_BLOCK_SURFACES.find((entry) => entry.surface === surface)?.label ?? surface;
}
