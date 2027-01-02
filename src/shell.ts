// The page's files as this browser keeps them, for when the host cannot be reached (src/sw.ts). Apart from the worker so that
// it can be tested: the worker is registered as a classic script and must export nothing.
export const SHELL = "shell";
export const SHELL_WAIT = 5000;

// The name a request is kept under, or nothing for one the worker leaves alone (the API, the map, another origin). Every trip's
// page is the same file, kept as "/", so no trip's ID is a name in the cache.
export function shellKey(url: URL, origin: string, method: string, navigate: boolean): string | undefined {
  if (method !== "GET" || url.origin !== origin) return;
  if (navigate && (url.pathname === "/" || /^\/c\/[a-f0-9]{32}$/.test(url.pathname))) return "/";
  if (url.pathname === "/app.js" || url.pathname === "/app.css") return url.pathname;
}

export type ShellIo = {
  fetch: (request: Request, init: { signal: AbortSignal }) => Promise<Response>;
  cache: () => Promise<{ match(key: string): Promise<Response | undefined>; put(key: string, response: Response): Promise<void> }>;
  wait: number;
  keep: (write: Promise<unknown>) => void;
};

// The host first, so that a deploy shows on the next open; the kept copy only when the host is out of reach or has not begun to
// answer within the wait. The clock stops at the headers: a slow body is not cut.
export async function shellAnswer(request: Request, key: string, io: ShellIo): Promise<Response> {
  const abort = new AbortController(), timer = setTimeout(() => abort.abort(), io.wait);
  try {
    const response = await io.fetch(request, { signal: abort.signal });
    clearTimeout(timer);
    if (response.ok && !response.redirected) {
      // Made anew: a fetched answer carries its URL into the cache, and a trip's page would leave the trip's ID there.
      const fetched = response.clone(), copy = new Response(fetched.body, fetched);
      // A body cut on the way rejects the put, which leaves the copy kept before.
      io.keep(io.cache().then(cache => cache.put(key, copy)).catch(() => undefined));
    }
    return response;
  } catch (err) {
    clearTimeout(timer);
    const kept = await (await io.cache()).match(key);
    if (kept) return kept;
    throw err;
  }
}
