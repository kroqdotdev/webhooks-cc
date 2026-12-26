import { z } from "zod";
import { parseJsonBodyWith } from "@/lib/request-validation";
import { opsJson } from "@/lib/staff";
import { textField } from "@/lib/support/form";

// A reply's text is cut to 20,000 characters, which can be more bytes than
// the default limit allows.
const SAVED_REPLY_MAX_BYTES = 256 * 1024;
const savedReplyBody = z.object({ title: z.unknown().optional(), body: z.unknown().optional() });

/** The title and text of a saved reply as staff sent it, or the 4xx to answer with. */
export async function readSavedReply(
  request: Request
): Promise<{ title: string; body: string } | Response> {
  const parsed = await parseJsonBodyWith(request, savedReplyBody, {
    message: "Invalid JSON.",
    respond: opsJson,
    maxSize: SAVED_REPLY_MAX_BYTES,
  });
  if ("error" in parsed) return parsed.error;
  const title = textField(parsed.data.title).slice(0, 120);
  const body = textField(parsed.data.body);
  if (!title || !body) return opsJson({ error: "Give it a title and a text." }, { status: 400 });
  return { title, body: body.slice(0, 20000) };
}
