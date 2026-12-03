// Cross-Device Fallback URL (WebAuthn extension). A PC that presses 「パスキーで戻る」 and picks a phone with none of this trip's
// passkeys gives that phone a place to go: a fixed page of this origin that says what to do next.
// Names, as the explainer (w3c/webauthn explainers/cross-device-fallback-url.md), the spec PR (w3c/webauthn #2380) and WebKit
// (WebKit/WebKit #77803, Safari Technology Preview 257) write them:
//   input         get({ publicKey: { extensions: { crossDeviceFallbackUrl: "<https URL of the RP ID's domain>" } } })
//   capability    getClientCapabilities()["extension:crossDeviceFallbackUrl"] === true
//   PC-side error a DOMException named "WebAuthnOperationException" whose operationError is "cross-device-fallback"
export const FALLBACK_EXTENSION = "crossDeviceFallbackUrl";
export const FALLBACK_CAPABILITY = `extension:${FALLBACK_EXTENSION}`;
export const FALLBACK_ERROR_NAME = "WebAuthnOperationException";
export const FALLBACK_ERROR_CODE = "cross-device-fallback";

// The page the phone opens. Fixed: it names no trip, no seat and no link secret, so what the OS hands the phone carries none.
export const FALLBACK_PATH = "/?passkey=elsewhere";

export const FALLBACK_NOTICE = "スマホに、この旅行のパスキーがありませんでした。スマホで開いた案内に沿って、届いた招待リンクをスマホで開いてください。";

// The extension input for a browser that says it supports it; none for one that does not (or cannot say).
export function fallbackExtension(capabilities: Record<string, boolean> | undefined, origin: string): { crossDeviceFallbackUrl?: string } {
  return capabilities?.[FALLBACK_CAPABILITY] === true ? { [FALLBACK_EXTENSION]: `${origin}${FALLBACK_PATH}` } : {};
}

// The refusal the PC gets when the phone had no passkey and its user took the fallback URL.
export function isFallbackError(err: unknown): boolean {
  const e = err as { name?: unknown; operationError?: unknown } | null;
  return e?.name === FALLBACK_ERROR_NAME && e.operationError === FALLBACK_ERROR_CODE;
}

// A browser that takes the extension refuses, before it asks anyone, a URL it will not hand to a phone (WebKit: one that is not
// https, as a local host's, with SecurityError). The check is then asked again without the extension, as before it existed.
export function refusedFallbackUrl(err: unknown, sent: { crossDeviceFallbackUrl?: string }): boolean {
  return sent.crossDeviceFallbackUrl !== undefined && (err as { name?: unknown } | null)?.name === "SecurityError";
}

// The top path without a trip: the one place the fixed page is drawn instead of the creator's top page.
export function isFallbackPage(loc: { pathname: string; search: string }): boolean {
  return loc.pathname === "/" && new URLSearchParams(loc.search).get("passkey") === "elsewhere";
}

export function fallbackScreen(): string {
  return `<main class="empty"><h1>この端末には、この旅行のパスキーがありません</h1><p>パソコンからパスキーで戻ろうとして、この端末が選ばれました。この端末には、その旅行に登録したパスキーがありません。</p><p>旅行のメンバーから届いた招待リンクがあれば、この端末でそのリンクを開いてください。参加するとこの端末で旅行を開けます。</p><p>招待リンクが無いときは、旅行のオーナーに新しい招待を頼んでください。</p></main>`;
}
