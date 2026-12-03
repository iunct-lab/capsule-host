import { test, expect } from "bun:test";
import { droppable, expiredIn, listedRow, shared, withPasskey, type Joined } from "./joined";

const row = (id: string, purgeAt: string): Joined => ({ id, title: id, startsOn: "2026-09-24", endsOn: "2026-09-25", purgeAt });

test("expiredIn names the trips past their purge time only", () => {
  const now = +new Date("2026-10-01T00:00:00.000Z");
  const list = [row("before", "2026-10-01T00:00:00.001Z"), row("at", "2026-10-01T00:00:00.000Z"), row("after", "2026-09-30T23:59:59.999Z")];
  expect(expiredIn(list, now)).toEqual(["at", "after"]);
  expect(expiredIn([], now)).toEqual([]);
});

test("listedRow keeps the title it opened, and never the ciphertext", () => {
  const now = { id: "t", title: "京都の週末", startsOn: "2026-09-26", endsOn: "2026-09-27", purgeAt: "2026-10-27T00:00:00.000Z" };
  const prev = { ...row("t", "2026-10-25T00:00:00.000Z"), title: "前に開いた題" };
  expect(listedRow(undefined, now, true)).toEqual(now);
  expect(listedRow(prev, now, true).title).toBe("京都の週末");
  expect(listedRow(prev, { ...now, title: "ciphertext" }, false)).toEqual({ ...now, title: "前に開いた題" });
  expect(listedRow(undefined, { ...now, title: "ciphertext" }, false)).toEqual({ ...now, title: "暗号化した旅行" });
  // The owner renamed the trip: the next opening lists the new title.
  expect(listedRow(listedRow(undefined, now, true), { ...now, title: "京都と奈良" }, true).title).toBe("京都と奈良");
});

test("listedRow keeps the passkey this browser last used on the seat, and reads a row that has none", () => {
  const now = { id: "t", title: "京都の週末", startsOn: "2026-09-26", endsOn: "2026-09-27", purgeAt: "2026-10-27T00:00:00.000Z" };
  const prev = { ...row("t", "2026-10-25T00:00:00.000Z"), passkey: "cred-1" };
  expect(listedRow(prev, now, true).passkey).toBe("cred-1");
  expect(listedRow(prev, { ...now, title: "ciphertext" }, false).passkey).toBe("cred-1");
  expect(listedRow(prev, { ...now, passkey: "cred-2" }, true).passkey).toBe("cred-2");
  // An older row has no passkey: none is made up, and the row stays as it was.
  expect(listedRow(row("t", "2026-10-25T00:00:00.000Z"), now, true)).toEqual(now);
  expect("passkey" in listedRow(undefined, now, true)).toBe(false);
});

test("droppable: only a passkey this browser made for that seat, named by no other row and not the remembered one", () => {
  const at = "2026-10-25T00:00:00.000Z", made = { ...row("x", at), passkey: "cred-1", made: true as const };
  expect(droppable([made, row("z", at)], "x", "cred-1")).toBe(true);
  expect(droppable([made], "x", "cred-1", "cred-2")).toBe(true);
  // Another trip's row names it; it is the remembered one; the row does not call it made (an older row, a return by passkey); the row names another passkey.
  expect(droppable([made, { ...row("y", at), passkey: "cred-1" }], "x", "cred-1")).toBe(false);
  expect(droppable([made], "x", "cred-1", "cred-1")).toBe(false);
  expect(droppable([{ ...row("x", at), passkey: "cred-1" }], "x", "cred-1")).toBe(false);
  expect(droppable([made], "x", "cred-2")).toBe(false);
  expect(droppable([], "x", "cred-1")).toBe(false);
});

test("withPasskey: made for the seat is made; the remembered one proved on a second seat is made on no row; a return or a check changes nothing", () => {
  const at = "2026-10-25T00:00:00.000Z";
  const one = withPasskey([row("a", at), row("b", at)], "a", "cred-1", "made");
  expect(one).toEqual([{ ...row("a", at), passkey: "cred-1", made: true }, row("b", at)]);
  // A check or a return with the same passkey keeps what the row knew; with another passkey the row knows nothing of it.
  expect(withPasskey(one, "a", "cred-1", "used")).toEqual(one);
  expect(withPasskey(one, "a", "cred-9", "used")[0]).toEqual({ ...row("a", at), passkey: "cred-9" });
  expect(withPasskey([row("a", at)], "a", "cred-1", "used")).toEqual([{ ...row("a", at), passkey: "cred-1" }]);
  // Put on trip b's seat too: neither row calls it made, so neither trip's end drops it, also once the other row is gone.
  const two = withPasskey(one, "b", "cred-1", "kept");
  expect(two).toEqual([{ ...row("a", at), passkey: "cred-1" }, { ...row("b", at), passkey: "cred-1" }]);
  expect(droppable(two.slice(0, 1), "a", "cred-1")).toBe(false);
  expect(droppable(two.slice(1), "b", "cred-1")).toBe(false);
  // Before the host is asked: the passkey may reach the other seat though the answer is lost, so it is nobody's own already.
  expect(shared(one, "cred-1")).toEqual([{ ...row("a", at), passkey: "cred-1" }, row("b", at)]);
  expect(droppable(shared(one, "cred-1"), "a", "cred-1", "cred-2")).toBe(false);
  expect(shared(one, "cred-9")).toEqual(one);
  // Another passkey made on another seat is still its own.
  const other = withPasskey(withPasskey(one, "b", "cred-2", "made"), "a", "cred-1", "kept");
  expect(other[1]).toEqual({ ...row("b", at), passkey: "cred-2", made: true });
  // listedRow carries what the row knew across a reading of the trip.
  const now = { id: "a", title: "t", startsOn: "2026-09-26", endsOn: "2026-09-27", purgeAt: at };
  expect(listedRow(one[0], now, true).made).toBe(true);
  expect("made" in listedRow(two[0], now, true)).toBe(false);
});
