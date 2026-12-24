import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { PASSIVE_EXPIRED_NOTICE, PASSIVE_REFUSED_NOTICE, PASSIVE_RENEW_MS, PASSKEY_WINDOW_MS, RATE_MINUTE_MS, afterChoiceFailed, offerAfterFailure, passiveReturn, passiveSupported } from "./passive-return";

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });
// A candidate that stays up until it is aborted, as the browser's does.
const pending = (signal: AbortSignal) => new Promise<Credential | null>((_, reject) => signal.addEventListener("abort", () => reject(abortError())));

// A page that is never hidden or shown, for the tests that are not about it (bun has no document).
const untouched = { hidden: () => false, onChange: () => () => {} };
const failure = (status: number) => Object.assign(new Error(`failed ${status}`), { status });

function setup(get: (n: number, signal: AbortSignal) => Promise<Credential | null>) {
  const asks: number[] = [], gets: { challenge: string; signal: AbortSignal }[] = [], chosen: [PublicKeyCredential, string][] = [];
  const stop = passiveReturn({
    ask: async () => { asks.push(asks.length); return { challenge: `c${asks.length}`, rpId: "host.example" }; },
    get: (asked, signal) => { gets.push({ challenge: asked.challenge, signal }); return get(gets.length, signal); },
    chosen: async (credential, challenge) => { chosen.push([credential, challenge]); },
    renewMs: 30,
    visibility: untouched,
  });
  return { asks, gets, chosen, stop };
}

describe("passive return", () => {
  test("renews the passive request before the challenge runs out", async () => {
    const t = setup((_, signal) => pending(signal));
    await wait(10);
    expect(t.gets.length).toBe(1);
    expect(t.gets[0]!.challenge).toBe("c1");
    await wait(45);
    expect(t.gets.length).toBe(2);
    expect(t.gets[1]!.challenge).toBe("c2");
    expect(t.gets[0]!.signal.aborted).toBe(true);
    expect(t.gets[1]!.signal.aborted).toBe(false);
    t.stop();
    expect(t.gets[1]!.signal.aborted).toBe(true);
  });

  test("renews on the host's challenge window by default", () => {
    // PASSKEY_WINDOW in src/cloud-host.ts is 5 minutes; the request is asked again inside it.
    expect(PASSIVE_RENEW_MS).toBeLessThan(5 * 60000);
    expect(PASSIVE_RENEW_MS).toBeGreaterThan(0);
  });

  test("stops without an error when cancelled", async () => {
    const t = setup((_, signal) => pending(signal));
    await wait(10);
    t.stop();
    await wait(80);
    expect(t.gets.length).toBe(1);
    expect(t.gets[0]!.signal.aborted).toBe(true);
    expect(t.chosen.length).toBe(0);

    // A dismissed candidate and a null answer end quietly too.
    for (const answer of [() => Promise.reject(Object.assign(new Error("dismissed"), { name: "NotAllowedError" })), () => Promise.resolve(null)]) {
      const u = setup(answer);
      await wait(10);
      u.stop();
      expect(u.chosen.length).toBe(0);
    }
  });

  test("hands the chosen passkey with its challenge", async () => {
    const credential = { id: "cred", type: "public-key" } as unknown as PublicKeyCredential;
    const t = setup(n => n === 2 ? Promise.resolve(credential) : Promise.resolve(null));
    await wait(80);
    expect(t.chosen.length).toBe(1);
    expect(t.chosen[0]![0]).toBe(credential);
    expect(t.chosen[0]![1]).toBe(t.gets[1]!.challenge);
    // Nothing is offered again once one is chosen.
    const gets = t.gets.length;
    await wait(80);
    expect(t.gets.length).toBe(gets);
  });

  test("an ask that fails is tried again at the next renewal", async () => {
    let calls = 0;
    const gets: string[] = [];
    const stop = passiveReturn({
      ask: async () => { if (++calls === 1) throw new Error("offline"); return { challenge: "ok", rpId: "h" }; },
      get: (asked, signal) => { gets.push(asked.challenge); return pending(signal); },
      chosen: async () => {},
      renewMs: 30,
      visibility: untouched,
    });
    await wait(60);
    stop();
    expect(gets).toEqual(["ok"]);
  });

  test("only a browser that says conditionalPassiveGet is offered it", () => {
    expect(passiveSupported({ conditionalPassiveGet: true })).toBe(true);
    expect(passiveSupported({ conditionalPassiveGet: false })).toBe(false);
    expect(passiveSupported({ conditionalGet: true })).toBe(false);
    expect(passiveSupported(undefined)).toBe(false);
  });
});

