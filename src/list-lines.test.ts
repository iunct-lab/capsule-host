import { expect, test } from "bun:test";
import { lineChanges, mergeLines, type Listed, type Row } from "./list-lines";

// A line as read: the plain words, and what the host keeps of them (`was`). `sealed` stands for the trip key's generation.
const read = (row: Row, sealed = "v1"): Listed => ({ ...row, was: [`${sealed}:${row.title}`] });
const plain = (rows: Listed[]): Row[] => rows.map(({ was, ...row }) => row);
const base = [read({ id: "a", title: "傘" }), read({ id: "b", title: "充電器" })];

test("lineChanges: only the lines changed, added and removed are sent, each with what was seen of it", () => {
  expect(lineChanges(base, plain(base))).toEqual({ put: [], remove: [] });
  expect(lineChanges(base, [{ id: "a", title: "レインコート" }, { id: "c", title: "地図" }]))
    .toEqual({ put: [{ id: "a", title: "レインコート", was: ["v1:傘"] }, { id: "c", title: "地図" }], remove: [{ id: "b", was: ["v1:充電器"] }] });
  const budget = [read({ id: "s", title: "宿", amount: 24000, description: "2 泊" })];
  expect(lineChanges(budget, [{ id: "s", title: "宿", amount: 26000, description: "2 泊" }]).put).toEqual([{ id: "s", title: "宿", amount: 26000, description: "2 泊", was: ["v1:宿"] }]);
  expect(lineChanges(budget, [{ id: "s", title: "宿", amount: 24000, description: "3 泊" }]).put.map(r => r.description)).toEqual(["3 泊"]);
});

test("lineChanges: a value a one-line input cannot hold as it is (a line break, space at an end) is no change", () => {
  const kept = [read({ id: "s", title: "宿 ", amount: 1, description: "1 行目\r\n2 行目" })];
  expect(lineChanges(kept, [{ id: "s", title: "宿", amount: 1, description: "1 行目2 行目" }])).toEqual({ put: [], remove: [] });
});

test("mergeLines: a line this screen did not touch follows the trip: changed, removed and added", () => {
  const latest = [read({ id: "a", title: "レインコート" }, "v2"), read({ id: "c", title: "地図" }, "v2")];
  expect(mergeLines(base, plain(base), latest)).toEqual({ base: latest, rows: plain(latest), clashes: [] });
});

test("mergeLines: a line only this screen changed keeps what was typed, against the latest ciphertext", () => {
  const mine = [{ id: "a", title: "レインコート" }, base[1]!], latest = [read({ id: "a", title: "傘" }, "v2"), read({ id: "b", title: "電池" }, "v2")];
  const merged = mergeLines(base, plain(mine as Listed[]), latest);
  expect(merged.clashes).toEqual([]);
  expect(merged.rows).toEqual([{ id: "a", title: "レインコート" }, { id: "b", title: "電池" }]);
  expect(lineChanges(merged.base, merged.rows)).toEqual({ put: [{ id: "a", title: "レインコート", was: ["v2:傘"] }], remove: [] });
});

test("mergeLines: a line both changed keeps what was typed and is told as a clash", () => {
  const latest = [read({ id: "a", title: "レインコート" }, "v2"), base[1]!];
  const merged = mergeLines(base, [{ id: "a", title: "長靴" }, { id: "b", title: "充電器" }], latest);
  expect(merged.clashes).toEqual([{ id: "a", kind: "changed", theirs: { id: "a", title: "レインコート" } }]);
  expect(merged.rows[0]).toEqual({ id: "a", title: "長靴" });
  expect(merged.base[0]!.was).toEqual(["v2:レインコート"]);
});

test("mergeLines: a budget line changed only in its description by both is a clash", () => {
  const kept = [read({ id: "s", title: "宿", amount: 1, description: "2 泊" })];
  const merged = mergeLines(kept, [{ id: "s", title: "宿", amount: 1, description: "3 泊" }], [read({ id: "s", title: "宿", amount: 1, description: "4 泊" }, "v2")]);
  expect(merged.clashes.map(c => c.kind)).toEqual(["changed"]);
});

test("mergeLines: both making the same change is no clash", () => {
  const latest = [read({ id: "a", title: "レインコート" }, "v2")];
  const merged = mergeLines(base, [{ id: "a", title: "レインコート" }], latest);
  expect(merged).toEqual({ base: latest, rows: plain(latest), clashes: [] });
});

test("mergeLines: a line this screen changed and another removed stays as a new line, told as a clash", () => {
  const merged = mergeLines(base, [{ id: "a", title: "傘" }, { id: "b", title: "充電器（USB-C）" }], [base[0]!]);
  expect(merged.clashes).toEqual([{ id: "b", kind: "gone" }]);
  expect(merged.rows).toEqual([{ id: "a", title: "傘" }, { id: "b", title: "充電器（USB-C）" }]);
  expect(lineChanges(merged.base, merged.rows)).toEqual({ put: [{ id: "b", title: "充電器（USB-C）" }], remove: [] });
});

test("mergeLines: a line this screen removed and another changed comes back as it is now, told as a clash", () => {
  const latest = [base[0]!, read({ id: "b", title: "電池" }, "v2")];
  const merged = mergeLines(base, [{ id: "a", title: "傘" }], latest);
  expect(merged.clashes).toEqual([{ id: "b", kind: "kept", theirs: { id: "b", title: "電池" } }]);
  expect(merged.rows).toEqual(plain(latest));
  expect(lineChanges(merged.base, merged.rows)).toEqual({ put: [], remove: [] });
  expect(lineChanges(merged.base, [merged.rows[0]!]).remove).toEqual([{ id: "b", was: ["v2:電池"] }]);
});

test("mergeLines: a line removed here and left alone, or removed by both, stays removed", () => {
  expect(mergeLines(base, [plain(base)[0]!], base)).toEqual({ base, rows: [plain(base)[0]!], clashes: [] });
  expect(mergeLines(base, [plain(base)[0]!], [base[0]!])).toEqual({ base: [base[0]!], rows: [plain(base)[0]!], clashes: [] });
});

test("mergeLines: a new line stays; one whose id the trip already holds is compared like any other", () => {
  const mine = [...plain(base), { id: "c", title: "地図" }];
  expect(mergeLines(base, mine, base)).toEqual({ base, rows: mine, clashes: [] });
  expect(mergeLines(base, mine, [...base, read({ id: "c", title: "地図" }, "v2")]).clashes).toEqual([]);
  expect(mergeLines(base, mine, [...base, read({ id: "c", title: "時刻表" }, "v2")]).clashes).toEqual([{ id: "c", kind: "changed", theirs: { id: "c", title: "時刻表" } }]);
});

test("mergeLines: after the trip key is replaced every ciphertext differs and nothing clashes; `was` is the new one", () => {
  const latest = plain(base).map(r => read(r, "v2"));
  const merged = mergeLines(base, [{ id: "a", title: "レインコート" }], latest);
  expect(merged.clashes).toEqual([]);
  expect(lineChanges(merged.base, merged.rows)).toEqual({ put: [{ id: "a", title: "レインコート", was: ["v2:傘"] }], remove: [{ id: "b", was: ["v2:充電器"] }] });
});
