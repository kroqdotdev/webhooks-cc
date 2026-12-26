import { spawn } from "node:child_process";

/**
 * Runs SQL in its own psql session (one transaction when the SQL says so),
 * resolving `marked` once the output shows `marker`. Needs SUPABASE_DB_URL
 * and psql on PATH.
 */
export function psqlSession(sql: string, marker = "started") {
  if (!process.env.SUPABASE_DB_URL) throw new Error("SUPABASE_DB_URL env var required");
  const psql = spawn("psql", [process.env.SUPABASE_DB_URL, "-At", "-v", "ON_ERROR_STOP=1"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  let errors = "";
  psql.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString()));
  const done = new Promise<{ code: number | null; output: string; errors: string }>((resolve) =>
    psql.on("close", (code) => resolve({ code, output, errors }))
  );
  // Fails, rather than hangs, when psql ends without printing the marker.
  const marked = new Promise<void>((resolve, reject) => {
    psql.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(marker)) resolve();
    });
    void done.then(({ code }) => {
      if (!output.includes(marker)) reject(new Error(`psql ended (${code}): ${errors}`));
    });
  });
  psql.stdin.end(sql);
  return { marked, done };
}