describe("after a chosen passkey failed", () => {
  test("a 401 says the time ran out once the challenge is as old as the host's window", () => {
    expect(PASSKEY_WINDOW_MS).toBe(5 * 60000);
    const expired = { text: "時間が経ったため、戻れませんでした。もう一度パスキーを選んでください。", error: false };
    expect(PASSIVE_EXPIRED_NOTICE).toBe(expired.text);
    expect(afterChoiceFailed(failure(401), PASSKEY_WINDOW_MS)).toEqual(expired);
    expect(afterChoiceFailed(failure(401), PASSKEY_WINDOW_MS + 60000)).toEqual(expired);
  });

  test("a 401 inside the window names the reasons without settling on one", () => {
    const refused = { text: "この旅行の席に戻れませんでした。この旅行に登録したパスキーを選んでください。席が失効しているときは、オーナーに新しい招待を頼んでください。", error: true };
    expect(PASSIVE_REFUSED_NOTICE).toBe(refused.text);
    expect(afterChoiceFailed(failure(401), 0)).toEqual(refused);
    expect(afterChoiceFailed(failure(401), PASSKEY_WINDOW_MS - 1)).toEqual(refused);
  });

  test("a cancel is told quietly, other failures with their own words", () => {
    expect(afterChoiceFailed(Object.assign(new Error("dismissed"), { name: "NotAllowedError" }), 0)).toEqual({ text: "パスキーの操作を中止しました。", error: false });
    for (const err of [failure(500), failure(429), new TypeError("Failed to fetch")]) {
      expect(afterChoiceFailed(err, 0)).toEqual({ text: err.message, error: true });
      expect(afterChoiceFailed(err, PASSKEY_WINDOW_MS)).toEqual({ text: err.message, error: true });
    }
  });

  for (const [name, err] of [["401", failure(401)], ["500", failure(500)], ["429", failure(429)], ["a network failure", new TypeError("Failed to fetch")], ["NotAllowedError", Object.assign(new Error("dismissed"), { name: "NotAllowedError" })]] as const) {
    test(`offers the candidate again after the notice: ${name}`, () => {
      const done: unknown[] = [];
      offerAfterFailure(err, 0, { say: (text, error) => done.push([text, error]), again: () => done.push("again") });
      const { text, error } = afterChoiceFailed(err, 0);
      expect(done).toEqual([[text, error], "again"]);
    });
  }
});

