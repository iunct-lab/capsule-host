// One day of the logs, counted into fixed headings and numbers (the log's fault tracking, #1328). The output's keys are the constants
// below or `other`, and its values are counts or the two times of the day's rows: no id, address, user agent, path or time from a
// line is ever a key or a value. A line this file does not count (a start, an unknown kind) is skipped.

// The first segment after /v1/ (or after /v1/c/<id>/) that the Host routes, as `routing()` in src/cloud-host.ts reads it; `view` is a
// trip's page (GET /v1/c/<id>) and `static` is anything outside /v1/.
export const ACTIONS: readonly string[] = [
  "view", "static", "account", "assist", "capsules", "check", "creators", "document", "footprints", "freeze", "grants", "history",
  "approve", "key", "keys", "manifest.webmanifest", "media", "members", "passkey", "private", "publish", "purge", "recipe", "recover",
  "rekey", "revise", "revoke", "seal", "sessions", "signout", "spec", "terminate", "theme.css", "undo",
];
// The reason codes: a limit's scope (`rate:<scope>`, the keys `this.rate(` takes), `touch:keys` (a 500 after a generation started), the fixed codes of the Host's refusals, the codes
// `fail()` takes (a 429 or 5xx), and the names of an error that was not a refusal. A reason not in this list is `other`.
export const REASONS: readonly string[] = [
  "rate:ip", "rate:ip-media", "rate:login", "rate:capsule", "rate:create", "rate:grant", "rate:key", "rate:media", "rate:mediaread",
  "rate:trips", "rate:assist", "touch:keys", "seat-gone", "stale-ui", "unsealed", "generation", "last-key", "invalid", "response", "unknown",
  "footprint-interval", "assist-running", "assist-busy", "passkey-ceremonies", "enrollments", "trips-held", "action-stopped",
  "assist-dispatch", "store-write", "anthropic-unreached", "kind-unavailable", "media-unavailable",
  "Error", "TypeError", "RangeError", "SyntaxError", "TimeoutError", "ThrottlingException", "ProvisionedThroughputExceededException",
  "ConditionalCheckFailedException", "TransactionCanceledException", "AccessDeniedException",
];
// `view` and `static` are headings for a trip's page and the files outside /v1/, not route names, so a path segment never takes them.
const ACTION_SET = new Set(ACTIONS.filter(a => a !== "view" && a !== "static")), REASON_SET = new Set(REASONS);

export type Classes = { "2xx": number; "3xx": number; "4xx": number; "5xx": number; other: number };
export type DayStats = {
  v: 1; day: string; requests: number; actions: Record<string, Classes>; status: Classes; refused: Record<string, number>;
  errors: number; sweepFailed: number; assistFailed: number; ms: { p50: number; p95: number } | null;
};

const zero = (): Classes => ({ "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0, other: 0 });
const classOf = (status: number): keyof Classes =>
  status >= 200 && status < 300 ? "2xx" : status >= 300 && status < 400 ? "3xx" : status >= 400 && status < 500 ? "4xx" : status >= 500 && status < 600 ? "5xx" : "other";
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const known = (name: string, set: Set<string>) => set.has(name) ? name : "other";

// One line of the logs as an object: CloudFront's own record, or the Web Function's wrapper around what console.log wrote (the same
// reading as aws/verify.ts `json`). Undefined when the line is not a JSON object.
export function parseLine(message: string): Record<string, unknown> | undefined {
  try {
    const o: unknown = JSON.parse(message.slice(message.indexOf("{")));
    if (!isRecord(o)) return undefined;
    const inner: unknown = typeof o.message === "string" && o.message.startsWith("{") ? JSON.parse(o.message) : o;
    return isRecord(inner) ? inner : undefined;
  } catch { return undefined; }
}

// The action of a CloudFront row, from its path (`cs-uri-stem`, no query string).
function actionOfPath(path: string): string {
  if (!path.startsWith("/v1/")) return "static";
  const rest = path.slice(4);
  if (/^c\/[a-f0-9]{32}\/?$/.test(rest)) return "view";
  const inside = /^c\/[a-f0-9]{32}\/(.*)$/.exec(rest)?.[1] ?? rest;
  return known(inside.split("/")[0]!, ACTION_SET);
}

// Counts one day's messages (the CloudFront rows, the Host's `kind:"refused"` lines, and the errors the Web Function logs).
// `day` is the day the caller chose (YYYY-MM-DD); it is the only string the output takes from outside the lines.
export function aggregate(day: string, messages: Iterable<string>): DayStats {
  const out: DayStats = { v: 1, day, requests: 0, actions: {}, status: zero(), refused: {}, errors: 0, sweepFailed: 0, assistFailed: 0, ms: null };
  const times: number[] = [];
  for (const message of messages) {
    const line = parseLine(message);
    if (!line) continue;
    if (typeof line["cs-uri-stem"] === "string") {
      const cls = classOf(Number(line["sc-status"])), action = actionOfPath(line["cs-uri-stem"]);
      out.requests++;
      out.status[cls]++;
      (out.actions[action] ??= zero())[cls]++;
      const seconds = typeof line["time-taken"] === "string" || typeof line["time-taken"] === "number" ? Number(line["time-taken"]) : NaN;
      if (Number.isFinite(seconds)) times.push(Math.round(seconds * 1000));
    } else if (line.kind === "refused") {
      if (line.method === "RUN" && line.action === "sweep") out.sweepFailed++;
      else if (line.method === "RUN" && line.action === "assist") out.assistFailed++;
      else {
        const reason = known(typeof line.reason === "string" ? line.reason : "", REASON_SET);
        out.refused[reason] = (out.refused[reason] ?? 0) + 1;
      }
    } else if (line.kind === "error" || line.errorType !== undefined) out.errors++;
  }
  if (times.length) {
    times.sort((a, b) => a - b);
    const rank = (p: number) => times[Math.min(times.length - 1, Math.ceil(p * times.length) - 1)]!;
    out.ms = { p50: rank(0.5), p95: rank(0.95) };
  }
  return out;
}
