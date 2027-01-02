import { describe, expect, test } from "bun:test";
import { SHELL_WAIT, shellAnswer, shellKey, type ShellIo } from "./shell";

const origin = "https://host.example";
const request = new Request(`${origin}/app.js`);
// Cache Storage as the browser keeps it: the body is read to its end before the entry changes, so a cut body leaves the old one.
function io(fetch: ShellIo["fetch"], kept: Record<string, string> = {}, wait = 30) {
  const entries = new Map(Object.entries(kept).map(([key, body]) => [key, new Response(body)]));
  const writes: Promise<unknown>[] = [];
  const cache: ShellIo["cache"] = async () => ({
    match: async key => entries.get(key)?.clone(),
    put: async (key, response) => { entries.set(key, new Response(await response.arrayBuffer(), response)); },
  });
  return {
    io: { fetch, cache, wait, keep: (write: Promise<unknown>) => { writes.push(write); } } satisfies ShellIo,
    kept: async (key: string) => { await Promise.all(writes); return entries.get(key)?.clone(); },
  };
}
const unreachable = () => Promise.reject(new TypeError("Failed to fetch"));
// Headers never come: only the abort ends it, as a real fetch does.
const silent: ShellIo["fetch"] = (_, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));

describe("shellAnswer", () => {
  test("the host comes first, and its answer replaces the kept copy", async () => {
    const t = io(async () => new Response("new"), { "/app.js": "old" });
    expect(await (await shellAnswer(request, "/app.js", t.io)).text()).toBe("new");
    expect(await (await t.kept("/app.js"))!.text()).toBe("new");
  });
  test("the kept copy does not carry the URL it was fetched from", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("page", { headers: { "Content-Security-Policy": "default-src 'self'" } }) });
    try {
      const t = io((asked, init) => fetch(asked, init));
      let put: Response | undefined;
      const cache = await t.io.cache();
      await shellAnswer(new Request(`${server.url}c/${"a".repeat(32)}`), "/", { ...t.io, cache: async () => ({ ...cache, put: (key, response) => cache.put(key, put = response) }) });
      await t.kept("/");
      expect(put!.url).toBe("");
      expect(put!.headers.get("Content-Security-Policy")).toBe("default-src 'self'");
    } finally { await server.stop(true); }
  });
  test("a failed fetch gives the kept copy", async () => {
    const t = io(unreachable, { "/app.js": "old" });
    expect(await (await shellAnswer(request, "/app.js", t.io)).text()).toBe("old");
  });
  test("no headers within the wait gives the kept copy", async () => {
    expect(SHELL_WAIT).toBe(5000);
    const t = io(silent, { "/app.js": "old" });
    expect(await (await shellAnswer(request, "/app.js", t.io)).text()).toBe("old");
  });
  test("a body slower than the wait is not cut once the headers are in", async () => {
    const t = io(async (_, init) => new Response(new ReadableStream({
      start(c) {
        const done = setTimeout(() => { c.enqueue(new TextEncoder().encode("slow")); c.close(); }, 90);
        init.signal.addEventListener("abort", () => { clearTimeout(done); c.error(new DOMException("aborted", "AbortError")); });
      },
    })), { "/app.js": "old" });
    expect(await (await shellAnswer(request, "/app.js", t.io)).text()).toBe("slow");
    expect(await (await t.kept("/app.js"))!.text()).toBe("slow");
  });
  test("a 500 or a 404 is passed on as it is and leaves the kept copy", async () => {
    for (const status of [500, 404]) {
      const t = io(async () => new Response("no", { status }), { "/app.js": "old" });
      expect((await shellAnswer(request, "/app.js", t.io)).status).toBe(status);
      expect(await (await t.kept("/app.js"))!.text()).toBe("old");
    }
  });
  test("a redirected answer is not kept", async () => {
    const t = io(async () => Object.defineProperty(new Response("elsewhere"), "redirected", { value: true }), { "/app.js": "old" });
    await shellAnswer(request, "/app.js", t.io);
    expect(await (await t.kept("/app.js"))!.text()).toBe("old");
  });
  test("a body cut on the way leaves the kept copy", async () => {
    const t = io(async () => new Response(new ReadableStream({ pull(c) { c.error(new TypeError("cut")); } })), { "/app.js": "old" });
    await shellAnswer(request, "/app.js", t.io);
    expect(await (await t.kept("/app.js"))!.text()).toBe("old");
  });
  test("with no kept copy the failure stays a failure", async () => {
    await expect(shellAnswer(request, "/app.js", io(unreachable).io)).rejects.toThrow("Failed to fetch");
    await expect(shellAnswer(request, "/app.js", io(silent).io)).rejects.toThrow("aborted");
  });
});

describe("shellKey", () => {
  const key = (path: string, method = "GET", navigate = false) => shellKey(new URL(path, origin), origin, method, navigate);
  test("the page files alone, and one key for every trip", () => {
    for (const path of ["/c/00000000000000000000000000000000", "/c/ffffffffffffffffffffffffffffffff", "/"]) expect(key(path, "GET", true)).toBe("/");
    expect(key("/app.js")).toBe("/app.js");
    expect(key("/app.css")).toBe("/app.css");
  });
  test("nothing of the API, the map, another method or another origin", () => {
    for (const path of ["/v1/c/00000000000000000000000000000000", "/v1/account", "/map/regions.json", "/map/world.pmtiles", "/map.js", "/sw.js", "/icon.svg"]) {
      expect(key(path)).toBeUndefined();
      expect(key(path, "GET", true)).toBeUndefined();
    }
    expect(key("/")).toBeUndefined();
    expect(key("/app.js", "POST")).toBeUndefined();
    expect(key("/c/00000000000000000000000000000000", "POST", true)).toBeUndefined();
    expect(key("https://other.example/app.js")).toBeUndefined();
  });
});
