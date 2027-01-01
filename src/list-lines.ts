// What a screen saw of one line of the 準備 list or the 費用メモ: the words the host compares when that line is saved or removed
// (`was`, src/trip-kit.ts applyShared). In a sealed capsule they are the ciphertext as the host keeps it. Runs in both.
export function lineOf(list: "checklist" | "budget", row: { title: string; amount?: number | string; description?: string }): string[] {
  return list === "checklist" ? [row.title] : [row.title, String(row.amount), row.description!];
}

// A line of the edit form, and the same as read from the trip: the plain words with what the host keeps of them (`was`).
export type Row = { id: string; title: string; amount?: number; description?: string };
export type Listed = Row & { was: string[] };
// A line another member changed or removed meanwhile, in a way this screen's save would have overwritten. `changed`: both
// changed it; `gone`: they removed what was changed here; `kept`: they changed what was removed here. `theirs`: as it is now.
export type Clash = { id: string; kind: "changed" | "gone" | "kept"; theirs?: Row };

const words = (r: Row) => [r.title, r.amount, r.description ?? ""];
// What a one-line input holds of a value: it drops line breaks, and the save trims. An untouched line must not read as changed.
const shown = (v: unknown) => typeof v === "string" ? v.replace(/[\r\n]/g, "").trim() : v;
const equal = (a: unknown[], b: unknown[]) => a.every((v, i) => v === b[i]);
const typed = (a: Row, b: Row) => equal(words(a).map(shown), words(b).map(shown));
const row = ({ was, ...r }: Listed): Row => r;

// The lines to save: those changed or added (`put`) and removed, each with what was seen of it when the form opened.
export function lineChanges(base: Listed[], rows: Row[]): { put: Array<Row & { was?: string[] }>; remove: Array<{ id: string; was: string[] }> } {
  const opened = new Map(base.map(b => [b.id, b])), kept = new Set(rows.map(r => r.id));
  return {
    put: rows.flatMap(r => { const b = opened.get(r.id); return !b ? [r] : typed(b, r) ? [] : [{ ...r, was: b.was }]; }),
    remove: base.filter(b => !kept.has(b.id)).map(({ id, was }) => ({ id, was })),
  };
}

// The form after the trip was read again: what was typed here laid over the latest lines, and the base to save against next.
// Compared as plain words, not as ciphertext: a replaced trip key changes every ciphertext. `was` moves to the latest only for a
// line that is as it was when the form opened, or whose present words the screen then shows (in the input, or told as a clash).
export function mergeLines(base: Listed[], rows: Row[], latest: Listed[]) {
  const opened = new Map(base.map(b => [b.id, b])), mine = new Map(rows.map(r => [r.id, r]));
  const out = { base: [] as Listed[], rows: [] as Row[], clashes: [] as Clash[] };
  // In the trip's order, the lines it does not hold after them: the order the next save leaves.
  for (const t of latest) {
    const b = opened.get(t.id), m = mine.get(t.id), same = b && equal(words(b), words(t));
    if (!m && b) {   // Removed here.
      if (!same) { out.rows.push(row(t)); out.clashes.push({ id: t.id, kind: "kept", theirs: row(t) }); }
      out.base.push(t); continue;
    }
    out.base.push(t);
    if (!m || b && typed(b, m)) { out.rows.push(row(t)); continue; }   // Added by them, or not touched here.
    out.rows.push(m);
    if (!same && !typed(m, t)) out.clashes.push({ id: t.id, kind: "changed", theirs: row(t) });
  }
  const held = new Set(latest.map(t => t.id));
  for (const m of rows) {
    const b = opened.get(m.id);
    if (held.has(m.id) || b && typed(b, m)) continue;   // Placed above, or removed by them and not touched here.
    out.rows.push(m);
    if (b) out.clashes.push({ id: m.id, kind: "gone" });
  }
  return out;
}
