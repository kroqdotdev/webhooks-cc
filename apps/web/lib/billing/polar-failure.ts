import { loggablePolarError, PolarConfigError } from "@/lib/polar";
import { reportError } from "@/lib/observability";

/** The 500 of a billing route whose change or read failed, reported under `label`. */
export function polarFailure(label: string, error: unknown, message: string): Response {
  if (error instanceof PolarConfigError) {
    reportError(`${label} misconfigured`, error);
    return Response.json({ error: "Billing is not configured" }, { status: 500 });
  }
  reportError(`${label} failed`, loggablePolarError(error));
  return Response.json({ error: message }, { status: 500 });
}
