import { endpointMoved } from "@/lib/agent/legacy";

/**
 * The auth.md v0.1 registration endpoint. Registration, whatever its type,
 * moved to POST /api/agent/identity (auth.md v0.6).
 */
export async function POST() {
  return endpointMoved(
    "Agent registration moved to auth.md v0.6: POST /api/agent/identity. Read /auth.md for the flow."
  );
}
