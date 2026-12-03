// A member who lost the browser's data is offered the passkey as a quiet candidate on the page (WebAuthn Conditional UI, passive mode:
// `mediation: "conditional"` with `uiMode: "passive"`; explainer w3c/webauthn explainers/conditional-ui-without-autofill.md), so
// choosing it brings the seat back without pressing 「パスキーで戻る」. The browser holds one request at a time and a challenge lasts
// the host's PASSKEY_WINDOW (5 minutes, src/cloud-host.ts), so the request is asked again before the challenge runs out.

// The host's PASSKEY_WINDOW is 5 minutes: asked again a minute before. Not a setting; change it together with the host's.
export const PASSIVE_RENEW_MS = 4 * 60000;

// What the browser says it can do (PublicKeyCredential.getClientCapabilities). A browser without it, or without this key, gets none.
export const passiveSupported = (capabilities: Record<string, boolean> | undefined) => capabilities?.conditionalPassiveGet === true;

// Said when the passkey chosen from the candidate is not one of this trip's seats. The passkey stays in the OS's list: the same
// passkey may be a seat of another trip.
export const UNKNOWN_PASSKEY_NOTICE = "この旅行に登録したパスキーではありません。この旅行に登録したパスキーを選んでください。";

type Asked = { challenge: string; rpId: string };

// Starts offering the candidate; the returned function cancels it. Cancelling, a dismissed candidate (NotAllowedError), an
// AbortError and a null answer end the request quietly. A credential is handed on once, with the challenge it answered, and the
// offering stops: whoever takes it on offers again if it must (`chosen` handles its own failures).
export function passiveReturn(o: {
  ask: () => Promise<Asked>;
  get: (asked: Asked, signal: AbortSignal) => Promise<Credential | null>;
  chosen: (credential: PublicKeyCredential, challenge: string) => Promise<void>;
  renewMs?: number;
}): () => void {
  let stopped = false, current: AbortController | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => { stopped = true; clearTimeout(timer); current?.abort(); };
  const attempt = async (mine: AbortController) => {
    let asked: Asked, credential: Credential | null;
    try {
      asked = await o.ask();
      if (mine.signal.aborted) return;
      credential = await o.get(asked, mine.signal);
    } catch { return; }
    if (mine.signal.aborted || stopped || !credential) return;
    stop();
    try { await o.chosen(credential as PublicKeyCredential, asked.challenge); } catch { /* chosen reports its own failures */ }
  };
  const cycle = () => {
    if (stopped) return;
    current?.abort();
    const mine = current = new AbortController();
    void attempt(mine);
    timer = setTimeout(cycle, o.renewMs ?? PASSIVE_RENEW_MS);
  };
  cycle();
  return stop;
}
