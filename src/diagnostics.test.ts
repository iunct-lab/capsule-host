import { describe, expect, test } from "bun:test";
import { CODES, KEPT, diagnosis, entries, record } from "./diagnostics";

// A sessionStorage stand-in: the real one is only Storage, so the tests pass this object to record / entries.
function memory() {
  const m = new Map<string, string>();
  return { m, store: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } } };
}

const NOW = Date.UTC(2026, 11, 9, 3, 4, 5); // 2026-12-09 in UTC; the display is local time, so the tests compare with the same stamp
const VERSION = "3a2024f0123456789";
const BROWSER = "iPhone · Safari";

describe("diagnostics", () => {
  test("(a) every code is kept and shown, and a response status is added to the code", () => {
    for (const code of CODES) {
      const m = memory();
      record(m.store, code, undefined, NOW);
      expect(entries(m.store)).toEqual([{ at: Math.floor(NOW / 60000) * 60000, code }]);
      expect(diagnosis(entries(m.store), VERSION, BROWSER)).toContain(` ${code}`);
    }
    const m = memory();
    record(m.store, "load-failed", { status: 401 }, NOW);
    expect(entries(m.store).map(e => e.code)).toEqual(["load-failed-401"]);
    expect(diagnosis(entries(m.store), VERSION, BROWSER)).toMatch(/ load-failed-401$/);
    // Only a whole status from 100 to 599 is kept; anything else is left out of the code.
    for (const bad of [{ status: 99 }, { status: 600 }, { status: 401.5 }, { status: "401" }, { message: "401" }]) {
      const n = memory();
      record(n.store, "load-failed", bad, NOW);
      expect(entries(n.store).map(e => e.code)).toEqual(["load-failed"]);
    }
  });

  test("(b) a failure with trip text in its message, name or extra properties is recorded as its code only", async () => {
    const title = "春の京都旅行";
    const plan = "11:00 清水寺で集合";
    const id = "f".repeat(32);
    const members = "田中花子";
    const fragment = "#k=SECRETKEY&t=SECRETTOKEN";
    const err = Object.assign(new Error(`${title} ${plan} ${id} ${fragment} ${members}`), {
      name: `${title}・${members}`,
      trip: { title, id, members },
      note: plan,
    });
    const m = memory();
    record(m.store, "key-open-failed", err, NOW);
    record(m.store, "uncaught-error", err, NOW + 120000);
    // The stored value holds only the code and the minute.
    expect(JSON.parse(m.m.get("diagnostics")!)).toEqual([
      { at: Math.floor(NOW / 60000) * 60000, code: "key-open-failed" },
      { at: Math.floor((NOW + 120000) / 60000) * 60000, code: "uncaught-error" },
    ]);
    const text = diagnosis(entries(m.store), VERSION, BROWSER);
    for (const leak of [title, plan, id, fragment, members, "SECRETKEY", "SECRETTOKEN"]) expect(text).not.toContain(leak);
    expect(text).toContain("key-open-failed");
  });

  test("(c) an entry with a code outside the list is not shown, even when it was written directly", () => {
    const m = memory();
    m.m.set("diagnostics", JSON.stringify([
      { at: NOW, code: "春の京都旅行" },
      { at: NOW, code: "load-failed-99" },
      { at: NOW, code: "key-open-failed-401-extra" },
      { at: "12/09", code: "load-failed" },
      { at: NOW, code: "load-failed" },
    ]));
    expect(entries(m.store)).toEqual([{ at: NOW, code: "load-failed" }]);
    expect(diagnosis(entries(m.store), VERSION, BROWSER)).not.toContain("春の京都旅行");
    m.m.set("diagnostics", "{broken");
    expect(entries(m.store)).toEqual([]);
    expect(diagnosis(entries(m.store), VERSION, BROWSER)).toContain("記録: なし");
  });

  test("(d) the list keeps the last KEPT entries; the 21st drops the first", () => {
    expect(KEPT).toBe(20);
    const m = memory();
    // Two different codes alternate, so no entry is skipped as a repeat.
    for (let i = 0; i < 21; i++) record(m.store, i % 2 === 0 ? "key-open-failed" : "load-failed", undefined, NOW + i * 60000);
    const list = entries(m.store);
    expect(list.length).toBe(20);
    expect(list[0]!.at).toBe(Math.floor((NOW + 60000) / 60000) * 60000);
    expect(list[19]!.at).toBe(Math.floor((NOW + 20 * 60000) / 60000) * 60000);
    expect(diagnosis(list, VERSION, BROWSER).split("\n").length).toBe(4 + 20);
  });

  test("(e) the same code as the last entry is not added again", () => {
    const m = memory();
    record(m.store, "load-failed", { status: 503 }, NOW);
    record(m.store, "load-failed", { status: 503 }, NOW + 20000);
    record(m.store, "load-failed", { status: 503 }, NOW + 40000);
    expect(entries(m.store).map(e => e.code)).toEqual(["load-failed-503"]);
    // A different code in between is kept, and the same code after it is kept too.
    record(m.store, "key-open-failed", undefined, NOW + 60000);
    record(m.store, "load-failed", { status: 503 }, NOW + 80000);
    expect(entries(m.store).map(e => e.code)).toEqual(["load-failed-503", "key-open-failed", "load-failed-503"]);
  });

  test("(f) the time is shown to the minute", () => {
    const a = memory(), b = memory();
    record(a.store, "passkey-failed", undefined, NOW);
    record(b.store, "passkey-failed", undefined, NOW + 37000);
    const ta = diagnosis(entries(a.store), VERSION, BROWSER);
    expect(ta).toBe(diagnosis(entries(b.store), VERSION, BROWSER));
    expect(ta).toMatch(/\n\d\d\/\d\d \d\d:\d\d passkey-failed$/);
  });

  test("(g) a store that throws keeps nothing and does not throw", () => {
    const broken = {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("denied"); },
    };
    expect(() => record(broken, "load-failed", undefined, NOW)).not.toThrow();
    expect(entries(broken)).toEqual([]);
    const writeOnly = { getItem: () => null, setItem: () => { throw new Error("quota"); } };
    expect(() => record(writeOnly, "load-failed", undefined, NOW)).not.toThrow();
  });

  test("the header shows the first 7 characters of the version and the browser", () => {
    expect(diagnosis([], VERSION, BROWSER)).toBe("旅のカプセル 診断\n画面の版: 3a2024f\nブラウザ: iPhone · Safari\n記録: なし");
  });
});
