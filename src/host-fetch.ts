// The screen's requests to /v1/* (api() and the photos, src/client.ts). The Web Function takes only a few at once and answers 429
// by itself to the rest, before the function runs (docs/design/web-function-throttle.md). So at most HOST_FETCH_LIMIT are in
// flight, and that 429, told apart by its lambda-web-error-type header, is sent again. Nothing reached the function, so a change
// is not made twice. The Host's own 429 (rate()) has no such header and goes back to the caller.
export const HOST_FETCH_LIMIT = 4;
export const HOST_FETCH_TRIES = 4;
export const HOST_FETCH_WAITS = [500, 1000, 2000];

let flying = 0;
const queue: Array<() => void> = [];
const enter = () => flying < HOST_FETCH_LIMIT ? void flying++ : new Promise<void>(go => queue.push(go));
// The place goes straight to the one waiting longest, so a later request does not get in between.
const leave = () => { const next = queue.shift(); if (next) next(); else flying--; };

export async function hostFetch(url: string, init: RequestInit = {}, io: { fetch: typeof fetch; sleep: (ms: number) => Promise<void> } = { fetch: ((u, i) => fetch(u, i)) as typeof fetch, sleep: ms => new Promise(r => setTimeout(r, ms)) }): Promise<Response> {
  for (let n = 1; ; n++) {
    await enter();
    let res: Response;
    try {
      res = await io.fetch(url, init);
      // The place is held until the body is here, as the function is busy with it until then. A body cut short fails again
      // where the caller reads it.
      await res.clone().arrayBuffer().catch(() => undefined);
    } finally { leave(); }
    if (res.status !== 429 || !res.headers.has("lambda-web-error-type") || n === HOST_FETCH_TRIES) return res;
    await io.sleep(HOST_FETCH_WAITS[n - 1]!);
  }
}