describe("passive return: the tab comes back to the front", () => {
  const renewMs = 60000;
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  function page(get: (n: number, signal: AbortSignal) => Promise<Credential | null> = (_, signal) => pending(signal)) {
    const page = { time: 1000, hidden: false, listeners: new Set<() => void>(), asks: 0, gets: [] as AbortSignal[], chosen: [] as number[], stop: () => {} };
    page.stop = passiveReturn({
      ask: async () => ({ challenge: `c${++page.asks}`, rpId: "h" }),
      get: (_, signal) => { page.gets.push(signal); return get(page.gets.length, signal); },
      chosen: async (_, __, askedAt) => { page.chosen.push(askedAt); },
      renewMs,
      now: () => page.time,
      visibility: { hidden: () => page.hidden, onChange: fn => { page.listeners.add(fn); return () => page.listeners.delete(fn); } },
    });
    const turn = async (hidden: boolean) => { page.hidden = hidden; for (const fn of page.listeners) fn(); await settle(); };
    return { page, turn };
  }

  test("a challenge older than the renewal is asked again at once, with one timer", async () => {
    const { page: p, turn } = page();
    await settle();
    // A background tab: the clock went on further than the timer, which runs late.
    jest.advanceTimersByTime(renewMs / 2);
    p.time += renewMs;
    await turn(true);
    expect(p.gets.length).toBe(1);
    await turn(false);
    expect(p.gets.length).toBe(2);
    expect(p.gets[0]!.aborted).toBe(true);
    expect(p.gets[1]!.aborted).toBe(false);
    jest.advanceTimersByTime(renewMs - 1); await settle();
    expect(p.gets.length).toBe(2);
    jest.advanceTimersByTime(1); await settle();
    expect(p.gets.length).toBe(3);
    p.stop();
  });

  test("a request that ended without a candidate is asked again", async () => {
    const { page: p, turn } = page((n, signal) => n === 1 ? Promise.reject(Object.assign(new Error("dismissed"), { name: "NotAllowedError" })) : pending(signal));
    await settle();
    await turn(false);
    expect(p.gets.length).toBe(2);
    expect(p.gets[1]!.aborted).toBe(false);
    p.stop();
  });

  test("a candidate still showing with a fresh challenge is left alone", async () => {
    const { page: p, turn } = page();
    await settle();
    p.time += renewMs - 1;
    await turn(false);
    expect(p.asks).toBe(1);
    expect(p.gets[0]!.aborted).toBe(false);
    p.stop();
  });

  test("nothing is offered after stop", async () => {
    const { page: p, turn } = page();
    await settle();
    p.stop();
    p.time += renewMs;
    await turn(false);
    expect(p.asks).toBe(1);
    expect(p.listeners.size).toBe(0);
  });

  test("the chosen passkey comes with the time its challenge was received", async () => {
    const { page: p } = page(() => Promise.resolve({ id: "cred" } as unknown as Credential));
    await settle();
    expect(p.chosen).toEqual([1000]);
    expect(p.listeners.size).toBe(0);
  });
});

describe("passive return: the host refuses the challenge for too many calls", () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  // Asks that fail with `err` the first `times` times, renewed at the default interval.
  function refused(err: Error, times: number) {
    const seen = { asks: 0, gets: 0 };
    const stop = passiveReturn({
      ask: async () => { if (++seen.asks <= times) throw err; return { challenge: "ok", rpId: "h" }; },
      get: (_, signal) => { seen.gets++; return pending(signal); },
      chosen: async () => {},
      visibility: untouched,
    });
    const pass = async (ms: number) => { jest.advanceTimersByTime(ms); await settle(); };
    return { seen, stop, pass };
  }

  test("a 429 is asked again a minute later each time, then renewed as usual", async () => {
    const { seen, stop, pass } = refused(failure(429), 2);
    await settle();
    await pass(RATE_MINUTE_MS - 1);
    expect(seen).toEqual({ asks: 1, gets: 0 });
    await pass(1);
    expect(seen).toEqual({ asks: 2, gets: 0 });
    await pass(RATE_MINUTE_MS);
    expect(seen).toEqual({ asks: 3, gets: 1 });
    // One timer: the next ask is the renewal.
    await pass(PASSIVE_RENEW_MS - 1);
    expect(seen.asks).toBe(3);
    await pass(1);
    expect(seen).toEqual({ asks: 4, gets: 2 });
    stop();
  });

  test("another failure waits for the renewal", async () => {
    const { seen, stop, pass } = refused(failure(500), 1);
    await settle();
    await pass(PASSIVE_RENEW_MS - 1);
    expect(seen.asks).toBe(1);
    await pass(1);
    expect(seen).toEqual({ asks: 2, gets: 1 });
    stop();
  });

  test("a 429 that comes after stop asks nothing more", async () => {
    const { seen, stop, pass } = refused(failure(429), 1);
    stop();
    await settle();
    await pass(PASSIVE_RENEW_MS);
    expect(seen).toEqual({ asks: 1, gets: 0 });
  });
});
