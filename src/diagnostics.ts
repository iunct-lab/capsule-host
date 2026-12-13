// What the page keeps when something fails, so the reader can copy a short diagnosis and send it themselves (the page never sends it).
// Nothing from the trip goes in: a code is one of CODES (plus the HTTP status of a response), and the time is cut to the minute.
// The list lives in sessionStorage under one key, so it is kept until the tab closes.

export const CODES = ["key-open-failed", "key-keep-failed", "passkey-failed", "rekey-failed", "photo-upload-failed", "load-failed", "uncaught-error", "uncaught-rejection"] as const;
export type Code = (typeof CODES)[number];

// Not a setting: the number the PBI's decision log fixed.
export const KEPT = 20;
const KEY = "diagnostics";
export type Entry = { at: number; code: string };

// A code from the list, optionally with a response status (100 to 599). Anything else under the key is not shown.
const CODE = new RegExp(`^(${CODES.join("|")})(-[1-5]\\d\\d)?$`);
const minute = (now: number) => Math.floor(now / 60000) * 60000;

// Writes one entry. `err` is read for its HTTP status only: never its message, name or stack, which can carry trip text.
// The same code as the last entry is not added again, so a reload that keeps failing does not fill the list with one line.
// A store that throws (private browsing) keeps nothing.
export function record(store: Pick<Storage, "getItem" | "setItem">, code: Code, err?: unknown, now = Date.now()) {
  const status = (err as { status?: unknown } | null | undefined)?.status;
  const full = typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? `${code}-${status}` : code;
  try {
    const list = entries(store);
    if (list.length > 0 && list[list.length - 1]!.code === full) return;
    store.setItem(KEY, JSON.stringify([...list, { at: minute(now), code: full }].slice(-KEPT)));
  } catch { /* private browsing or a full store: nothing is kept */ }
}

// What was kept, oldest first. Anything else under the key (a code outside CODES, a broken value) is dropped.
export function entries(store: Pick<Storage, "getItem">): Entry[] {
  try {
    const raw: unknown = JSON.parse(store.getItem(KEY) ?? "null");
    if (!Array.isArray(raw)) return [];
    const out: Entry[] = [];
    for (const e of raw as Partial<Entry>[]) {
      if (typeof e?.at === "number" && Number.isFinite(e.at) && typeof e.code === "string" && CODE.test(e.code)) out.push({ at: e.at, code: e.code });
    }
    return out;
  } catch { return []; }
}

// The text the reader copies. `version` is the page's build hash (its first 7 characters are shown); `browser` is deviceLabel(navigator.userAgent).
export function diagnosis(list: Entry[], version: string, browser: string): string {
  const head = ["旅のカプセル 診断", `画面の版: ${version.slice(0, 7)}`, `ブラウザ: ${browser}`];
  if (list.length === 0) return [...head, "記録: なし"].join("\n");
  return [...head, `記録（直近 ${KEPT} 件まで。タブを閉じると消えます）:`, ...list.map(e => `${stamp(e.at)} ${e.code}`)].join("\n");
}

const two = (n: number) => String(n).padStart(2, "0");
// Local time to the minute, as MM/DD HH:mm.
const stamp = (at: number) => {
  const d = new Date(at);
  return `${two(d.getMonth() + 1)}/${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};
