// Throwaway: two lines CodeQL must report. Never merged.
import https from "node:https";

export function quote(value: string): string {
  return "'" + value.replace("'", "\\'") + "'";
}

export function get(host: string) {
  return https.get({ host, rejectUnauthorized: false });
}
