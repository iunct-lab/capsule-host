import { describe, expect, test } from "bun:test";
import { afterRead, keepable, OFFLINE_DAYS, trimmed, usable } from "./offline";

const day = 86400000, now = Date.parse("2027-03-01T00:00:00Z");
const kept = (savedAt: number, purgeAt: string) => ({ savedAt, view: { spec: { lifecycle: { purgeAt } } } });

describe("the kept copy of a trip", () => {
  test("not sealed: a trip whose words the host holds plain is not kept, and no API key is", () => {
    expect(keepable({ sealed: { generation: 1 } })).toBe(true);
    expect(keepable({ sealed: null })).toBe(false);
    expect(keepable({})).toBe(false);
    expect(trimmed({ role: "owner", assistWrapped: "v1.x" })).toEqual({ role: "owner" });
  });
  test("past its time: not opened more than 30 days after it was last read", () => {
    expect(OFFLINE_DAYS).toBe(30);
    expect(usable(kept(now - 30 * day, "2027-09-01T00:00:00+09:00"), now)).toBe(true);
    expect(usable(kept(now - 30 * day - 1, "2027-09-01T00:00:00+09:00"), now)).toBe(false);
  });
  test("past its time: not opened from the trip's deletion on", () => {
    expect(usable(kept(now - day, "2027-03-01T00:00:01Z"), now)).toBe(true);
    expect(usable(kept(now - day, "2027-03-01T00:00:00Z"), now)).toBe(false);
    expect(usable({ savedAt: now, view: {} }, now)).toBe(false);
  });
  test("an answer from the host: 401, 404 and 410 let the copy go, other statuses leave it unused, no answer uses it", () => {
    for (const status of [401, 404, 410]) expect(afterRead(status)).toBe("drop");
    for (const status of [403, 409, 429, 500, 502]) expect(afterRead(status)).toBe("neither");
    expect(afterRead("network")).toBe("kept");
  });
});
