import { describe, expect, test } from "bun:test";
import { HOST_FETCH_LIMIT, HOST_FETCH_TRIES, HOST_FETCH_WAITS, hostFetch } from "./host-fetch";

const throttled = () => new Response("", { status: 429, headers: { "lambda-web-error-type": "Platform.EndpointMaxEnvThrottle" } });
const ok = () => new Response("ok");
const tick = () => new Promise<void>(r => setTimeout(r, 0));
// An io whose sleep does not wait, so only what the fake fetch answers decides the run.
const io = (answer: (url: string, init: RequestInit) => Promise<Response>, sleep: (ms: number) => Promise<void> = async () => {}) =>
  ({ fetch: ((url: string, init: RequestInit) => answer(url, init)) as typeof fetch, sleep });

describe("hostFetch", () => {
  test("30 requests started at once all end 200, at most 4 in flight, though the edge refuses the fifth and each one's first try", async () => {
    let flying = 0, most = 0;
    const tried = new Set<string>();
    const fake = io(async url => {
      const first = !tried.has(url); tried.add(url);
      most = Math.max(most, ++flying);
      const full = flying > 4;
      await tick();
      flying--;
      return full || first ? throttled() : ok();
    });
    const answers = await Promise.all(Array.from({ length: 30 }, (_, i) => hostFetch(`/v1/c/x/${i}`, {}, fake)));
    expect(answers.map(r => r.status)).toEqual(Array(30).fill(200));
    expect(await answers[0]!.text()).toBe("ok");
    expect(most).toBe(4);
    expect(HOST_FETCH_LIMIT).toBe(4);
  });

  test("the Host's own 429 (no lambda-web-error-type) is returned as it is, sent once", async () => {
    let calls = 0;
    const res = await hostFetch("/v1/account", {}, io(async () => { calls++; return Response.json({ error: "多すぎます" }, { status: 429 }); }));
    expect(calls).toBe(1);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "多すぎます" });
  });

  test("another status with lambda-web-error-type is not sent again: the function may have run", async () => {
    let calls = 0;
    const res = await hostFetch("/v1/c/x", { method: "POST" }, io(async () => { calls++; return new Response("", { status: 502, headers: { "lambda-web-error-type": "Runtime.ExitError" } }); }));
    expect(calls).toBe(1);
    expect(res.status).toBe(502);
  });

  test("a 429 that goes on is tried 4 times, waiting 500, 1000 and 2000 ms, and then returned", async () => {
    let calls = 0;
    const waits: number[] = [];
    const res = await hostFetch("/v1/account", {}, io(async () => { calls++; return throttled(); }, async ms => { waits.push(ms); }));
    expect(res.status).toBe(429);
    expect(calls).toBe(4);
    expect(waits).toEqual([500, 1000, 2000]);
    expect([HOST_FETCH_TRIES, HOST_FETCH_WAITS]).toEqual([4, [500, 1000, 2000]]);
  });

  test("a POST is sent again with the same method and body", async () => {
    const sent: Array<[string | undefined, unknown]> = [];
    const res = await hostFetch("/v1/c/x/sessions", { method: "POST", body: '{"a":1}' }, io(async (_, init) => { sent.push([init.method, init.body]); return sent.length < 2 ? throttled() : ok(); }));
    expect(res.status).toBe(200);
    expect(sent).toEqual([["POST", '{"a":1}'], ["POST", '{"a":1}']]);
  });

  test("a request waiting to be sent again holds no place in the queue", async () => {
    const wakes: Array<() => void> = [];
    let refuse = true;
    const fake = io(async () => refuse ? throttled() : ok(), () => new Promise<void>(r => wakes.push(r)));
    const early = Array.from({ length: 4 }, () => hostFetch("/v1/account", {}, fake));
    while (wakes.length < 4) await tick();
    refuse = false;
    expect((await hostFetch("/v1/account", {}, fake)).status).toBe(200);
    for (const wake of wakes) wake();
    expect((await Promise.all(early)).map(r => r.status)).toEqual([200, 200, 200, 200]);
  });

  test("a place is held until the body has arrived, not only the headers", async () => {
    const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
    const fake = io(async () => new Response(new ReadableStream<Uint8Array>({ start: c => { bodies.push(c); } })));
    const all = Array.from({ length: 5 }, () => hostFetch("/v1/c/x/media/p/display", {}, fake));
    await tick();
    expect(bodies.length).toBe(4);
    bodies[0]!.close();
    await all[0];
    await tick();
    expect(bodies.length).toBe(5);
    for (const body of bodies.slice(1)) body.close();
    await Promise.all(all);
  });

  test("a body cut short fails where it is read, and gives its place back", async () => {
    const fake = io(async () => new Response(new ReadableStream<Uint8Array>({ start: c => { c.error(new Error("cut")); } })));
    for (let i = 0; i < 5; i++) {
      const res = await hostFetch("/v1/account", {}, fake);
      await expect(res.text()).rejects.toThrow("cut");
    }
  });

  test("a fetch that throws rejects with that error and gives its place back", async () => {
    const broken = io(async () => { throw new TypeError("offline"); });
    const failed = await Promise.allSettled(Array.from({ length: 4 }, () => hostFetch("/v1/account", {}, broken)));
    expect(failed.map(f => f.status === "rejected" && (f.reason as Error).message)).toEqual(Array(4).fill("offline"));
    expect((await hostFetch("/v1/account", {}, io(async () => ok()))).status).toBe(200);
  });
});
