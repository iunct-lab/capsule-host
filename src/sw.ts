// The service worker (/sw.js): it answers for the page's three files alone (src/shell.ts). /v1/ and /map/ go to the network as
// they would without it.
import { SHELL, SHELL_WAIT, shellAnswer, shellKey } from "./shell";

// The parts of a service worker's scope used here; the project's types are a page's ("DOM" in tsconfig.json).
type Extendable = Event & { waitUntil(done: Promise<unknown>): void };
type Asked = Extendable & { request: Request; respondWith(response: Promise<Response>): void };
const worker = self as unknown as {
  location: Location;
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void> };
  addEventListener(type: "install" | "activate", listener: (event: Extendable) => void): void;
  addEventListener(type: "fetch", listener: (event: Asked) => void): void;
};

worker.addEventListener("install", event => event.waitUntil(caches.open(SHELL).then(cache => cache.addAll(["/", "/app.js", "/app.css"])).then(() => worker.skipWaiting())));
worker.addEventListener("activate", event => event.waitUntil(worker.clients.claim()));
worker.addEventListener("fetch", event => {
  const { request } = event;
  const key = shellKey(new URL(request.url), worker.location.origin, request.method, request.mode === "navigate");
  if (key) event.respondWith(shellAnswer(request, key, { fetch: (asked, init) => fetch(asked, init), cache: () => caches.open(SHELL), wait: SHELL_WAIT, keep: write => event.waitUntil(write) }));
});
