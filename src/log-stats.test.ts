import { describe, expect, test } from "bun:test";
import { aggregate } from "./log-stats";

const ID = "0123456789abcdef0123456789abcdef", PHOTO = "fedcba9876543210fedcba9876543210";
// What the Web Function's wrapper around a console.log line looks like (the message is a JSON string inside a JSON object).
const wrapped = (raw: string) => JSON.stringify({ time: "2026-12-11T01:00:00Z", level: "INFO", message: raw });

describe("aggregate", () => {
  test("1,000 行の 1 日ぶんを、決まった見出しと数だけの DayStats にまとめる", () => {
    // 600 CloudFront rows: 5 paths x 4 statuses, each pair 30 times; the time taken is 10 ms .. 100 ms, each 60 times.
    const paths = [`/v1/c/${ID}`, `/v1/c/${ID}/media/${PHOTO}/thumb`, `/v1/c/${ID}/footprints`, "/v1/publish", "/app.js"];
    const statuses = [200, 304, 404, 500];
    const rows = Array.from({ length: 600 }, (_, i) => JSON.stringify({
      "cs-uri-stem": paths[i % 5], "sc-status": String(statuses[i % 4]), "time-taken": String(((i % 10) + 1) / 100), "c-ip": `198.51.100.${i % 250}`, "cs(User-Agent)": "agent",
    }));
    // 300 refusals of the Host: 5 reasons, 60 each (one of them a free text, which is `other`); half of them wrapped as the Web Function writes them.
    const reasons = ["rate:ip", "footprint-interval", "stale-ui", "旅程の JSON が見つかりません。JSON だけを返してください", "Error"];
    const refusals = Array.from({ length: 300 }, (_, i) => {
      const raw = JSON.stringify({ kind: "refused", capsule: ID, action: "footprints", method: "PATCH", status: 429, reason: reasons[i % 5], ip: "203.0.113.7" });
      return i % 2 ? raw : wrapped(raw);
    });
    // 40 failures of a sweep and of an assist (run by the Host itself, not a request), 40 errors of the function.
    const runs = Array.from({ length: 40 }, (_, i) => JSON.stringify(i < 20
      ? { kind: "refused", action: "sweep", method: "RUN", status: 500, reason: "sweep:media", ip: "-" }
      : { kind: "refused", action: "assist", method: "RUN", status: 500, reason: "anthropic:error", ip: "-" }));
    const errors = Array.from({ length: 40 }, (_, i) => i < 20 ? JSON.stringify({ kind: "error", name: "TypeError" }) : wrapped(JSON.stringify({ errorType: "Runtime.ExitError", errorMessage: "x" })));
    // 20 lines the day does not count: a start, and text that is not a JSON object.
    const others = Array.from({ length: 20 }, (_, i) => i < 10 ? JSON.stringify({ kind: "start", day: "2026-12-11" }) : "not a json line");
    const messages = [...rows, ...refusals, ...runs, ...errors, ...others];
    expect(messages).toHaveLength(1000);

    const same = { "2xx": 30, "3xx": 30, "4xx": 30, "5xx": 30, other: 0 };
    expect(aggregate("2026-12-11", messages)).toEqual({
      v: 1, day: "2026-12-11", requests: 600,
      actions: { view: same, media: same, footprints: same, publish: same, static: same },
      status: { "2xx": 150, "3xx": 150, "4xx": 150, "5xx": 150, other: 0 },
      refused: { "rate:ip": 60, "footprint-interval": 60, "stale-ui": 60, other: 60, Error: 60 },
      errors: 40, sweepFailed: 20, assistFailed: 20,
      ms: { p50: 50, p95: 100 },
    });
  });

  test("other: a name or a reason the lists do not have is counted as other, and no id, address, agent or path reaches the output", () => {
    const messages = [
      JSON.stringify({ "cs-uri-stem": `/v1/c/${ID}/kakushi-${ID}`, "sc-status": "404", "time-taken": "0.2", "c-ip": "203.0.113.9", "cs(User-Agent)": "ua-Secret/1.0" }),
      JSON.stringify({ "cs-uri-stem": `/v1/x-secret-${PHOTO}`, "sc-status": "404", "time-taken": "0.1", "c-ip": "203.0.113.9", "cs(User-Agent)": "ua-Secret/1.0" }),
      JSON.stringify({ "cs-uri-stem": `/v1/c/${ID}/media/${PHOTO}/thumb`, "sc-status": "200", "time-taken": "0.1", "c-ip": "203.0.113.9", "cs(User-Agent)": "ua-Secret/1.0" }),
      JSON.stringify({ kind: "refused", capsule: ID, action: `secret-${PHOTO}`, method: "GET", status: 404, reason: `秘密の理由 ${ID}`, ip: "198.51.100.4" }),
      JSON.stringify({ kind: "refused", action: "/a/secret-path", method: "GET", status: 404, reason: "rate:nope", ip: "198.51.100.5" }),
    ];
    const stats = aggregate("2026-12-11", messages);
    expect(stats.actions).toEqual({
      other: { "2xx": 0, "3xx": 0, "4xx": 2, "5xx": 0, other: 0 },
      media: { "2xx": 1, "3xx": 0, "4xx": 0, "5xx": 0, other: 0 },
    });
    expect(stats.refused).toEqual({ other: 2 });
    expect(stats.requests).toBe(3);
    const text = JSON.stringify(stats);
    for (const value of [ID, PHOTO, "kakushi", "x-secret", "203.0.113.9", "198.51.100.4", "ua-Secret", "秘密の理由", "secret-path", "rate:nope"]) expect(text.includes(value)).toBe(false);
  });

  test("other: the output headings view and static are not route names, so /v1/view and /v1/static are other", () => {
    const row = (path: string) => JSON.stringify({ "cs-uri-stem": path, "sc-status": "404", "time-taken": "0.1" });
    expect(aggregate("2026-12-11", [row("/v1/view"), row(`/v1/c/${ID}/static`)]).actions).toEqual({ other: { "2xx": 0, "3xx": 0, "4xx": 2, "5xx": 0, other: 0 } });
  });

  test("the Host's fixed code touch:keys (a 500 line) is counted under its own heading", () => {
    const line = JSON.stringify({ kind: "refused", action: "assist", method: "POST", status: 500, reason: "touch:keys", ip: "198.51.100.1" });
    expect(aggregate("2026-12-11", [line]).refused).toEqual({ "touch:keys": 1 });
  });
});
