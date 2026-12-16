// The reading side of the stats log group (#1333): `aws/stats.ts` gets the group's messages and prints one table with `report`.
// Each message is one day's DayStats (src/log-stats.ts) that the Stats function wrote. A day written twice keeps the later message;
// a day with no message reads as 集計なし. Only DayStats' fields are printed: any other key in a message is never shown.
import type { Classes, DayStats } from "./log-stats";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function latestPerDay(messages: string[]): Map<string, DayStats> {
  const out = new Map<string, DayStats>();
  for (const message of messages) {
    let line: unknown;
    try { line = JSON.parse(message); } catch { continue; }
    if (!isRecord(line) || line.v !== 1 || typeof line.day !== "string" || !DAY.test(line.day)) continue;
    if (typeof line.requests !== "number" || !isRecord(line.status)) continue;
    out.set(line.day, line as unknown as DayStats);
  }
  return out;
}

const total = (c: Classes) => c["2xx"] + c["3xx"] + c["4xx"] + c["5xx"] + c.other;
const classes = (c: Classes) => `2xx ${c["2xx"]} / 3xx ${c["3xx"]} / 4xx ${c["4xx"]} / 5xx ${c["5xx"]} / other ${c.other}`;
// Bigger counts first; equal counts in name order, so the same input always prints the same table.
const byCount = <T>(entries: Array<[string, T]>, count: (v: T) => number) =>
  entries.sort((a, b) => count(b[1]) - count(a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

// The days `aws/stats.ts` prints: the last `list` days (ending yesterday, UTC), and today after them only when the stats group already
// holds today's line (verify counts today; a day without its line is not shown, as it is written the day after).
export function daysToPrint(stats: Map<string, DayStats>, list: string[], today: string): string[] {
  return stats.has(today) ? [...list, today] : list;
}

// One block per day in `days` (given in the order to print). A day with no stats is one line.
export function report(stats: Map<string, DayStats>, days: string[]): string[] {
  const lines: string[] = [];
  for (const day of days) {
    const s = stats.get(day);
    if (!s) { lines.push(`${day}: 集計なし`); continue; }
    lines.push(`${day}: 要求 ${s.requests} 件（${classes(s.status)}）`);
    for (const [name, c] of byCount(Object.entries(s.actions ?? {}), total)) lines.push(`  ${name}: ${total(c)} 件（${classes(c)}）`);
    const refused = byCount(Object.entries(s.refused ?? {}), n => n);
    lines.push(`  拒否: ${refused.length ? refused.map(([reason, n]) => `${reason} ${n}`).join(", ") : "なし"}`);
    lines.push(`  失敗: errors ${s.errors} / sweepFailed ${s.sweepFailed} / assistFailed ${s.assistFailed}`);
    lines.push(`  時間: ${s.ms ? `p50 ${s.ms.p50} ms / p95 ${s.ms.p95} ms` : "なし"}`);
  }
  return lines;
}
