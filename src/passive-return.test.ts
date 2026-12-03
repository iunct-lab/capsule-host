import { describe, expect, test } from "bun:test";
import { PASSIVE_RENEW_MS, UNKNOWN_PASSKEY_NOTICE, passiveReturn, passiveSupported } from "./passive-return";

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });
// A candidate that stays up until it is aborted, as the browser's does.
const pending = (signal: AbortSignal) => new Promise<Credential | null>((_, reject) => signal.addEventListener("abort", () => reject(abortError())));

function setup(get: (n: number, signal: AbortSignal) => Promise<Credential | null>) {
  const asks: number[] = [], gets: { challenge: string; signal: AbortSignal }[] = [], chosen: [PublicKeyCredential, string][] = [];
  const stop = passiveReturn({
    ask: async () => { asks.push(asks.length); return { challenge: `c${asks.length}`, rpId: "host.example" }; },
    get: (asked, signal) => { gets.push({ challenge: asked.challenge, signal }); return get(gets.length, signal); },
    chosen: async (credential, challenge) => { chosen.push([credential, challenge]); },
    renewMs: 30,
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

  test("the unknown-passkey notice asks for this trip's passkey", () => {
    expect(UNKNOWN_PASSKEY_NOTICE).toBe("この旅行に登録したパスキーではありません。この旅行に登録したパスキーを選んでください。");
  });
});
