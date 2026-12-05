import { reportError } from "@/lib/observability";
import { createAdminClient } from "@/lib/supabase/admin";

/*
 * Staff notes on an account (migration 00116): internal, staff only, never
 * shown to the account's owner or sent anywhere. Only their author edits
 * or deletes them. Audited without their text.
 */

export const NOTE_MAX = 4000;

export interface AccountNote {
  id: string;
  body: string;
  authorId: string | null;
  /** The author's email, or null when they are gone. */
  author: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A note's text as staff wrote it, trimmed, or null when empty or too long. */
export function noteBodyOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= NOTE_MAX ? trimmed : null;
}

export async function listNotes(userId: string): Promise<AccountNote[]> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("account_notes")
    .select("id, body, author_id, created_at, updated_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) throw error;
  const authorIds = [...new Set((data ?? []).map((row) => row.author_id).filter(Boolean))];
  const authors = new Map<string, string>();
  if (authorIds.length > 0) {
    const { data: users, error: usersError } = await admin
      .from("users")
      .select("id, email")
      .in("id", authorIds as string[]);
    if (usersError) throw usersError;
    for (const user of users ?? []) authors.set(user.id, user.email);
  }
  return (data ?? []).map((row) => ({
    id: row.id,
    body: row.body,
    authorId: row.author_id,
    author: row.author_id ? (authors.get(row.author_id) ?? null) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

/**
 * The notes after a write that committed: null when reading them again
 * failed, so the route still answers that the write was done and the page
 * reloads the list rather than offering to write again.
 */
export async function notesAfterWrite(userId: string): Promise<AccountNote[] | null> {
  try {
    return await listNotes(userId);
  } catch (error) {
    reportError("[ops] rereading notes after a change failed", error);
    return null;
  }
}

export async function addNote(userId: string, authorId: string, body: string): Promise<string> {
  const { data, error } = await createAdminClient()
    .from("account_notes")
    .insert({ user_id: userId, author_id: authorId, body })
    .select("id")
    .single();
  if (error) throw error;
  return data.id;
}

/**
 * Changes or deletes a note of the account, only by its author. 'ok',
 * 'not_found', or 'not_author'.
 */
export async function changeNote(
  userId: string,
  noteId: string,
  authorId: string,
  body: string | null
): Promise<"ok" | "not_found" | "not_author"> {
  const admin = createAdminClient();
  const { data: note, error } = await admin
    .from("account_notes")
    .select("id, author_id")
    .eq("id", noteId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  if (!note) return "not_found";
  if (note.author_id !== authorId) return "not_author";
  const query =
    body === null
      ? admin.from("account_notes").delete().eq("id", noteId).eq("author_id", authorId)
      : admin
          .from("account_notes")
          .update({ body, updated_at: new Date().toISOString() })
          .eq("id", noteId)
          .eq("author_id", authorId);
  // Deleted meanwhile (by its author elsewhere): nothing changed here.
  const { data: changed, error: changeError } = await query.select("id");
  if (changeError) throw changeError;
  return (changed ?? []).length > 0 ? "ok" : "not_found";
}
