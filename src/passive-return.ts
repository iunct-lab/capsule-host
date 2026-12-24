// A member who lost the browser's data is offered the passkey as a quiet candidate on the page (WebAuthn Conditional UI, passive mode:
// `mediation: "conditional"` with `uiMode: "passive"`; explainer w3c/webauthn explainers/conditional-ui-without-autofill.md), so
// choosing it brings the seat back without pressing 「パスキーで戻る」. The browser holds one request at a time and a challenge lasts
// the host's PASSKEY_WINDOW (5 minutes, src/cloud-host.ts), so the request is asked again before the challenge runs out.

// The host's PASSKEY_WINDOW, and the request asked again a minute before it ends. Not a setting; change it together with the host's.
export const PASSKEY_WINDOW_MS = 5 * 60000;
export const PASSIVE_RENEW_MS = PASSKEY_WINDOW_MS - 60000;
// The host counts sign-in calls by the clock minute (rate(), src/cloud-store.ts): a minute after a 429, the count has started again.
export const RATE_MINUTE_MS = 60000;

// What the browser says it can do (PublicKeyCredential.getClientCapabilities). A browser without it, or without this key, gets none.
export const passiveSupported = (capabilities: Record<string, boolean> | undefined) => capabilities?.conditionalPassiveGet === true;

// Said when the host refuses the chosen passkey (401). It gives one answer for every refusal, so these name no single reason: the
// time ran out only when the challenge is as old as the host's window. The passkey stays in the OS's list: the same passkey may be
// a seat of another trip.
export const PASSIVE_EXPIRED_NOTICE = "時間が経ったため、戻れませんでした。もう一度パスキーを選んでください。";
export const PASSIVE_REFUSED_NOTICE = "この旅行の席に戻れませんでした。この旅行に登録したパスキーを選んでください。席が失効しているときは、オーナーに新しい招待を頼んでください。";

// What is said after the chosen passkey failed to bring the seat back; `ageMs` is how long ago its challenge was received.
export function afterChoiceFailed(err: unknown, ageMs: number): { text: string; error: boolean } {
  if ((err as { status?: number }).status === 401) return ageMs >= PASSKEY_WINDOW_MS ? { text: PASSIVE_EXPIRED_NOTICE, error: false } : { text: PASSIVE_REFUSED_NOTICE, error: true };
  if ((err as Error).name === "NotAllowedError") return { text: "パスキーの操作を中止しました。", error: false };
  return { text: (err as Error).message, error: true };
}

// Whatever the failure, it is told and then the candidate is offered again.
export function offerAfterFailure(err: unknown, ageMs: number, o: { say: (text: string, error: boolean) => void; again: () => void }): void {
  const { text, error } = afterChoiceFailed(err, ageMs);
  o.say(text, error);
  o.again();
}

type Asked = { challenge: string; rpId: string };

// Whether the page is out of sight, and a call each time that changes.
type Visibility = { hidden: () => boolean; onChange: (fn: () => void) => () => void };
const pageVisibility: Visibility = {
  hidden: () => document.hidden,
  onChange: fn => { document.addEventListener("visibilitychange", fn); return () => document.removeEventListener("visibilitychange", fn); },
};

// Starts offering the candidate; the returned function cancels it. Cancelling, a dismissed candidate (NotAllowedError), an
// AbortError and a null answer end the request quietly. A credential is handed on once, with the challenge it answered and the time
// that challenge was received, and the offering stops: whoever takes it on offers again if it must (`chosen` handles its own
// failures). A background tab's timers run late, so a page brought back to the front asks again at once when its request has ended
// or its challenge is due for renewal.
export function passiveReturn(o: {
  ask: () => Promise<Asked>;
  get: (asked: Asked, signal: AbortSignal) => Promise<Credential | null>;
  chosen: (credential: PublicKeyCredential, challenge: string, askedAt: number) => Promise<void>;
  renewMs?: number;
  now?: () => number;
  visibility?: Visibility;
}): () => void {
  const now = o.now ?? Date.now, visibility = o.visibility ?? pageVisibility, renewMs = o.renewMs ?? PASSIVE_RENEW_MS;
  let stopped = false, current: AbortController | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  // Of the current request: when its challenge came, and whether it ended with no passkey chosen.
  let askedAt: number | undefined, ended = false;
  let unwatch = () => {};
  const stop = () => { stopped = true; clearTimeout(timer); current?.abort(); unwatch(); };
  const attempt = async (mine: AbortController) => {
    let asked: Asked, credential: Credential | null;
    try {
      asked = await o.ask().catch(err => {
        // Refused for too many calls, as right after a chosen passkey's own 429: asked again in the next minute, not at the renewal.
        if (mine === current && !stopped && (err as { status?: number }).status === 429) { clearTimeout(timer); timer = setTimeout(cycle, RATE_MINUTE_MS); }
        throw err;
      });
      if (mine.signal.aborted) return;
      askedAt = now();
      credential = await o.get(asked, mine.signal);
    } catch { if (mine === current) ended = true; return; }
    if (mine.signal.aborted || stopped) return;
    if (!credential) { ended = true; return; }
    stop();
    try { await o.chosen(credential as PublicKeyCredential, asked.challenge, askedAt); } catch { /* chosen reports its own failures */ }
  };
  const cycle = () => {
    if (stopped) return;
    clearTimeout(timer);
    current?.abort();
    const mine = current = new AbortController();
    askedAt = undefined; ended = false;
    void attempt(mine);
    timer = setTimeout(cycle, renewMs);
  };
  unwatch = visibility.onChange(() => { if (!visibility.hidden() && (ended || askedAt !== undefined && now() - askedAt >= renewMs)) cycle(); });
  cycle();
  return stop;
}
