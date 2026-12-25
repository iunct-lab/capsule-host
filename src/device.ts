// Display-only hint for the owner's member list. User-Agent is self-reported and never used for authorization.
export function deviceLabel(ua: string | null) {
  if (!ua) return "不明な端末";
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Macintosh/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "不明な端末";
  const browser = /Line\//.test(ua) ? "LINE内ブラウザ" : /Edg\//.test(ua) ? "Edge" : /Firefox\/|FxiOS\//.test(ua) ? "Firefox" : /Chrome\/|CriOS\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "";
  return browser ? `${os} · ${browser}` : os;
}
export const CLAIM_WINDOW = 3 * 86400000;
// Whether the page can offer to put the trip on the home screen: the browser has Web Install (navigator.install, Chrome 158 and later) and this page is not already the installed app.
export function canInstall(nav: { install?: unknown }, standalone: boolean) { return typeof nav.install === "function" && !standalone; }
// Whether the page links the trip's manifest, which lets the browser's own menu install it, navigator.install or not. Not as the installed app,
// and not in Safari (the browser with navigator.standalone): its home-screen app has its own storage, without the seat's key.
export function canLinkManifest(nav: object, standalone: boolean) { return !standalone && !("standalone" in nav); }
