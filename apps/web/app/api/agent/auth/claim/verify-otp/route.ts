import { endpointMoved } from "@/lib/agent/legacy";

/**
 * The second step of the auth.md v0.1 registration with an emailed code,
 * retired after its announced end on 2026-11-30. In v0.6 a human confirms the agent on
 * /agent/claim instead.
 */
export async function POST() {
  return endpointMoved(
    "Registration with an emailed code has ended. Register at POST /api/agent/identity (auth.md v0.6). Read /auth.md for the flow."
  );
}
