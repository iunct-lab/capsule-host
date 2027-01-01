import { describe, test, expect, afterEach } from "bun:test";
import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { CloudHost, secure } from "./cloud-host";
import { anthropicGenerate } from "./assist";
import { tripKit } from "./trip-kit";
import { refuse, type DomainKit } from "./kit";
import { z } from "zod";
import { exportFiles, zip } from "./export";
import { LocalD1 } from "./local-d1";
import { LocalMediaStore, type MediaStore } from "./media-store";
import { validate, stateOf } from "./schema";
import { devices, fakeAuthenticator, handKey as fixtureHandKey, sealedRequests, sealedTrip, stepUp, testBoard, testTrip, type CapsuleRequest, type Send } from "./test-fixture";
import { recipe, boardRecipe } from "./recipe";
import { revisable, reviseTrip, undoTrip } from "./revise";
import { emptyTrip } from "./template";
import { b64 } from "./private-entries";
import { lineOf } from "./list-lines";
import { newLinkSecret, openLinkKey, sealLinkKey, openName, openPoint, sealName, sealPoint, sealTrip, sealMove, sealSpec, openField, openTrip, sealOperation, newSeatKeys, newTripKey, seatPublic, signEdge, unwrapSeatSecret, unwrapTripKey, verifyEdge, wrapSeatSecret, wrapTripKey, acceptRekey, reachableSeats, resealAll, sealField, signRekey, signSuccession, openCapsule, type SeatKeys } from "./trip-keys";

// Exercises actual SQLite statements through D1's asynchronous shape, without claiming remote D1 QA.

const origin = "https://trip.example";
// The new screen marks what it sends (ui=2, src/client.ts api()); a capsule refuses a request without it (画面を更新してください).
const screen = (path: string) => `${path}${path.includes("?") ? "&" : "?"}ui=2`;
// Who refuses a write: in a sealed trip the browser checks the words before sealing them (src/trip-keys.ts sealOperation,
// sealPoint), so the request is not sent ("browser"); what the host refuses is its status.
const refusal = async (r: Promise<Response>) => { try { return (await r).status; } catch { return "browser"; } };
test("anonymous and forged identity headers cannot create or discover private trips", async () => {
  const db = new LocalD1(); const host = new CloudHost({ DB: db, CAPSULE_HMAC_KEY: "secret".repeat(10), CAPSULE_ORIGIN: origin });
  try {
    const account = await host.fetch(new Request(origin + "/v1/account")); expect(await account.json()).toEqual({ signedIn: false, canCreate: false, creator: null, localOnly: false, assistKey: false });
    const result = await host.fetch(new Request(origin + "/v1/publish", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "oai-authenticated-user-id": "spoofed", Authorization: "Bearer spoofed" }, body: JSON.stringify({ ...testTrip(), confirm: true }) }));
    expect(result.status).toBe(401);
    expect((await host.fetch(new Request(origin + "/v1/preview"))).status).toBe(404);
    expect(db.db.query("SELECT * FROM trip_capsules").all()).toHaveLength(0);
  } finally { db.close(); }
});
test("a spec whose kind has no kit is refused with 400 and nothing is stored", async () => {
  const db = new LocalD1(), host = new CloudHost({ DB: db, CAPSULE_HMAC_KEY: "secret".repeat(10), CAPSULE_ORIGIN: origin }, () => +new Date("2026-09-17T00:00:00Z"), async () => "creator-1");
  try {
    for (const kind of ["poll", "constructor", undefined]) {
      const trip = testTrip(), res = await host.fetch(new Request(origin + "/v1/publish", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ spec: { ...trip.spec, kind }, document: trip.document, confirm: true }) }));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "対応していない種類です" });
    }
    expect(db.db.query("SELECT * FROM trip_capsules").all()).toHaveLength(0);
  } finally { db.close(); }
});
test("a kind without dates offers neither footprints nor a member's own entries (404)", async () => {
  const db = new LocalD1(), now = +new Date("2026-09-25T03:00:00Z");
  const host = new CloudHost({ KITS: { trip: { ...tripKit, period: undefined } }, DB: db, CAPSULE_HMAC_KEY: "secret".repeat(10), CAPSULE_ORIGIN: origin }, () => now, async () => "creator-1");
  let req: Req = (path: string, method = "GET", body?: unknown, cookie?: string, revision = 1) => host.fetch(new Request(origin + screen(path), { method, headers: { Origin: origin, "Content-Type": "application/json", "If-Match": `"${revision}"`, ...(cookie ? { Cookie: cookie } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }));
  try {
    const created = await (await req("/v1/publish", "POST", { ...testTrip(), confirm: true })).json(), path = `/v1/c/${created.id}`;
    const owner = await stepUp((p, m, b, c) => req(path + p, m, b, c), (await req(path + "/sessions", "POST", { secret: new URL(created.url).hash.slice(3) })).headers.get("Set-Cookie")!.split(";")[0]!);
    req = await sealAt(req, created.id, owner);
    for (const [action, body] of [["/private", { type: "remove", id: "x" }], ["/footprints", { type: "add", lat: 35.68, lng: 139.76, accuracy: 20 }]] as const) {
      const res = await req(path + action, "PATCH", body, owner);
      expect([res.status, await res.json()]).toEqual([404, { error: "この種類では使えません" }]);
    }
  } finally { db.close(); }
});
test("publisher cannot read trips without capability; invite role and CAS survive independent requests", async () => {
  const db = new LocalD1(); let identity: string | null = "creator-1", now = +new Date("2026-09-17T00:00:00Z");
  const host = new CloudHost({ DB: db, CAPSULE_HMAC_KEY: "secret".repeat(10), CAPSULE_ORIGIN: origin }, () => now, async () => identity);
  let req: Req = (path: string, method = "GET", body?: unknown, cookie?: string, revision = 1) => host.fetch(new Request(origin + screen(path), { method, headers: { Origin: origin, "Content-Type": "application/json", "If-Match": `"${revision}"`, ...(cookie ? { Cookie: cookie } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }));
  try {
    const published = await req("/v1/publish", "POST", { ...testTrip(), confirm: true }); expect(published.status).toBe(201);
    const created = await published.json(), path = `/v1/c/${created.id}`;
    expect((await req(path)).status).toBe(401);
    const ownerLogin = await req(path + "/sessions", "POST", { secret: new URL(created.url).hash.slice(3) });
    const ownerCookie = await stepUp((p, m, b, c) => req(path + p, m, b, c), ownerLogin.headers.get("Set-Cookie")!.split(";")[0]!);
    req = await sealAt(req, created.id, ownerCookie);
    identity = "creator-2"; expect((await req(path)).status).toBe(401);
    identity = "creator-1";
    const issued = await req(path + "/grants", "POST", { role: "participant", label: "個別招待", expiresAt: testTrip().spec.lifecycle.purgeAt, confirm: true }, ownerCookie); expect(issued.status).toBe(201);
    const invite = await issued.json(); identity = null;
    const login = await req(path + "/sessions", "POST", { secret: new URL(invite.url).hash.slice(3) }); expect(login.status).toBe(200);
    const cookie = login.headers.get("Set-Cookie")!.split(";")[0]!;
    expect((await req(path + "/document", "PATCH", { type: "notes", body: "unauthorized" }, cookie)).status).toBe(403);
    // Two ticks from the same version both land; two writes of the memo from the same version do not.
    const results = await Promise.all([true, false].map(done => req(path + "/document", "PATCH", { type: "check", id: "c3", done }, cookie)));
    expect(results.map(r => r.status)).toEqual([200, 200]);
    identity = "creator-1";
    const memos = await Promise.all(["a", "b"].map(body => req(path + "/document", "PATCH", { type: "notes", body }, ownerCookie, 3)));
    expect(memos.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await req(path + "/revoke", "POST", { id: invite.grantId, confirm: true }, ownerCookie)).status).toBe(200);
    identity = null; expect((await req(path, "GET", undefined, cookie)).status).toBe(401);
    now = +new Date(testTrip().spec.lifecycle.purgeAt);
    expect((await req(path)).status).toBe(410);
    await host.store.sweep(now);
    const tomb = db.db.query("SELECT * FROM trip_capsules").get() as any;
    expect(tomb.payload).toBeNull(); expect(tomb.owner_key).toBeNull();
  } finally { db.close(); }
});
test("seats, claim country and publisher recovery of a lost owner browser", async () => {
  const db = new LocalD1(); let identity: string | null = "creator-1", now = +new Date("2026-09-17T00:00:00Z"), country = "JP";
  const host = new CloudHost({ DB: db, CAPSULE_HMAC_KEY: "secret".repeat(10), CAPSULE_ORIGIN: origin, CAPSULE_CLAIM_COUNTRIES: "JP" }, () => now, async () => identity);
  let req: Req = (path: string, method = "GET", body?: unknown, cookie?: string) => host.fetch(new Request(origin + screen(path), { method, headers: { Origin: origin, "Content-Type": "application/json", "If-Match": '"1"', "CloudFront-Viewer-Country": country, "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Version/19.0 Mobile/15E148 Safari/604.1", ...(cookie ? { Cookie: cookie } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }));
  const claim = async (url: string, cookie?: string) => req(`/v1/c/${created.id}/sessions`, "POST", { secret: new URL(url).hash.slice(3) }, cookie);
  const published = await req("/v1/publish", "POST", { ...testTrip(), confirm: true }), created = await published.json(), path = `/v1/c/${created.id}`;
  try {
    identity = null; country = "US"; expect((await claim(created.url)).status).toBe(403);
    country = "JP"; const owner = await stepUp((p, m, b, c) => req(path + p, m, b, c), (await claim(created.url)).headers.get("Set-Cookie")!.split(";")[0]!);
    req = await sealAt(req, created.id, owner);
    expect((await claim(created.url)).status).toBe(401);
    // Access after redemption is not geo-restricted: the trip itself may be abroad.
    country = "US"; expect((await req(path, "GET", undefined, owner)).status).toBe(200); country = "JP";
    const invite = await (await req(path + "/grants", "POST", { role: "participant", label: "旅行メンバー用", seats: 2, expiresAt: testTrip().spec.lifecycle.purgeAt, confirm: true }, owner)).json();
    const results = await Promise.all([1, 2, 3].map(() => claim(invite.url)));
    expect(results.map(r => r.status).sort()).toEqual([200, 200, 401]);
    const listed = (await (await req(path + "/grants", "GET", undefined, owner)).json()).find((g: any) => g.id === invite.grantId);
    expect(listed.claimed).toBe(2); expect(listed.members[0].device).toBe("iPhone · Safari"); expect(JSON.stringify(listed)).not.toContain("digest");
    expect((await req(path + "/revoke", "POST", { member: listed.members[0].id, confirm: true }, owner)).status).toBe(200);
    expect((await claim(invite.url)).status).toBe(401);
    // Only the IAM-authorized publisher can replace the owner invite; the old owner browser is cut off.
    expect((await req(path + "/recover", "POST", { confirm: true }, owner)).status).toBe(401);
    identity = "creator-1"; const recovered = await req(path + "/recover", "POST", { confirm: true }); expect(recovered.status).toBe(201);
    identity = null; expect((await req(path, "GET", undefined, owner)).status).toBe(401);
    const next = (await claim((await recovered.json()).url)).headers.get("Set-Cookie")!.split(";")[0]!;
    expect((await (await req(path, "GET", undefined, next)).json()).role).toBe("owner");
  } finally { db.close(); }
});

test("same operation id publishes once; replay hands back a fresh owner link while the seat is free and recover reissues the owner invite", async () => {
  const db = new LocalD1(); let identity: string | null = "creator-1", now = +new Date("2026-09-17T00:00:00Z");
  const host = new CloudHost({ DB: db, CAPSULE_HMAC_KEY: "secret".repeat(10), CAPSULE_ORIGIN: origin }, () => now, async () => identity);
  let req: Req = (path: string, method = "GET", body?: unknown, cookie?: string, revision = 1) => host.fetch(new Request(origin + screen(path), { method, headers: { Origin: origin, "Content-Type": "application/json", "If-Match": `"${revision}"`, ...(cookie ? { Cookie: cookie } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }));
  const operationId = "0123456789abcdef".repeat(2);
  const rows = () => db.db.query("SELECT * FROM trip_capsules").all();
  try {
    // The publisher's first call succeeded but its answer was lost, so it sends the very same request again.
    const first = await req("/v1/publish", "POST", { ...testTrip(), confirm: true, operationId }); expect(first.status).toBe(201);
    const created = await first.json(), path = `/v1/c/${created.id}`;
    const again = await req("/v1/publish", "POST", { ...testTrip(), confirm: true, operationId }); expect(again.status).toBe(200);
    const replay = await again.json();
    expect(replay).toMatchObject({ id: created.id, hash: created.hash, replayed: true }); expect(replay.url).toBeString();
    expect(rows()).toHaveLength(1);
    // An operation id names one publication, not a slot to overwrite: neither a different spec nor a different document may reuse it.
    const otherSpec = testTrip(); otherSpec.spec.title = "別の旅行";
    expect((await req("/v1/publish", "POST", { ...otherSpec, confirm: true, operationId })).status).toBe(409);
    const otherDoc = testTrip(); otherDoc.document.notes = "別の持ち物メモ";
    expect((await req("/v1/publish", "POST", { ...otherDoc, confirm: true, operationId })).status).toBe(409);
    expect(rows()).toHaveLength(1);
    // The publisher cannot read the trip. It may still recover the owner invite, as aws/publish.ts does on every replay.
    expect((await req(path)).status).toBe(401);
    const recovered = await req(path + "/recover", "POST", { confirm: true }); expect(recovered.status).toBe(201);
    identity = null;
    const login = await req(path + "/sessions", "POST", { secret: new URL((await recovered.json()).url).hash.slice(3) });
    expect(login.status).toBe(200);
    const cookie = await stepUp((p, m, b, c) => req(path + p, m, b, c), login.headers.get("Set-Cookie")!.split(";")[0]!);
    req = await sealAt(req, created.id, cookie);
    expect((await (await req(path, "GET", undefined, cookie)).json()).role).toBe("owner");
    expect((await (await req(path + "/history", "GET", undefined, cookie)).json()).map((a: { event: string; by?: string }) => [a.event, a.by])).toEqual([["sessions", undefined], ["recover", "発行者"], ["replay", "発行者"], ["publish", undefined]]);  // the seal dropped the owner's name from the line before it (#712)
    // The owner edits the trip. A retry of the original publish is still that publication, not a conflicting one.
    const edited = testTrip(); edited.spec.summary = "オーナーが書き換えた説明";
    expect((await req(path + "/spec", "PATCH", { spec: edited.spec, confirm: true }, cookie)).status).toBe(200);
    now += 60_000; identity = "creator-1";  // a fresh publish rate-limit bucket
    const afterEdit = await req("/v1/publish", "POST", { ...testTrip(), confirm: true, operationId }); expect(afterEdit.status).toBe(200);
    expect((await afterEdit.json()).id).toBe(created.id);
    // Once the trip is deleted the operation id is spent: replaying says so instead of claiming the owner is out of slots.
    expect((await req(path + "/purge", "POST", { title: testTrip().spec.title }, cookie, 2)).status).toBe(200);
    expect((await req("/v1/publish", "POST", { ...testTrip(), confirm: true, operationId })).status).toBe(410);
    expect(rows()).toHaveLength(1);
  } finally { db.close(); }
});

test("a retry recognises the publish's owner invite on a clock that moves between reads", async () => {
  // A real clock reads a little later each time; the invite made while publishing must still be the one a retry swaps.
  const db = new LocalD1(); let now = +new Date("2026-09-17T00:00:00Z");
  const host = new CloudHost({ DB: db, CAPSULE_HMAC_KEY: "secret".repeat(10), CAPSULE_ORIGIN: origin }, () => now++, async () => "local");
  const publish = () => host.fetch(new Request(origin + "/v1/publish", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ ...testTrip(), confirm: true, operationId: "ab".repeat(16) }) }));
  try {
    expect((await publish()).status).toBe(201);
    expect((await (await publish()).json()).url).toBeString();
  } finally { db.close(); }
});

test("a full owner is told the quota is full, not that the publish was already done", async () => {
  const db = new LocalD1(); let now = +new Date("2026-09-17T00:00:00Z");
  const host = new CloudHost({ DB: db, CAPSULE_HMAC_KEY: "secret".repeat(10), CAPSULE_ORIGIN: origin }, () => now, async () => "creator-1");
  const publish = (operationId?: string) => host.fetch(new Request(origin + "/v1/publish", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ ...testTrip(), confirm: true, ...(operationId ? { operationId } : {}) }) }));
  try {
    // Ten live trips is the per-owner limit. The publish rate limit is five a minute, so the clock moves between batches.
    for (let i = 0; i < 10; i++) { if (i && i % 5 === 0) now += 60_000; expect((await publish()).status).toBe(201); }
    expect(db.db.query("SELECT * FROM trip_capsules").all()).toHaveLength(10);
    now += 60_000;
    // An operation id nobody has used names no earlier publication: the eleventh trip is refused for the quota, and the
    // publisher must not read that as "your trip is already there".
    const refused = await publish("f".repeat(32));
    expect(refused.status).toBe(429);
    expect((await refused.json()).error).toBe("同時に保持できる旅行は10件までです");
    expect(db.db.query("SELECT * FROM trip_capsules").all()).toHaveLength(10);
  } finally { db.close(); }
});

// The cases below came from the local Host (src/host.ts): CloudHost on LocalD1 must meet them alone.
const key = "test-key-".repeat(8);
let now = +new Date("2026-09-16T00:00:00Z");
const dbs: LocalD1[] = [];
afterEach(() => { dbs.splice(0).forEach(d => d.close()); now = +new Date("2026-09-16T00:00:00Z"); devices.clear(); });
// What the new screen sends to one capsule (ui=2, src/client.ts api()): a path under it, If-Match and Origin.
function capsuleAt(host: CloudHost, id: string): CapsuleRequest {
  return (path = "", method = "GET", body?: unknown, cookie?: string, revision = 1, source = origin) => host.fetch(new Request(origin + `/v1/c/${id}` + path + "?ui=2", { method, headers: { Origin: source, "Content-Type": "application/json", "If-Match": `"${revision}"`, ...(cookie ? { Cookie: cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
}
// For a test with a `req` of its own (full paths): the trip sealed by its owner's browser as the seat is taken, the owner having
// just checked with a passkey (src/test-fixture.ts sealedTrip). Returns a `req` that seals and opens what goes to that trip and
// sends the rest as it is.
type Req = (path: string, method?: string, body?: unknown, cookie?: string, revision?: number) => Promise<Response>;
async function sealAt(req: Req, id: string, owner: string): Promise<Req> {
  const base = `/v1/c/${id}`, under: CapsuleRequest = (p = "", m = "GET", b?, c?, r = 1) => req(base + p, m, b, c, r);
  const sealed = sealedRequests(under, id, await sealedTrip(under, id, owner));
  return (path, method = "GET", body?, cookie?, revision = 1) => path === base || path.startsWith(base + "/") ? sealed(path.slice(base.length), method, body, cookie, revision) : req(path, method, body, cookie, revision);
}
async function setup<T extends { spec: { lifecycle: { purgeAt: string } } } = ReturnType<typeof testTrip>>(path?: string, env: { MEDIA?: MediaStore; CAPSULE_PHOTOS?: string } = {}, seed: T = testTrip() as unknown as T) {
  const db = new LocalD1(path); dbs.push(db);
  const host = new CloudHost({ DB: db, CAPSULE_HMAC_KEY: key, CAPSULE_ORIGIN: origin, ...env }, () => now, async () => "test");
  const publish = async () => { const r = await host.fetch(new Request(origin + "/v1/publish", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ ...seed, confirm: true }) })); expect(r.status).toBe(201); return await r.json() as { id: string; url: string; grantId: string }; };
  const created = await publish();
  // As the new screen sends them; an older screen's are sent with host.fetch directly.
  const unsealed = capsuleAt(host, created.id);
  // Once `seal` has run, `request` seals what it sends and opens what it reads, as a browser holding the trip key does.
  let sealer: CapsuleRequest | undefined;
  const request: CapsuleRequest = (...a) => (sealer ?? unsealed)(...a);
  const login = async (url: string) => { const secret = new URLSearchParams(new URL(url).hash.slice(1)).get("k"); const res = await request("/sessions", "POST", { secret }); expect(res.status).toBe(200); return res.headers.get("Set-Cookie")!.split(";")[0]!; };
  // The trip sealed by its owner's browser as soon as the seat is taken (src/test-fixture.ts sealedTrip): the trip key and the owner's seat.
  let sealed: Awaited<ReturnType<typeof sealedTrip>> | undefined;
  // The owner's passkey check is made here unless the test's browser has one (stepUp: made just before), or `check` is false
  // (the owner has just checked with a passkey of the test's own).
  const sealByOwner = async (owner: string, check = !devices.has(owner)) => { if (check) await stepUp(request, owner); sealed = await sealedTrip(unsealed, created.id, owner); sealer = sealedRequests(unsealed, created.id, sealed); return sealed; };
  // A member's seat given the trip key by the owner's (src/test-fixture.ts handKey), once the trip is sealed.
  const handKey = (member: string) => fixtureHandKey(unsealed, created.id, sealed!.owner, sealed!.trip, member);
  return { host, db, seed, created, publish, request, login, sealByOwner, handKey };
}
// Publishing asks every item for a time; a trip published before did not. One with items without a time is published with
// times, which are then taken off where it is stored, so it reads as such a trip does.
async function publishUntimed(host: CloudHost, seed: ReturnType<typeof testTrip>) {
  const untimed = seed.document.items.filter(i => !i.startsAt).map(i => i.id), timed = structuredClone(seed);
  for (const i of timed.document.items) i.startsAt ??= i.endsAt ?? `${i.day}T12:00:00Z`;
  const r = await host.fetch(new Request(origin + "/v1/publish", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ ...timed, confirm: true }) })); expect(r.status).toBe(201);
  const created = await r.json() as { id: string; url: string }, row = (await host.store.get(host.digest(created.id)))!, c = JSON.parse(row.payload!);
  for (const i of c.document.items) if (untimed.includes(i.id)) delete i.startsAt;
  expect(await host.store.save(row, JSON.stringify(c), row.purge_at, now)).toBe(true);
  return created;
}
describe("a loopback origin for local development", () => {
  const local = "http://127.0.0.1:47840";
  test("a public origin must be https; loopback may be http", () => {
    const make = (o: string) => new CloudHost({ DB: new LocalD1(), CAPSULE_HMAC_KEY: key, CAPSULE_ORIGIN: o });
    expect(() => make("http://trip.example")).toThrow(); expect(() => make("https://trip.example/path")).toThrow();
    for (const o of [local, "http://localhost:47840", "http://[::1]:47840", origin]) expect(() => make(o)).not.toThrow();
  });
  test("Permissions-Policy: the page may use the position, not the camera or microphone; Secure and HSTS are sent on https only; every response carries the policy headers", async () => {
    const db = new LocalD1(); dbs.push(db);
    const host = new CloudHost({ DB: db, CAPSULE_HMAC_KEY: key, CAPSULE_ORIGIN: local }, () => now, async () => "test");
    const post = (path: string, body: unknown) => host.fetch(new Request(local + path, { method: "POST", headers: { Origin: local, "Content-Type": "application/json" }, body: JSON.stringify(body) }));
    const created = await (await post("/v1/publish", { ...testTrip(), confirm: true })).json();
    const session = await post(`/v1/c/${created.id}/sessions`, { secret: new URL(created.url).hash.slice(3) });
    expect(session.status).toBe(200);
    expect(session.headers.get("Set-Cookie")).toContain("HttpOnly; SameSite=Strict"); expect(session.headers.get("Set-Cookie")).not.toContain("Secure");
    expect(session.headers.get("Strict-Transport-Security")).toBeNull();
    expect(session.headers.get("Permissions-Policy")).toBe("camera=(), microphone=(), geolocation=(self)");
    const t = await setup(), secureSession = await t.request("/sessions", "POST", { secret: new URL(t.created.url).hash.slice(3) });
    expect(secureSession.headers.get("Set-Cookie")).toContain("HttpOnly; Secure; SameSite=Strict"); expect(secureSession.headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
    expect(secureSession.headers.get("Permissions-Policy")).toBe("camera=(), microphone=(), geolocation=(self)");
  });
  test("manifest: the same generic manifest for any trip id, without a cookie, and nothing secret in it", async () => {
    const t = await setup(), name = (t.seed as { spec: { title?: string } }).spec.title;
    const get = async (id: string, init: RequestInit = {}) => t.host.fetch(new Request(`${origin}/v1/c/${id}/manifest.webmanifest`, init));
    const real = await get(t.created.id), other = await get("0".repeat(32)), withCookie = await get(t.created.id, { headers: { Cookie: await t.login(t.created.url) } });
    for (const r of [real, other, withCookie]) {
      expect(r.status).toBe(200);
      expect(r.headers.get("Content-Type")).toBe("application/manifest+json");
      expect(r.headers.get("Cache-Control")).toBe("public, max-age=86400");
    }
    const text = await real.text(), json = JSON.parse(text);
    expect((await other.text()).replaceAll("0".repeat(32), "<id>")).toBe(text.replaceAll(t.created.id, "<id>"));
    expect(await withCookie.text()).toBe(text);
    expect(json).toEqual({ id: `/c/${t.created.id}`, start_url: `/c/${t.created.id}`, scope: `/c/${t.created.id}`, name: "旅のカプセル", short_name: "旅のカプセル", display: "standalone", background_color: "#f7f5ef", theme_color: "#355a47", icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png" }, { src: "/icon-512.png", sizes: "512x512", type: "image/png" }, { src: "/icon.svg", sizes: "any", type: "image/svg+xml" }] });
    // The colours are the only "#" in it; the fragment of the trip's link (k=, t=) and its secret are not.
    for (const secret of ["k=", "t=", new URL(t.created.url).hash.slice(1), t.created.grantId]) expect(text).not.toContain(secret);
    expect([json.id, json.start_url, json.scope].some(v => v.includes("#"))).toBe(false);
    if (name) expect(text).not.toContain(name);
    expect((await get(t.created.id, { method: "HEAD" })).status).toBe(200);
    expect((await get("0".repeat(31))).status).toBe(404);
    expect((await get("A".repeat(32))).status).toBe(404);
  });
  test("manifest: answered without counting the address or touching the store", async () => {
    const t = await setup(), ip = { "cf-connecting-ip": "198.51.100.77" };
    const manifest = (method = "GET") => t.host.fetch(new Request(`${origin}/v1/c/${t.created.id}/manifest.webmanifest`, { method, headers: ip }));
    const before = await (await manifest()).text();
    // The address spends its 300 a minute on the ordinary API, and is refused there with the rate message ...
    let refused: Response | undefined;
    for (let i = 0; i < 400 && !refused; i++) { const r = await t.host.fetch(new Request(`${origin}/v1/c/${t.created.id}`, { headers: ip })); if (r.status === 429) refused = r; }
    expect(refused?.status).toBe(429);
    expect(await refused!.text()).toContain("操作が多すぎます");
    // ... and the manifest of the same address is still answered, GET and HEAD.
    const get = await manifest(), head = await manifest("HEAD");
    expect(get.status).toBe(200); expect(head.status).toBe(200);
    expect(await get.text()).toBe(before);
    // With the store's count and read both failing, the manifest is still the same 200.
    const boom = () => { throw new Error("store down"); };
    t.host.store.rate = boom; t.host.store.get = boom;
    const down = await manifest();
    expect(down.status).toBe(200);
    expect(await down.text()).toBe(before);
  });
  test("CSP: images and scripts come only from the host itself; connections also go to Anthropic, and nowhere else", async () => {
    // The footprint map's background (#563) comes from the same origin: MapLibre's worker is a file beside app.js and the
    // map tiles are ranges of /map/*.pmtiles, so the policy needs nothing added (aws/README.md「足あとの地図の背景（地図データ）」).
    // The one outside origin is Anthropic's API, which a sealed trip's browser calls with the member's own key (#692 回答 B).
    const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' https://api.anthropic.com; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; manifest-src 'self'";
    // The page itself (src/main.ts passes it through secure(), as every answer of the host) and an answer of the API.
    expect(secure(new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } }), local).headers.get("Content-Security-Policy")).toBe(csp);
    const t = await setup();
    expect((await t.request("", "GET")).headers.get("Content-Security-Policy")).toBe(csp);
    expect(readFileSync(join(import.meta.dir, "../aws/template.yaml"), "utf8")).toContain(`ContentSecurityPolicy: "${csp}"`);
    // Where the map could be pointed at a tile, font or image server: only the host itself (and inline data and the page's own blob: for images).
    const sources = (name: string) => csp.split(";").map(d => d.trim().split(" ")).find(([n]) => n === name)!.slice(1);
    expect(sources("connect-src")).toEqual(["'self'", "https://api.anthropic.com"]);
    expect(sources("img-src")).toEqual(["'self'", "data:", "blob:"]);
    for (const name of ["script-src", "style-src", "default-src"]) expect(sources(name).every(s => s === "'self'" || s === "'none'")).toBe(true);
  });
});
describe("capability permissions and session boundaries", () => {
  test("owner issues independent links, participant cannot edit, viewer cannot write, revoked sessions fail", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
    await t.sealByOwner(owner);
    const issue = async (role: string) => {
      const r = await t.request("/grants", "POST", { role, label: role, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner);
      expect(r.status).toBe(201); return await r.json();
    };
    const p = await issue("participant"), v = await issue("viewer"), participant = await t.login(p.url), viewer = await t.login(v.url);
    // Only digests are stored. Checked while the links and sessions are live: a revoked grant is dropped from the payload.
    const stored = JSON.stringify(t.db.db.query("SELECT * FROM trip_capsules").all());
    expect(stored).toContain(p.grantId);
    for (const secret of [new URL(p.url).hash.slice(3), new URL(t.created.url).hash.slice(3), participant.split("=")[1]!, owner.split("=")[1]!]) expect(stored).not.toContain(secret);
    expect((await t.request("", "GET", undefined, participant)).status).toBe(200);
    expect((await t.request("/document", "PATCH", { type: "item", item: t.seed.document.items[0] }, participant)).status).toBe(403);
    expect((await t.request("/document", "PATCH", { type: "check", id: "c3", done: true }, viewer)).status).toBe(403);
    expect((await t.request("/grants", "GET", undefined, participant)).status).toBe(403);
    expect((await t.request("/document", "PATCH", { type: "suggest", author: "参加者", body: "海を見たい" }, participant)).status).toBe(200);
    expect((await t.request("/revoke", "POST", { id: p.grantId, confirm: true }, owner)).status).toBe(200);
    expect((await t.request("", "GET", undefined, participant)).status).toBe(401);
    expect((await t.request("/sessions", "POST", { secret: new URL(p.url).hash.slice(3) })).status).toBe(401);
    expect((await t.request("", "GET", undefined, viewer)).status).toBe(200);
    expect(owner).toMatch(/^capsule_/);
  });
  test("strict origin, secure cookies, rotation and cross-capsule access", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
    await t.sealByOwner(owner);
    expect((await t.request("/document", "PATCH", { type: "check", id: "c3", done: true }, owner, 1, "https://evil.example")).status).toBe(403);
    // The owner seat is taken: another browser is refused, the bound browser may re-open its link.
    expect((await t.request("/sessions", "POST", { secret: new URL(t.created.url).hash.slice(3) })).status).toBe(401);
    const session = await t.request("/sessions", "POST", { secret: new URL(t.created.url).hash.slice(3) }, owner);
    // aws/verify.ts matches this exact order against the deployed stack.
    expect(session.headers.get("Set-Cookie")).toContain("HttpOnly; Secure; SameSite=Strict");
    // A rotated invite closes its seat at once. (An owner seat is not rotated while no other seat holds the trip key: rekey marks.)
    const old = await (await t.request("/grants", "POST", { role: "participant", label: "p", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json(), member = await t.login(old.url);
    const rotated = await t.request("/grants", "POST", { role: "participant", label: "new", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true, rotate: old.grantId }, owner);
    expect(rotated.status).toBe(201);
    expect((await t.request("", "GET", undefined, member)).status).toBe(401);
    const next = await t.login((await rotated.json()).url);
    const other = await t.publish();
    const fakeCookie = next.replace(t.created.id, other.id);
    const r = await t.host.fetch(new Request(`${origin}/v1/c/${other.id}`, { headers: { Cookie: fakeCookie } }));
    expect(r.status).toBe(401);
  });
  test("named actions stop with 503 while the rest keeps working", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
    await t.sealByOwner(owner);
    const invite = await (await t.request("/grants", "POST", { role: "participant", label: "p", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json();
    const participant = await t.login(invite.url), secret = new URL(invite.url).hash.slice(3);
    const withStopped = (names: string) => {
      const host = new CloudHost({ ...t.host.env, CAPSULE_DISABLED_ACTIONS: names }, () => now, async () => "test");
      return (path: string, method = "GET", body?: unknown, cookie?: string) => host.fetch(new Request(origin + path + "?ui=2", { method, headers: { Origin: origin, "Content-Type": "application/json", "If-Match": '"1"', ...(cookie ? { Cookie: cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    };
    const base = `/v1/c/${t.created.id}`, grant = { role: "viewer", id: crypto.randomUUID().replaceAll("-", ""), label: "招待リンク", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true };  // as a sealed trip's browser names an invite
    const sessions = withStopped("sessions");
    expect((await sessions(base, "GET", undefined, participant)).status).toBe(200);
    const stopped = await sessions(base + "/sessions", "POST", { secret });
    expect(stopped.status).toBe(503); expect((await stopped.json()).error).toBe("この操作は一時的に停止しています。時間をおいて再試行してください");
    expect((await sessions(base + "/grants", "GET", undefined, owner)).status).toBe(200);
    const several = withStopped("sessions,grants,publish");
    expect((await several(base + "/grants", "POST", grant, owner)).status).toBe(503);
    expect((await several("/v1/publish", "POST", { ...t.seed, confirm: true })).status).toBe(503);
    expect((await several(base, "GET", undefined, participant)).status).toBe(200);
    const open = withStopped("");
    expect((await open(base + "/grants", "POST", grant, owner)).status).toBe(201);
    expect((await open(base + "/sessions", "POST", { secret })).status).toBe(401);  // the seat is taken, not stopped
  });
  test("logs a refused request as one line without the secret, cookie, or body", async () => {
    const t = await setup(), lines: Array<Record<string, unknown>> = []; t.host.log = line => { lines.push(line); };
    const owner = await t.login(t.created.url), good = new URL(t.created.url).hash.slice(3), wrong = "wrong-secret-".repeat(4);
    expect(lines).toEqual([]);  // a 2xx adds nothing
    expect((await t.request("/sessions", "POST", { secret: wrong })).status).toBe(401);
    expect(lines[0]).toMatchObject({ capsule: t.created.id, action: "sessions", method: "POST", status: 401 });
    expect((await t.request("", "GET", undefined, owner)).status).toBe(200);
    expect(lines.length).toBe(1);
    // Fifteen logins per minute are allowed from one IP; the next one is refused and says which limit it was.
    for (let i = 0; i < 16; i++) await t.request("/sessions", "POST", { secret: wrong });
    expect(lines.some(l => l.status === 429 && l.reason === "rate:login")).toBe(true);
    // The line says which address was counted: the one the edge handed over.
    for (let i = 0; i < 16; i++) await asIp(t, "10.9.0.1", "/sessions", "POST", { secret: wrong });
    expect(lines.some(l => l.status === 429 && l.reason === "rate:login" && l.ip === "10.9.0.1")).toBe(true);
    expect(lines[0]!.ip).toBe("unknown");
    const text = JSON.stringify(lines);
    for (const value of [wrong, good, owner.split("=")[1]!, t.seed.spec.title]) expect(text.includes(value)).toBe(false);
    // A failing logger never changes the response.
    t.host.log = () => { throw new Error("boom"); };
    expect((await t.request("/sessions", "POST", { secret: wrong })).status).toBe(429);
  });
  test("invite seats bind one browser each; full, late and revoked seats stay closed", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url)), secret = (url: string) => new URL(url).hash.slice(3);
    await t.sealByOwner(owner);
    const issued = await t.request("/grants", "POST", { role: "participant", label: "旅行メンバー用", seats: 2, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner);
    const invite = await issued.json(), first = await t.login(invite.url);
    // Same browser re-opening the link keeps its seat instead of taking the second one.
    expect((await t.request("/sessions", "POST", { secret: secret(invite.url) }, first)).status).toBe(200);
    const second = await t.login(invite.url);
    expect((await t.request("/sessions", "POST", { secret: secret(invite.url) })).status).toBe(401);
    const listed = (await (await t.request("/grants", "GET", undefined, owner)).json()).find((g: any) => g.id === invite.grantId);
    expect(listed).toMatchObject({ seats: 2, claimed: 2 }); expect(listed.members.map((m: any) => m.label)).toEqual(["メンバー2", "メンバー3"]);
    expect(JSON.stringify(listed)).not.toContain("digest");
    expect((await t.request("/members", "PATCH", { id: listed.members[0].id, label: "はるか" }, owner)).status).toBe(200);
    expect((await t.request("/members", "PATCH", { id: listed.members[0].id, label: "x" }, first)).status).toBe(403);
    // Removing one member neither frees the seat nor affects the other member.
    expect((await t.request("/revoke", "POST", { member: listed.members[0].id, confirm: true }, owner)).status).toBe(200);
    expect((await t.request("", "GET", undefined, first)).status).toBe(401);
    expect((await t.request("", "GET", undefined, second)).status).toBe(200);
    expect((await t.request("/sessions", "POST", { secret: secret(invite.url) })).status).toBe(401);
    // Unredeemed seats lapse after the claim window, while bound browsers keep working until the trip ends.
    const late = await (await t.request("/grants", "POST", { role: "viewer", label: "家族用", seats: 3, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json();
    const viewer = await t.login(late.url); now += 3 * 86400000;
    expect((await t.request("/sessions", "POST", { secret: secret(late.url) })).status).toBe(401);
    expect((await t.request("", "GET", undefined, viewer)).status).toBe(200);
    expect((await t.request("", "GET", undefined, owner)).status).toBe(200);
  });
  test("stale updates are rejected without losing the first edit", async () => {
    const t = await setup(), owner = await t.login(t.created.url);
    await t.sealByOwner(owner);
    expect((await t.request("/document", "PATCH", { type: "notes", body: "最初の編集" }, owner)).status).toBe(200);
    // Everything but a tick and a save by lines is still held to the version of the whole trip.
    for (const op of [{ type: "notes", body: "後の編集" }, { type: "checklist", checklist: [] }, { type: "budget", budget: [] }, { type: "suggest", author: "A", body: "x" }, { type: "comment", author: "A", body: "x" }, { type: "drop", id: "walk" }]) {
      const res = await t.request("/document", "PATCH", op, owner);
      expect([res.status, await res.json()]).toEqual([409, { error: "別の人が更新しました。再読込して内容を確認し、もう一度操作してください" }]);
    }
    expect((await t.request("/document", "PATCH", { type: "check", id: "c3", done: true }, owner)).status).toBe(200);
    const data = await (await t.request("", "GET", undefined, owner)).json();
    expect(data.document.revision).toBe(3);
    expect(data.document.notes).toBe("最初の編集");
    expect(data.document.checklist.find((x: any) => x.id === "c3").done).toBe(true);
  });
  test("Spec collaboration settings are enforced by the API", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
    await t.sealByOwner(owner);
    const g = await (await t.request("/grants", "POST", { role: "participant", label: "p", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json();
    const p = await t.login(g.url);
    const spec = structuredClone(t.seed.spec); spec.collaboration = { participantSuggestions: false, participantComments: false, participantChecklist: false };
    expect((await t.request("/spec", "PATCH", { spec, confirm: true }, owner)).status).toBe(200);
    for (const op of [{ type: "suggest", author: "p", body: "x" }, { type: "comment", author: "p", body: "x" }, { type: "check", id: "c3", done: true }]) expect((await t.request("/document", "PATCH", op, p, 2)).status).toBe(403);
  });
  test("owner and editor replace the checklist and the budget; participants and viewers cannot", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
    await t.sealByOwner(owner);
    const invite = async (role: string) => t.login((await (await t.request("/grants", "POST", { role, label: role, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json()).url);
    const editor = await invite("editor"), participant = await invite("participant"), viewer = await invite("viewer");
    const doc = async () => (await (await t.request("", "GET", undefined, owner)).json()).document;
    // A renamed item keeps its check, a removed one is gone, a new one comes in unchecked where it was put.
    expect((await t.request("/document", "PATCH", { type: "check", id: "c1", done: true }, participant)).status).toBe(200);
    const checklist = [{ id: "c1", title: "集合場所と時刻を決める" }, { id: "c3", title: "必要な予約を確認する" }, { id: "c4", title: "充電器を持つ" }];
    expect((await t.request("/document", "PATCH", { type: "checklist", checklist: checklist.map(x => x.id === "c4" ? { ...x, title: ` ${x.title} ` } : x) }, owner, 2)).status).toBe(200);
    expect((await doc()).checklist).toEqual([{ ...checklist[0], done: true }, { ...checklist[1], done: false }, { ...checklist[2], done: false }]);
    const budget = [{ id: "b1", title: "宿", amount: 24000, description: "2 泊・1 人あたり" }, { id: "b2", title: "交通", amount: 0, description: "" }];
    expect((await t.request("/document", "PATCH", { type: "budget", budget }, editor, 3)).status).toBe(200);
    expect((await doc()).budget).toEqual(budget);
    // A participant may tick items (participantChecklist) but not change the list; a viewer changes nothing.
    for (const cookie of [participant, viewer]) for (const op of [{ type: "checklist", checklist: [] }, { type: "budget", budget: [] }]) expect((await t.request("/document", "PATCH", op, cookie, 4)).status).toBe(403);
    // Out of range, not whole or an empty title: refused by the browser, which reads the words; a repeated id: by the host. Nothing saved.
    const words = [
      { type: "budget", budget: [{ ...budget[0], amount: -1 }] }, { type: "budget", budget: [{ ...budget[0], amount: 1.5 }] }, { type: "budget", budget: [{ ...budget[0], amount: 100000001 }] },
      { type: "budget", budget: [{ ...budget[0], title: " " }] }, { type: "checklist", checklist: [{ id: "c9", title: "" }] },
    ];
    for (const op of words) expect(await refusal(t.request("/document", "PATCH", op, owner, 4))).toBe("browser");
    for (const op of [{ type: "budget", budget: [budget[0], { ...budget[1], id: "b1" }] }, { type: "checklist", checklist: [checklist[0], { ...checklist[1], id: "c1" }] }]) expect((await t.request("/document", "PATCH", op, owner, 4)).status).toBe(400);
    expect(await doc()).toMatchObject({ revision: 4, checklist: [{ id: "c1" }, { id: "c3" }, { id: "c4" }], budget });
    // Nothing on a trip whose 準備 or 費用メモ page is not shown, nor after sharing ends.
    const spec = structuredClone(t.seed.spec); spec.navigation = spec.navigation.filter(n => n !== "check" && n !== "budget");
    expect((await t.request("/spec", "PATCH", { spec, confirm: true }, owner, 4)).status).toBe(200);
    for (const op of [{ type: "checklist", checklist }, { type: "budget", budget }]) expect((await t.request("/document", "PATCH", op, owner, 5)).status).toBe(403);
    expect((await t.request("/freeze", "POST", { confirm: true }, owner, 5)).status).toBe(200);
    for (const op of [{ type: "checklist", checklist }, { type: "budget", budget }]) expect((await t.request("/document", "PATCH", op, owner, 5)).status).toBe(403);
  });
  test("owner and editor rewrite and remove suggestions and comments; participants and viewers cannot", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
    await t.sealByOwner(owner);
    const invite = async (role: string) => t.login((await (await t.request("/grants", "POST", { role, label: role, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json()).url);
    const editor = await invite("editor"), participant = await invite("participant"), viewer = await invite("viewer");
    const doc = async () => (await (await t.request("", "GET", undefined, owner)).json()).document;
    expect((await t.request("/document", "PATCH", { type: "suggest", author: "みどり", body: "夜は星を見たい" }, participant)).status).toBe(200);
    expect((await t.request("/document", "PATCH", { type: "suggest", author: "みどり", body: "朝市に行く" }, participant, 2)).status).toBe(200);
    expect((await t.request("/document", "PATCH", { type: "comment", author: "あおい", body: "集合は何時？" }, participant, 3)).status).toBe(200);
    const before = await doc(), [star, market] = before.suggestions, [question] = before.comments;
    // Only the words change: who wrote it, when, and whether it is in the plan stay.
    expect((await t.request("/document", "PATCH", { type: "rewrite", list: "suggestions", id: star.id, body: " 夜は星を見に行きたい " }, owner, 4)).status).toBe(200);
    expect((await doc()).suggestions[0]).toEqual({ ...star, body: "夜は星を見に行きたい" });
    expect((await t.request("/document", "PATCH", { type: "rewrite", list: "comments", id: question.id, body: "集合は 9 時でいい？" }, editor, 5)).status).toBe(200);
    expect((await doc()).comments).toEqual([{ ...question, body: "集合は 9 時でいい？" }]);
    expect((await t.request("/document", "PATCH", { type: "remove", list: "comments", id: question.id }, editor, 6)).status).toBe(200);
    expect((await doc()).comments).toEqual([]);
    expect((await t.request("/document", "PATCH", { type: "remove", list: "suggestions", id: market.id }, editor, 7)).status).toBe(200);
    const after = await doc(), readme = (await exportFiles(t.created.id, t.seed.spec, after, "2026-09-16T00:00:00Z"))["README.md"]!;
    expect(after.suggestions.map((s: { body: string }) => s.body)).toEqual(["夜は星を見に行きたい"]);
    expect(readme).toContain("- 夜は星を見に行きたい (みどり)"); expect(readme).not.toContain("朝市");
    // A participant may post (participantSuggestions, participantComments) but not change or remove a post; a viewer changes nothing.
    const others = [{ type: "rewrite", list: "suggestions", id: star.id, body: "x" }, { type: "remove", list: "suggestions", id: star.id }, { type: "rewrite", list: "comments", id: star.id, body: "x" }, { type: "remove", list: "comments", id: star.id }];
    for (const cookie of [participant, viewer]) for (const op of others) expect((await t.request("/document", "PATCH", op, cookie, 8)).status).toBe(403);
    // A post that is not there is 404; empty or too long words are the browser's to refuse, a list that holds no posts is 400. Nothing is saved.
    for (const op of [{ type: "rewrite", list: "suggestions", id: market.id, body: "x" }, { type: "remove", list: "comments", id: question.id }, { type: "remove", list: "suggestions", id: "nobody" }]) expect((await t.request("/document", "PATCH", op, owner, 8)).status).toBe(404);
    for (const op of [{ type: "rewrite", list: "suggestions", id: star.id, body: " " }, { type: "rewrite", list: "suggestions", id: star.id, body: "あ".repeat(4001) }]) expect(await refusal(t.request("/document", "PATCH", op, owner, 8))).toBe("browser");
    expect((await t.request("/document", "PATCH", { type: "remove", list: "reflections", id: star.id }, owner, 8)).status).toBe(400);
    expect(await doc()).toMatchObject({ revision: 8, suggestions: [{ id: star.id, body: "夜は星を見に行きたい" }], comments: [] });
    // Nothing on a trip whose 候補・相談 page is not shown, nor after sharing ends.
    const ops = [{ type: "rewrite", list: "suggestions", id: star.id, body: "x" }, { type: "remove", list: "suggestions", id: star.id }];
    const spec = structuredClone(t.seed.spec); spec.navigation = spec.navigation.filter(n => n !== "ideas");
    expect((await t.request("/spec", "PATCH", { spec, confirm: true }, owner, 8)).status).toBe(200);
    for (const op of ops) expect((await t.request("/document", "PATCH", op, owner, 9)).status).toBe(403);
    // Sharing ended with the page shown again: still refused.
    expect((await t.request("/spec", "PATCH", { spec: t.seed.spec, confirm: true }, owner, 9)).status).toBe(200);
    expect((await t.request("/freeze", "POST", { confirm: true }, owner, 10)).status).toBe(200);
    for (const op of ops) expect((await t.request("/document", "PATCH", op, owner, 10)).status).toBe(403);
    expect((await doc()).suggestions).toMatchObject([{ id: star.id, body: "夜は星を見に行きたい" }]);
  });
  test("SQLite persists documents and capability sessions across restart", async () => {
    const directory = mkdtempSync(join(tmpdir(), "capsule-test-")), path = join(directory, "state.sqlite");
    let t = await setup(path);
    try {
      const cookie = await t.login(t.created.url);
      await t.sealByOwner(cookie);
      t.db.close(); dbs.splice(0);
      const db = new LocalD1(path); dbs.push(db);
      const host = new CloudHost({ DB: db, CAPSULE_HMAC_KEY: key, CAPSULE_ORIGIN: origin }, () => now);
      const response = await host.fetch(new Request(`${origin}/v1/c/${t.created.id}?ui=2`, { headers: { Cookie: cookie } }));
      expect(response.status).toBe(200); expect((await response.json()).document.items).toHaveLength(3);
    } finally { dbs.splice(0).forEach(d => d.close()); rmSync(directory, { recursive: true, force: true }); }
  });
});
// The 準備 list and the 費用メモ saved line by line, through the real host, with what is written sealed as a member's browser seals
// it (src/trip-keys.ts sealOperation) and `was` taken from what the host keeps, as the screen holds it (src/list-lines.ts).
describe("saving by lines", () => {
  const conflict = [409, "同じ行を別の人が先に変えました。再読込して内容を確認し、もう一度操作してください"];
  const seeded = () => {
    const seed = testTrip();
    seed.document.budget = [{ id: "b1", title: "宿", amount: 24000, description: "2泊" }, { id: "b2", title: "交通", amount: 3000, description: "" }, { id: "b3", title: "食事", amount: 5000, description: "" }];
    return seed;
  };
  const answer = async (res: Response) => [res.status, (await res.json()).error];
  async function members(seed = seeded()) {
    const t = await setup(undefined, {}, seed), owner = await stepUp(t.request, await t.login(t.created.url)), { trip } = await t.sealByOwner(owner);
    const invite = async (role: string) => t.login((await (await t.request("/grants", "POST", { role, label: role, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json()).url);
    const raw = capsuleAt(t.host, t.created.id);
    // `view`: what a member's screen last read, as the host keeps it (the words in ciphertext).
    const view = async () => (await (await raw("", "GET", undefined, owner)).json()).document as any;
    const was = (v: any, list: "checklist" | "budget", id: string) => lineOf(list, v[list].find((r: { id: string }) => r.id === id));
    const send = async (v: { revision: number }, op: object, cookie = owner) => raw("/document", "PATCH", await sealOperation(trip, t.created.id, 1, op, { suggestions: [] } as never), cookie, v.revision);
    const lines = (list: "checklist" | "budget", put: object[] = [], remove: object[] = []) => ({ type: `${list}-lines`, put, remove });
    const words = async () => (await (await t.request("", "GET", undefined, owner)).json()).document;
    return { ...t, owner, invite, view, was, send, lines, words };
  }

  test("lines: two members: saves of different lines from the same version, at once or one after the other, both stay", async () => {
    const t = await members(), editor = await t.invite("editor");
    expect((await t.send(await t.view(), { type: "check", id: "c1", done: true })).status).toBe(200);
    const v = await t.view();
    const first = [
      t.lines("checklist", [{ id: "c1", title: "集合の時刻を決める", was: t.was(v, "checklist", "c1") }, { id: "o1", title: "傘" }], [{ id: "c2", was: t.was(v, "checklist", "c2") }]),
      t.lines("budget", [{ id: "b1", title: "宿", amount: 30000, description: "2泊", was: t.was(v, "budget", "b1") }, { id: "o2", title: "土産", amount: 1000, description: "" }]),
    ];
    const second = [
      t.lines("checklist", [{ id: "e1", title: "充電器" }], [{ id: "c3", was: t.was(v, "checklist", "c3") }]),
      t.lines("budget", [{ id: "b2", title: "電車", amount: 3000, description: "往復", was: t.was(v, "budget", "b2") }], [{ id: "b3", was: t.was(v, "budget", "b3") }]),
    ];
    for (const op of first) expect((await t.send(v, op)).status).toBe(200);
    // The editor's screen still holds the version from before both.
    for (const op of second) expect((await t.send(v, op, editor)).status).toBe(200);
    const doc = await t.words();
    expect(doc.checklist).toEqual([{ id: "c1", title: "集合の時刻を決める", done: true }, { id: "o1", title: "傘", done: false }, { id: "e1", title: "充電器", done: false }]);
    expect(doc.budget).toEqual([{ id: "b1", title: "宿", amount: 30000, description: "2泊" }, { id: "b2", title: "電車", amount: 3000, description: "往復" }, { id: "o2", title: "土産", amount: 1000, description: "" }]);
    expect(doc.revision).toBe(6);
    const w = await t.view();
    const both = await Promise.all([
      t.send(w, t.lines("checklist", [{ id: "o1", title: "折りたたみ傘", was: t.was(w, "checklist", "o1") }])),
      t.send(w, t.lines("checklist", [{ id: "e1", title: "充電ケーブル", was: t.was(w, "checklist", "e1") }]), editor),
    ]);
    expect(both.map(r => r.status)).toEqual([200, 200]);
    const after = await t.words();
    expect(after.checklist.map((c: { title: string }) => c.title)).toEqual(["集合の時刻を決める", "折りたたみ傘", "充電ケーブル"]);
    expect(after.revision).toBe(8);
  });

  // The same line changed first: nothing of the later save is written, the lines it did not clash on included.
  for (const list of ["checklist", "budget"] as const) {
    const id = list === "checklist" ? ["c1", "c2", "c3"] as const : ["b1", "b2", "b3"] as const;
    // The later member's words, and the earlier one's: a 費用 line changed in its amount or its description alone has changed.
    const row = (of: string, mine: string) => list === "checklist" ? { id: of, title: mine } : { id: of, title: mine, amount: 100, description: "" };
    const theirs = (v: any, t: Awaited<ReturnType<typeof members>>) => list === "checklist" ? [{ id: id[0], title: "先の人の題", was: t.was(v, list, id[0]) }] : [{ id: id[0], title: "宿", amount: 99, description: "2泊", was: t.was(v, list, id[0]) }];
    for (const how of ["change then change", "change then remove", "remove then change", "one of several"] as const) {
      test(`lines: the same line (${list}, ${how}): 409 with its reason, the list and the version as they were`, async () => {
        const t = await members(), v = await t.view();
        const earlier = how === "remove then change" ? t.lines(list, [], [{ id: id[0], was: t.was(v, list, id[0]) }]) : t.lines(list, theirs(v, t));
        expect((await t.send(v, earlier)).status).toBe(200);
        const mine = { ...row(id[0], "後の人の題"), was: t.was(v, list, id[0]) };
        const later = how === "change then remove" ? t.lines(list, [], [{ id: id[0], was: t.was(v, list, id[0]) }])
          : how === "one of several" ? t.lines(list, [{ ...row(id[1], "ほかの行"), was: t.was(v, list, id[1]) }, row("new", "足した行"), mine], [{ id: id[2], was: t.was(v, list, id[2]) }])
          : t.lines(list, [mine]);
        const before = await t.view();
        expect(await answer(await t.send(v, later))).toEqual(conflict);
        expect(await t.view()).toEqual(before);
      });
    }
    test(`lines: the same line (${list}): a new line under an id already there is refused; a line already removed is removed again quietly`, async () => {
      const t = await members(), v = await t.view();
      const before = await t.view();
      expect(await answer(await t.send(v, t.lines(list, [row(id[0], "同じ id")])))).toEqual(conflict);
      expect(await t.view()).toEqual(before);
      const remove = t.lines(list, [], [{ id: id[0], was: t.was(v, list, id[0]) }]);
      for (const _ of [1, 2]) expect((await t.send(v, remove)).status).toBe(200);
      expect((await t.view())[list].map((r: { id: string }) => r.id)).toEqual([id[1], id[2]]);
    });
  }

  test("lines: roles: only the owner and editors save lines, and not once sharing has ended or on a page not shown", async () => {
    const t = await members(), participant = await t.invite("participant"), viewer = await t.invite("viewer"), editor = await t.invite("editor");
    const v = await t.view();
    const asks = [
      t.lines("checklist", [{ id: "c1", title: "x", was: t.was(v, "checklist", "c1") }]), t.lines("checklist", [{ id: "n", title: "x" }]), t.lines("checklist", [], [{ id: "c1", was: t.was(v, "checklist", "c1") }]),
      t.lines("budget", [{ id: "b1", title: "x", amount: 1, description: "", was: t.was(v, "budget", "b1") }]), t.lines("budget", [{ id: "n", title: "x", amount: 1, description: "" }]), t.lines("budget", [], [{ id: "b1", was: t.was(v, "budget", "b1") }]),
    ];
    const refusedAll = async (cookie: string, error: string) => {
      const before = await t.view();
      for (const op of asks) expect(await answer(await t.send(before, op, cookie))).toEqual([403, error]);
      expect(await t.view()).toEqual(before);
    };
    await refusedAll(participant, "確定旅程の編集はオーナー・編集者のみです");
    await refusedAll(viewer, "読み取り専用です");
    // After the trip a participant adds memories only; the editor still saves lines.
    const during = now; now = +new Date("2026-09-28T00:00:00Z");
    await refusedAll(participant, "旅行後は思い出のみ追記できます");
    expect((await t.send(await t.view(), t.lines("checklist", [{ id: "late", title: "返すもの" }]), editor)).status).toBe(200);
    now = during;
    expect((await t.request("/freeze", "POST", { confirm: true }, await stepUp(t.request, t.owner), (await t.words()).revision)).status).toBe(200);
    await refusedAll(t.owner, "読み取り専用です");
    const seed = seeded(); seed.spec.navigation = seed.spec.navigation.filter(id => id !== "check" && id !== "budget");
    const hidden = await members(seed), w = await hidden.view();
    for (const op of [hidden.lines("checklist", [{ id: "n", title: "x" }]), hidden.lines("budget", [{ id: "n", title: "x", amount: 1, description: "" }])]) expect(await answer(await hidden.send(w, op))).toEqual([403, "このモジュールは無効です"]);
    expect(await hidden.view()).toEqual(w);
  });

  test("check: a stale version: a tick lands after another member changed the plan, and that change stays", async () => {
    const t = await members(), participant = await t.invite("participant"), other = await t.invite("participant");
    const v = await t.view();
    expect((await t.send(v, { type: "notes", body: "集合は改札" })).status).toBe(200);
    expect((await t.send(await t.view(), { type: "drop", id: "walk" })).status).toBe(200);
    expect((await t.send(v, { type: "check", id: "c1", done: true }, participant)).status).toBe(200);
    const both = await Promise.all([t.send(v, { type: "check", id: "c2", done: true }, participant), t.send(v, { type: "check", id: "c3", done: true }, other)]);
    expect(both.map(r => r.status)).toEqual([200, 200]);
    const doc = await t.words();
    expect(doc.checklist.map((c: { done: boolean }) => c.done)).toEqual([true, true, true]);
    expect([doc.notes, doc.items.map((i: { id: string }) => i.id), doc.revision]).toEqual(["集合は改札", ["arrival", "dinner"], 6]);
  });
});

describe("who may hand out which invite", () => {
  const roles = ["owner", "editor", "participant", "viewer"] as const;
  // The table (src/cloud-host.ts canIssue): no role hands out one stronger than its own.
  const table: Record<string, string[]> = { owner: [...roles], editor: ["viewer"], participant: [], viewer: [] };
  const hand = (t: Awaited<ReturnType<typeof setup>>, cookie: string, role: string, extra: object = {}) =>
    t.request("/grants", "POST", { role, label: role, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true, ...extra }, cookie);
  // An owner, and one browser in each other role (two editors), each with a passkey checked just now.
  async function seats() {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
    await t.sealByOwner(owner);
    const editors = await (await hand(t, owner, "editor", { seats: 2 })).json();
    const a = await stepUp(t.request, await t.login(editors.url)), b = await stepUp(t.request, await t.login(editors.url));
    const p = await stepUp(t.request, await t.login((await (await hand(t, owner, "participant")).json()).url));
    const v = await stepUp(t.request, await t.login((await (await hand(t, owner, "viewer")).json()).url));
    const list = async (cookie = owner) => (await (await t.request("/grants", "GET", undefined, cookie)).json()) as any[];
    const [first, second] = (await list()).find(g => g.id === editors.grantId).members;
    return { t, owner, a, b, p, v, list, aId: first.id as string, bId: second.id as string };
  }
  test("every cell of the table", async () => {
    const s = await seats(), by: Record<string, string> = { owner: s.owner, editor: s.a, participant: s.p, viewer: s.v };
    for (const from of roles) for (const to of roles) {
      const r = await hand(s.t, by[from]!, to);
      expect([from, to, r.status]).toEqual([from, to, table[from]!.includes(to) ? 201 : 403]);
    }
  });
  test("an invite remembers who handed it out; an editor lists, rotates and revokes only its own", async () => {
    const s = await seats();
    const mine = await (await hand(s.t, s.a, "viewer")).json(), theirs = await (await hand(s.t, s.b, "viewer")).json(), owners = await (await hand(s.t, s.owner, "viewer")).json();
    const listed = await s.list();
    expect(listed.find(g => g.id === mine.grantId).issuedBy).toEqual({ id: s.aId, label: "メンバー2" });
    const self = listed.find(g => g.id === s.t.created.grantId).members[0];
    expect(listed.find(g => g.id === owners.grantId).issuedBy).toEqual({ id: self.id, label: self.label });
    // The owner seat handed out at publishing has no one in the trip behind it.
    expect(listed.find(g => g.id === s.t.created.grantId).issuedBy).toBeNull();
    expect((await s.list(s.a)).map(g => g.id)).toEqual([mine.grantId]);
    expect((await s.t.request("/grants", "GET", undefined, s.p)).status).toBe(403);
    expect((await s.t.request("/grants", "GET", undefined, s.v)).status).toBe(403);
    // Rotating is replacing: only for the one who handed it out, or the owner.
    expect((await hand(s.t, s.a, "viewer", { rotate: theirs.grantId })).status).toBe(403);
    expect((await hand(s.t, s.a, "viewer", { rotate: owners.grantId })).status).toBe(403);
    const rotated = await hand(s.t, s.a, "viewer", { rotate: mine.grantId }); expect(rotated.status).toBe(201);
    const next = (await rotated.json()).grantId;
    // Revoking: the one who handed it out and the owner; any other member is refused, and nothing changes.
    expect((await s.t.request("/revoke", "POST", { id: next, confirm: true }, s.b)).status).toBe(403);
    expect((await s.t.request("/revoke", "POST", { id: next, confirm: true }, s.p)).status).toBe(403);
    expect((await s.t.request("/revoke", "POST", { id: owners.grantId, confirm: true }, s.a)).status).toBe(403);
    expect((await s.list()).find(g => g.id === next).revoked).toBeNull();
    expect((await s.t.request("/revoke", "POST", { id: next, confirm: true }, s.a)).status).toBe(200);
    expect((await s.t.request("/revoke", "POST", { id: theirs.grantId, confirm: true }, s.owner)).status).toBe(200);
    // A member who came in by an editor's invite: removed by that editor or the owner only.
    const invite = await (await hand(s.t, s.a, "viewer", { seats: 2 })).json(), one = await s.t.login(invite.url), two = await s.t.login(invite.url);
    const [m1, m2] = (await s.list(s.a)).find(g => g.id === invite.grantId).members;
    expect((await s.t.request("/revoke", "POST", { member: m1.id, confirm: true }, s.b)).status).toBe(403);
    expect((await s.t.request("/revoke", "POST", { member: m1.id, confirm: true }, s.a)).status).toBe(200);
    expect((await s.t.request("/revoke", "POST", { member: m2.id, confirm: true }, s.owner)).status).toBe(200);
    expect((await s.t.request("", "GET", undefined, one)).status).toBe(401);
    expect((await s.t.request("", "GET", undefined, two)).status).toBe(401);
  });
  // Handing the owner seat over by rotating its invite removes the seat that handed out every invite so far: the new owner
  // sees them, and the handover invite, as handed out by a removed member, and may revoke any of them.
  test("an owner seat handed over by rotation leaves its invites to the new owner", async () => {
    const s = await seats(), viewer = await (await hand(s.t, s.owner, "viewer")).json();
    await s.t.handKey(s.a);  // an owner seat is handed over only while another seat holds the trip key
    const handed = await (await hand(s.t, s.owner, "owner", { rotate: s.t.created.grantId })).json(), next = await stepUp(s.t.request, await s.t.login(handed.url));
    const listed = await s.list(next), gone = { id: expect.any(String), label: "（失効したメンバー）" };
    expect(listed.find(g => g.id === viewer.grantId).issuedBy).toEqual(gone);
    expect(listed.find(g => g.id === handed.grantId).issuedBy).toEqual(gone);
    expect((await s.t.request("/revoke", "POST", { id: viewer.grantId, confirm: true }, next)).status).toBe(200);
  });
  test("an invite stays when the member who handed it out is removed", async () => {
    const s = await seats(), invite = await (await hand(s.t, s.a, "viewer")).json(), viewer = await s.t.login(invite.url);
    expect((await s.t.request("/revoke", "POST", { member: s.aId, confirm: true }, s.owner)).status).toBe(200);
    expect((await s.t.request("", "GET", undefined, viewer)).status).toBe(200);
    const kept = (await s.list()).find(g => g.id === invite.grantId);
    expect(kept).toMatchObject({ revoked: null, issuedBy: { id: s.aId, label: "（失効したメンバー）" } });
    expect((await s.t.request("/revoke", "POST", { id: invite.grantId, confirm: true }, s.owner)).status).toBe(200);
    expect((await s.t.request("", "GET", undefined, viewer)).status).toBe(401);
  });
});
describe("lifecycle and deletion", () => {
  test("Japan day boundaries, reflection and freeze without a job", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
    await t.sealByOwner(owner);
    const grant = await (await t.request("/grants", "POST", { role: "participant", label: "p", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json();
    const participant = await t.login(grant.url);
    now = +new Date("2026-09-26T14:59:59Z");
    expect(stateOf(t.seed.spec, null, now)).toBe("active");
    now += 1000;
    expect((await (await t.request("", "GET", undefined, participant)).json()).state).toBe("reflection");
    expect((await t.request("/document", "PATCH", { type: "check", id: "c3", done: true }, participant)).status).toBe(403);
    expect((await t.request("/document", "PATCH", { type: "reflect", author: "参加者", body: "楽しかった" }, participant)).status).toBe(200);
    now = +new Date("2026-10-03T15:00:00Z");
    expect((await (await t.request("", "GET", undefined, participant)).json()).state).toBe("frozen");
    expect((await t.request("/document", "PATCH", { type: "reflect", author: "参加者", body: "追記" }, participant, 2)).status).toBe(403);
    now = +new Date(t.seed.spec.lifecycle.purgeAt);
    expect((await t.request("", "GET", undefined, participant)).status).toBe(410);
    await t.host.store.sweep(now);
    const rows = t.db.db.query("SELECT * FROM trip_capsules").all() as any[];
    expect(rows).toHaveLength(1); expect(rows[0].payload).toBeNull(); expect(rows[0].owner_key).toBeNull();
    expect(JSON.stringify(rows)).not.toContain("テスト旅行");
  });
  test("a capsule past purgeAt is unreadable before the sweep runs; the sweep erases it", async () => {
    const t = await setup(), owner = await t.login(t.created.url);
    now = +new Date(t.seed.spec.lifecycle.purgeAt);
    expect((await t.request("", "GET", undefined, owner)).status).toBe(410);
    expect((await t.request("/grants", "GET", undefined, owner)).status).toBe(410);
    expect((t.db.db.query("SELECT payload FROM trip_capsules").get() as any).payload).not.toBeNull();
    await t.host.store.sweep(now);
    expect((t.db.db.query("SELECT payload, purged_at FROM trip_capsules").get() as any)).toEqual({ payload: null, purged_at: now });
    await t.host.store.sweep(now + 31 * 86400000);
    expect(t.db.db.query("SELECT * FROM trip_capsules").all()).toHaveLength(0);
  });
});
describe("invite history", () => {
  // The history lines as they are shown, without their times.
  const history = async (t: Awaited<ReturnType<typeof setup>>, cookie: string) => { const r = await t.request("/history", "GET", undefined, cookie); expect(r.status).toBe(200); return (await r.json() as Array<{ at: number }>).map(({ at, ...rest }) => rest); };
  const invite = async (t: Awaited<ReturnType<typeof setup>>, owner: string, role: string, label: string, rotate?: string) => { const r = await t.request("/grants", "POST", { role, label, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true, ...(rotate ? { rotate } : {}) }, owner); expect(r.status).toBe(201); return await r.json() as { url: string; grantId: string }; };
  test("invite history records who issued, rotated and revoked which role", async () => {
    // A sealed trip's lines name the invite and the seats by id, never by name (spec「5.2 暗号化するもの・平文に残すもの」, `Audit`).
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
    await t.sealByOwner(owner);
    const seat = async (cookie: string) => (await (await t.request("", "GET", undefined, cookie)).json()).self.id as string, device = "不明な端末", by = { seat: await seat(owner), device };
    const first = await invite(t, owner, "participant", "履歴テスト"), firstSeat = await seat(await t.login(first.url));
    const second = await invite(t, owner, "participant", "交換後", first.grantId); await t.login(second.url);
    const member = (await (await t.request("/grants", "GET", undefined, owner)).json()).find((g: any) => g.id === second.grantId).members[0];
    expect((await t.request("/revoke", "POST", { member: member.id, confirm: true }, owner)).status).toBe(200);
    const viewer = await invite(t, owner, "viewer", "閲覧用");
    expect((await t.request("/revoke", "POST", { id: viewer.grantId, confirm: true }, owner)).status).toBe(200);
    expect((await t.request("/freeze", "POST", { confirm: true }, owner)).status).toBe(200);
    // Passkey checks and reading are in the record too, but not in the history.
    expect(await history(t, owner)).toEqual([
      { event: "freeze", ...by },
      { event: "revoke", role: "viewer", grant: viewer.grantId, ...by },
      { event: "grants", role: "viewer", grant: viewer.grantId, ...by },
      { event: "revoke-member", role: "participant", grant: second.grantId, member: member.id, ...by },
      { event: "sessions", role: "participant", grant: second.grantId, seat: member.id, device },
      { event: "rotate", role: "participant", grant: second.grantId, ...by },
      { event: "sessions", role: "participant", grant: first.grantId, seat: firstSeat, device },
      { event: "grants", role: "participant", grant: first.grantId, ...by },
      // Before the seal: its names were dropped then, as the line names no seat to seal them against (#712).
      { event: "sessions", role: "owner", device },
      { event: "publish" },
    ]);
    // The publisher replaces the owner invite: the new owner sees who did.
    const recovered = await t.request("/recover", "POST", { confirm: true }); expect(recovered.status).toBe(201);
    const handed = await recovered.json(), next = await t.login(handed.url);
    expect((await history(t, next)).slice(0, 2)).toEqual([{ event: "sessions", role: "owner", grant: handed.grantId, seat: await seat(next), device }, { event: "recover", role: "owner", by: "発行者" }]);
  });
  test("invite history is for the owner only", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
    await t.sealByOwner(owner);
    for (const role of ["editor", "participant", "viewer"]) {
      const cookie = await t.login((await invite(t, owner, role, role)).url);
      expect((await t.request("/history", "GET", undefined, cookie)).status).toBe(403);
    }
    expect((await t.request("/history")).status).toBe(401);
  });
  test("invite history holds no secret", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
    await t.sealByOwner(owner);
    const links = [t.created.url, (await invite(t, owner, "participant", "秘密なし")).url], member = await t.login(links[1]!);
    const shown = await (await t.request("/history", "GET", undefined, owner)).text();
    const c = JSON.parse((await t.host.store.get(t.host.digest(t.created.id)))!.payload!), stored = JSON.stringify(c.audit);
    const secrets = [...links.map(u => new URLSearchParams(new URL(u).hash.slice(1)).get("k")!), ...c.grants.map((g: any) => g.digest), ...c.sessions.map((s: any) => s.digest), ...[owner, member].map(k => k.split("=")[1]!)];
    expect(secrets.length).toBe(8);
    for (const secret of secrets) { expect(shown).not.toContain(secret); expect(stored).not.toContain(secret); }
    // The invite's name is not in the history of a sealed trip; its id is.
    expect(shown).not.toContain("秘密なし"); expect(shown).toContain(c.grants.at(-1).id);
  });
  test("invite history reads older records without role or name", async () => {
    const t = await setup(), owner = await t.login(t.created.url);
    await t.sealByOwner(owner);
    const row = (await t.host.store.get(t.host.digest(t.created.id)))!, c = JSON.parse(row.payload!);
    c.audit = [{ event: "publish", at: 1 }, { event: "grants", at: 2 }, { event: "document", at: 3 }];
    expect(await t.host.store.save(row, JSON.stringify(c), row.purge_at, now)).toBe(true);
    const r = await t.request("/history", "GET", undefined, owner);
    expect(r.status).toBe(200); expect(await r.json()).toEqual([{ event: "grants", at: 2 }, { event: "publish", at: 1 }]);
  });
});
describe("spec and portable exports", () => {
  test("seed validates, dates and module references have semantic checks", () => {
    const { spec, document } = testTrip();
    expect(validate(spec, document, now).document.items.length).toBe(3);
    expect(() => validate({ ...spec, trip: { ...spec.trip, endsOn: "2026-02-31" } }, document, now)).toThrow();
    expect(() => validate({ ...spec, lifecycle: { ...spec.lifecycle, purgeAt: "2028-01-01T00:00:00Z" } }, document, now)).toThrow();
    expect(() => validate({ ...spec, navigation: ["unknown"] }, document, now)).toThrow();
  });
  // aws/verify-expiry.ts builds exactly this shape to watch a real deadline pass, without any "short deadline" flag
  // in the schema or the host. If the rule ever tightens, that script breaks silently on AWS; this fails here instead.
  test("a finished trip can still be published with a deadline minutes away, and it is in its reflection window", () => {
    const day = (back: number) => new Date(now - back * 86400000).toISOString().slice(0, 10);
    const { spec, document } = emptyTrip(day(3), day(2), "期限確認用");
    const purgeAt = new Date(now + 6 * 60000).toISOString();
    const lived = { ...spec, lifecycle: { reflectionDays: 30, purgeAt } };
    expect(validate(lived, document, now).spec.lifecycle.purgeAt).toBe(purgeAt);
    expect(stateOf(validate(lived, document, now).spec, null, now)).toBe("reflection");
    // The deadline must still land on a later date than the last day of the trip.
    expect(() => validate({ ...spec, lifecycle: { reflectionDays: 30, purgeAt: `${day(2)}T23:59:59Z` } }, document, now)).toThrow();
  });
  test("snapshot exports are deterministic, escaped and have correct hashes and confirmed calendar events", async () => {
    const { spec, document } = testTrip(); document.notes = "<script>alert(1)</script>";
    document.reflections.push({ id: "r1", author: "a", body: "unselected memory", createdAt: "2026-09-27T00:00:00Z", included: false });
    const a = await exportFiles("id", spec, document, "2026-09-16T00:00:00Z"), b = await exportFiles("id", spec, document, "2026-09-16T00:00:00Z");
    expect(a).toEqual(b); expect(zip(a)).toEqual(zip(b));
    expect(a["index.html"]).not.toContain("<script>"); expect(a["index.html"]).toContain("&lt;script&gt;");
    expect(a["README.md"]).not.toContain("unselected memory"); expect(a["trip.json"]).toContain("unselected memory");
    expect(a["calendar.ics"]).toContain("DTSTART:20260925T100000Z");
    expect(a["calendar.ics"]).not.toContain("SUMMARY:公園の散歩");
    for (const line of a["calendar.ics"]!.split("\r\n")) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
    const manifest = JSON.parse(a["manifest.json"]!);
    for (const [name, hash] of Object.entries(manifest.files as Record<string, string>)) expect(createHash("sha256").update(a[name]!).digest("hex")).toBe(hash);
    expect(Buffer.from(zip(a)).readUInt32LE(0)).toBe(0x04034b50);
  });
});
// The browser seals a private entry's words (src/private-entries.ts); here any `v1.` text stands in, the host never opens it.
const seal = (text: string) => `v1.${Buffer.from(`sealed:${text}`).toString("base64url")}`;  // never empty, as AES-GCM output is not
// A seat's first passkey counts as its check (stepUp), after which it may hand in its wrapped memo key.
async function withKey(request: Send, cookie: string, wrapped = seal(`key-${cookie.slice(-8)}`)) {
  await stepUp(request, cookie); expect((await request("/private", "PATCH", { type: "key", wrapped }, cookie)).status).toBe(200); return cookie;
}
describe("個人用の予定・日記", () => {
  // Every role may keep entries of its own seat; nobody else reads them, and they are not part of the shared trip.
  // `sealed`: false for a plain trip, the host's own copies of which are checked too.
  const members = async (t: Awaited<ReturnType<typeof setup>>, sealed = true) => {
    const owner = await stepUp(t.request, await t.login(t.created.url));
    if (sealed) await t.sealByOwner(owner);
    await withKey(t.request, owner);
    const login = async (role: string) => withKey(t.request, await t.login((await (await t.request("/grants", "POST", { role, label: role, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json()).url));
    return { owner, editor: await login("editor"), participant: await login("participant"), other: await login("participant"), viewer: await login("viewer") };
  };
  const entry = (id: string, marker: string, extra: Record<string, unknown> = {}) => ({ id, kind: "item", day: "2026-09-25", startsAt: "2026-09-25T10:00:00+09:00", title: seal(`題${marker}`), body: seal(`本文${marker}`), ...extra });
  const put = (t: Awaited<ReturnType<typeof setup>>, cookie: string, e: unknown) => t.request("/private", "PATCH", { type: "put", entry: e }, cookie);
  const payload = (t: Awaited<ReturnType<typeof setup>>) => (t.db.db.query("SELECT payload FROM trip_capsules").get() as { payload: string }).payload;
  test("an entry is read by its own seat only: never by another member, the owner or an editor", async () => {
    const t = await setup(), m = await members(t), marker = seal("本文ひみつのしるし");
    const saved = await put(t, m.participant, entry("p1", "ひみつのしるし"));
    expect(saved.status).toBe(200);
    expect((await saved.json()).private).toMatchObject([{ id: "p1", title: seal("題ひみつのしるし"), body: marker, createdAt: "2026-09-16T00:00:00.000Z" }]);
    expect((await (await t.request("", "GET", undefined, m.participant)).json()).private.map((e: any) => e.id)).toEqual(["p1"]);
    for (const cookie of [m.owner, m.editor, m.other, m.viewer]) {
      const r = await t.request("", "GET", undefined, cookie); expect(r.status).toBe(200);
      const text = await r.text(); expect(text).not.toContain(marker); expect(JSON.parse(text).private).toEqual([]);
    }
    // The owner's list of members does not carry them either.
    expect(await (await t.request("/grants", "GET", undefined, m.owner)).text()).not.toContain(marker);
  });
  test("every role writes, edits and removes its own entries, a viewer too, without moving the trip's revision", async () => {
    const t = await setup(), m = await members(t);
    const before = await t.request("", "GET", undefined, m.viewer), revision = (await before.json()).document.revision, etag = before.headers.get("ETag");
    for (const [i, cookie] of Object.values(m).entries()) expect((await put(t, cookie, entry(`e${i}`, `${i}`))).status).toBe(200);
    // A diary has no time; it comes after the day's timed entries. An entry put again is replaced, keeping when it was made.
    now += 60000;
    expect((await put(t, m.viewer, { id: "d1", kind: "diary", day: "2026-09-25", title: seal(""), body: seal("日記") })).status).toBe(200);
    expect((await put(t, m.viewer, entry("early", "朝", { startsAt: "2026-09-25T07:00:00+09:00" }))).status).toBe(200);
    now += 60000;
    const edited = await (await put(t, m.viewer, { id: "d1", kind: "diary", day: "2026-09-25", title: seal(""), body: seal("書き直した日記") })).json();
    expect(edited.private.map((e: any) => e.id)).toEqual(["early", "e4", "d1"]);
    expect(edited.private[2]).toMatchObject({ body: seal("書き直した日記"), createdAt: "2026-09-16T00:01:00.000Z", updatedAt: "2026-09-16T00:02:00.000Z" });
    const removed = await (await t.request("/private", "PATCH", { type: "remove", id: "early" }, m.viewer)).json();
    expect(removed.private.map((e: any) => e.id)).toEqual(["e4", "d1"]);
    // Neither If-Match nor a new revision: the others' screens see nothing changed.
    const after = await t.request("", "GET", undefined, m.viewer);
    expect((await after.json()).document.revision).toBe(revision); expect(after.headers.get("ETag")).toBe(etag);
    expect((await t.host.fetch(new Request(`${origin}/v1/c/${t.created.id}/private?ui=2`, { method: "PATCH", headers: { Origin: origin, "Content-Type": "application/json", Cookie: m.participant }, body: JSON.stringify({ type: "remove", id: "e2" }) }))).status).toBe(200);
    expect((await t.request("/private", "PATCH", { type: "put", entry: entry("x", "x") }, m.owner, 1, "https://evil.example")).status).toBe(403);
    expect((await t.request("/private", "PATCH", { type: "put", entry: entry("x", "x") })).status).toBe(401);
  });
  test("a passkey brings the entries back to the seat; revoking the member erases them from what is stored", async () => {
    const t = await setup(), m = await members(t), marker = seal("題失効で消えるしるし"), device = devices.get(m.participant)!;
    const challenge = async () => (await (await t.request("/passkey/challenge", "POST", {})).json()).challenge as string;
    expect((await put(t, m.participant, entry("p1", "失効で消えるしるし"))).status).toBe(200);
    device.setCounter(1); const back = await challenge();
    const returned = await t.request("/passkey/session", "POST", { challenge: back, id: device.id, ...device.assert(back) }); expect(returned.status).toBe(200);
    const again = returned.headers.get("Set-Cookie")!.split(";")[0]!, read = await (await t.request("", "GET", undefined, again)).json();
    expect(read.private.map((e: any) => e.title)).toEqual([marker]); expect(read.privateKey).toBe(seal(`key-${m.participant.slice(-8)}`));
    expect(payload(t)).toContain(marker);
    const seat = (await (await t.request("/grants", "GET", undefined, m.owner)).json()).flatMap((g: any) => g.members).find((x: any) => x.label !== "オーナー" && JSON.parse(payload(t)).private?.[x.id]);
    expect((await t.request("/revoke", "POST", { member: seat.id, confirm: true }, m.owner)).status).toBe(200);
    expect(payload(t)).not.toContain(marker); expect(JSON.parse(payload(t)).private?.[seat.id]).toBeUndefined();
    // Revoking an invite takes its members' entries too.
    expect((await put(t, m.other, entry("o1", "招待の失効で消えるしるし"))).status).toBe(200);
    const grant = (await (await t.request("/grants", "GET", undefined, m.owner)).json()).find((g: any) => g.role === "participant" && g.members.length);
    expect((await t.request("/revoke", "POST", { id: grant.id, confirm: true }, m.owner)).status).toBe(200);
    expect(payload(t)).not.toContain(seal("題招待の失効で消えるしるし"));
  });
  test("written after the trip too, not once sharing has ended, and gone with the capsule", async () => {
    const t = await setup(), m = await members(t);
    now = +new Date("2026-09-26T15:00:00Z");
    expect((await (await t.request("", "GET", undefined, m.participant)).json()).state).toBe("reflection");
    expect((await put(t, m.participant, entry("r1", "旅行後"))).status).toBe(200);
    now = +new Date("2026-10-03T15:00:00Z");
    expect((await (await t.request("", "GET", undefined, m.participant)).json()).state).toBe("frozen");
    expect((await put(t, m.participant, entry("r2", "終了後"))).status).toBe(403);
    expect((await t.request("/private", "PATCH", { type: "remove", id: "r1" }, m.participant)).status).toBe(403);
    // The owner's freeze: the other seats go at once, and with them their entries.
    now = +new Date("2026-09-26T15:00:00Z");
    const u = await setup(), n = await members(u);
    expect((await put(u, n.participant, entry("f1", "凍結で消えるしるし"))).status).toBe(200);
    expect((await put(u, n.owner, entry("f2", "オーナーのしるし"))).status).toBe(200);
    expect((await u.request("/freeze", "POST", { confirm: true }, n.owner)).status).toBe(200);
    expect(payload(u)).not.toContain(seal("題凍結で消えるしるし")); expect(payload(u)).toContain(seal("題オーナーのしるし"));
    expect((await put(u, n.owner, entry("f3", "x"))).status).toBe(403);
    expect((await u.request("/purge", "POST", { title: u.seed.spec.title }, n.owner)).status).toBe(200);
    expect((await put(u, n.owner, entry("f4", "x"))).status).toBe(410);
  });
  test("outside the trip's dates or on a day that does not exist, or past 100 entries, is refused", async () => {
    const t = await setup(), m = await members(t);
    const error = async (r: Response) => [r.status, (await r.json()).error];
    expect(await error(await put(t, m.participant, entry("a", "x", { day: "2026-09-27", startsAt: undefined })))).toEqual([400, "旅行期間の日付を指定してください"]);
    expect(await error(await put(t, m.participant, entry("a", "x", { day: "2026-09-23", startsAt: undefined })))).toEqual([400, "旅行期間の日付を指定してください"]);
    for (let i = 1; i <= 100; i++) expect((await put(t, m.participant, entry(`n${i}`, `${i}`))).status).toBe(200);
    expect(await error(await put(t, m.participant, entry("n101", "x")))).toEqual([400, "個人メモは100件までです"]);
    // A day that does not exist is refused as a malformed entry, even one that sorts between the trip's first and last days; a
    // real day gets as far as the seat's key (this seat has none).
    const t2 = await setup(); const month = emptyTrip("2026-09-29", "2026-10-02", "月をまたぐ旅行");
    const crossing = await (await t2.host.fetch(new Request(origin + "/v1/publish", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ ...month, confirm: true }) }))).json();
    const there = capsuleAt(t2.host, crossing.id), cookie = await stepUp(there, (await there("/sessions", "POST", { secret: new URL(crossing.url).hash.slice(3) })).headers.get("Set-Cookie")!.split(";")[0]!);
    await sealedTrip(there, crossing.id, cookie);
    const diaryOn = (day: string) => there("/private", "PATCH", { type: "put", entry: { id: "d", kind: "diary", day, title: seal(""), body: seal("日記") } }, cookie);
    expect(await error(await diaryOn("2026-09-31"))).toEqual([400, "入力内容を確認してください"]); expect(await error(await diaryOn("2026-09-30"))).toEqual([400, "自分だけのメモの鍵がありません"]);
    // Replacing one of the hundred is still allowed; another seat has its own hundred.
    expect((await put(t, m.participant, entry("n1", "書き直し"))).status).toBe(200);
    expect((await put(t, m.other, entry("n100", "x"))).status).toBe(200);
  });
  test("apply は何件もまとめて入れ替え、1 件でも通らなければ何も変えない", async () => {
    // What a chat's answer changes at once (#427): all of it goes in, or none of it.
    const t = await setup(), m = await members(t);
    const apply = (cookie: string, put: unknown[], remove: string[] = []) => t.request("/private", "PATCH", { type: "apply", put, remove }, cookie);
    const ids = async (cookie: string) => (await (await t.request("", "GET", undefined, cookie)).json()).private.map((e: any) => e.id);
    expect((await put(t, m.participant, entry("keep", "残る"))).status).toBe(200);
    expect((await put(t, m.participant, entry("gone", "消える", { startsAt: "2026-09-25T09:00:00+09:00" }))).status).toBe(200);
    expect((await put(t, m.other, entry("theirs", "他人"))).status).toBe(200);
    const before = await t.request("", "GET", undefined, m.participant), revision = (await before.json()).document.revision, etag = before.headers.get("ETag");
    now += 60000;
    const applied = await apply(m.participant, [entry("a1", "朝", { startsAt: "2026-09-25T07:00:00+09:00" }), { id: "d1", kind: "diary", day: "2026-09-25", title: seal(""), body: seal("日記") }, entry("keep", "直した")], ["gone"]);
    expect(applied.status).toBe(200);
    const list = (await applied.json()).private;
    expect(list.map((e: any) => e.id)).toEqual(["a1", "keep", "d1"]);
    expect(list[1]).toMatchObject({ title: seal("題直した"), createdAt: "2026-09-16T00:00:00.000Z", updatedAt: "2026-09-16T00:01:00.000Z" });
    const after = await t.request("", "GET", undefined, m.participant);
    expect((await after.json()).document.revision).toBe(revision); expect(after.headers.get("ETag")).toBe(etag);
    expect(await ids(m.other)).toEqual(["theirs"]);
    // One entry outside the trip's dates, one id twice, or more than a hundred in the end: refused, and nothing changed.
    const error = async (r: Response) => [r.status, (await r.json()).error];
    expect(await error(await apply(m.participant, [entry("b1", "x"), entry("b2", "x", { day: "2026-09-27", startsAt: undefined })], ["a1"]))).toEqual([400, "旅行期間の日付を指定してください"]);
    expect(await error(await apply(m.participant, [entry("b1", "x"), entry("b1", "y")]))).toEqual([400, "同じ項目が2回あります"]);
    expect(await error(await apply(m.participant, [entry("b1", "x")], ["b1"]))).toEqual([400, "同じ項目が2回あります"]);
    expect(await error(await apply(m.participant, Array.from({ length: 98 }, (_, i) => entry(`n${i}`, `${i}`))))).toEqual([400, "個人メモは100件までです"]);
    expect(await ids(m.participant)).toEqual(["a1", "keep", "d1"]);
    // Removing makes room in the same apply: 3 - 1 + 98 = 100.
    expect((await apply(m.participant, Array.from({ length: 98 }, (_, i) => entry(`n${i}`, `${i}`)), ["d1"])).status).toBe(200);
    expect(await ids(m.participant)).toHaveLength(100);
    // A seat without its key, and after sharing has ended.
    const u = await setup(), owner = await stepUp(u.request, await u.login(u.created.url));
    await u.sealByOwner(owner);
    const bare = await u.login((await (await u.request("/grants", "POST", { role: "viewer", label: "v", expiresAt: u.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json()).url);
    const refused = await u.request("/private", "PATCH", { type: "apply", put: [entry("k", "x")], remove: [] }, bare);
    expect(refused.status).toBe(400); expect((await refused.json()).error).toBe("自分だけのメモの鍵がありません");
    now = +new Date("2026-10-03T15:00:00Z");
    expect((await apply(m.participant, [entry("late", "x")])).status).toBe(403);
  });
});
describe("footprints", () => {
  // Every member reads the trip's footprints; all but a viewer leave them, during the trip only. The clock is put inside the trip.
  // Seats are named in the order they joined: オーナー, then メンバー2 (editor), 3 (participant), 4 (other), 5 (viewer).
  const members = async (t: Awaited<ReturnType<typeof setup>>) => {
    const owner = await stepUp(t.request, await t.login(t.created.url));
    await t.sealByOwner(owner);
    const login = async (role: string) => t.login((await (await t.request("/grants", "POST", { role, label: role, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json()).url);
    return { owner, editor: await login("editor"), participant: await login("participant"), other: await login("participant"), viewer: await login("viewer") };
  };
  type Setup = Awaited<ReturnType<typeof setup>>;
  const here = { type: "add", lat: 35.6812, lng: 139.7671, accuracy: 20 };
  const add = (t: Setup, cookie: string, point: Record<string, unknown> = {}) => t.request("/footprints", "PATCH", { ...here, ...point }, cookie);
  const remove = (t: Setup, cookie: string, id: string) => t.request("/footprints", "PATCH", { type: "remove", id }, cookie);
  const read = async (t: Setup, cookie: string) => (await (await t.request("", "GET", undefined, cookie)).json()).footprints as Array<{ id: string; at: string; lat: number; lng: number; accuracy: number; by: string; mine: boolean; auto: boolean }>;
  const error = async (r: Response) => [r.status, (await r.json()).error];
  const during = +new Date("2026-09-25T01:00:00Z");
  test("footprint: members add and every role reads, viewer / frozen / outside the trip refused", async () => {
    const t = await setup(), m = await members(t);
    now = during;
    // A trip stored before footprints were kept has none: it reads as an empty list.
    const before = await t.request("", "GET", undefined, m.viewer), first = await before.json(), revision = first.document.revision, etag = before.headers.get("ETag");
    expect(first.footprints).toEqual([]);
    for (const cookie of [m.participant, m.editor, m.owner]) { const r = await add(t, cookie); expect(r.status).toBe(200); expect((await r.json()).ok).toBe(true); now += 1000; }
    expect(await error(await add(t, m.viewer))).toEqual([403, "閲覧者は足あとを残せません"]);
    for (const [name, cookie] of Object.entries(m)) {
      const list = await read(t, cookie);
      expect(list.map(p => p.by)).toEqual(["メンバー3", "メンバー2", "オーナー"]);
      expect(list.map(p => p.at)).toEqual(["2026-09-25T01:00:00.000Z", "2026-09-25T01:00:01.000Z", "2026-09-25T01:00:02.000Z"]);
      expect(list[0]).toMatchObject({ lat: 35.6812, lng: 139.7671, accuracy: 20 }); expect(list[0]).not.toHaveProperty("seat");
      expect(list.map(p => p.mine)).toEqual([name === "participant", name === "editor", name === "owner"]);
    }
    // Neither If-Match nor a new revision, as with a member's own entries.
    const after = await t.request("", "GET", undefined, m.viewer);
    expect((await after.json()).document.revision).toBe(revision); expect(after.headers.get("ETag")).toBe(etag);
    // The day before the trip, after it (reflection) and once sharing has ended.
    const outside = "足あとは旅行期間中だけ残せます";
    now = +new Date("2026-09-23T14:00:00Z"); expect(await error(await add(t, m.other))).toEqual([403, outside]);
    now = +new Date("2026-09-26T15:00:00Z"); expect((await (await t.request("", "GET", undefined, m.other)).json()).state).toBe("reflection");
    expect(await error(await add(t, m.other))).toEqual([403, outside]);
    now = during + 3600000; expect((await t.request("/freeze", "POST", { confirm: true }, await stepUp(t.request, m.owner))).status).toBe(200);
    expect(await error(await add(t, m.owner))).toEqual([403, outside]);
    expect(await read(t, m.owner)).toHaveLength(3);
  });
  test("footprint: self, owner and editor remove; another participant 403", async () => {
    const t = await setup(), m = await members(t);
    now = during;
    const ids: string[] = [];
    for (const cookie of [m.participant, m.participant, m.other, m.other]) { const r = await add(t, cookie); expect(r.status).toBe(200); ids.push((await r.json()).footprints.at(-1).id); now += 60000; }
    expect(await error(await remove(t, m.other, ids[0]!))).toEqual([403, "自分の足あとだけ消せます"]);
    expect(await error(await remove(t, m.viewer, ids[0]!))).toEqual([403, "自分の足あとだけ消せます"]);
    const own = await remove(t, m.participant, ids[0]!); expect(own.status).toBe(200);
    expect((await own.json()).footprints.map((p: any) => p.id)).toEqual(ids.slice(1));
    expect((await remove(t, m.editor, ids[1]!)).status).toBe(200);
    expect((await remove(t, m.owner, ids[2]!)).status).toBe(200);
    expect((await read(t, m.viewer)).map(p => p.id)).toEqual([ids[3]!]);
    expect(await error(await remove(t, m.owner, ids[0]!))).toEqual([404, "足あとが見つかりません"]);
    // After the trip a point may still be taken out; once sharing has ended, nothing changes.
    now = +new Date("2026-09-26T15:00:00Z"); expect((await remove(t, m.other, ids[3]!)).status).toBe(200);
    now = +new Date("2026-09-25T02:00:00Z"); const kept = (await (await add(t, m.owner)).json()).footprints.at(-1).id;
    expect((await t.request("/freeze", "POST", { confirm: true }, await stepUp(t.request, m.owner))).status).toBe(200);
    expect(await error(await remove(t, m.owner, kept))).toEqual([403, "共有終了後は変更できません"]);
  });
  test("footprint limits: 1000 per trip, once a minute per seat, accuracy over 1 km refused, purge then 410", async () => {
    const t = await setup(), m = await members(t);
    now = during;
    expect((await add(t, m.participant)).status).toBe(200);
    now += 59999; expect(await error(await add(t, m.participant))).toEqual([429, "足あとは1分に1回までです"]);
    expect((await add(t, m.other)).status).toBe(200);  // another seat has its own minute
    now += 1; expect((await add(t, m.participant)).status).toBe(200);
    now += 60000;
    // A point out of range is the browser's to refuse (it is sealed); a field the host does not know, the host's.
    for (const point of [{ accuracy: 1000.5 }, { lat: 90.1 }, { lng: -180.1 }, { accuracy: -1 }, { lat: "35" }]) expect(await refusal(add(t, m.participant, point))).toBe("browser");
    expect((await add(t, m.participant, { extra: 1 })).status).toBe(400);
    expect((await add(t, m.participant, { accuracy: 1000 })).status).toBe(200);
    // The trip's 1000th point is taken; the next is refused, whoever leaves it.
    const row = (await t.host.store.get(t.host.digest(t.created.id)))!, c = JSON.parse(row.payload!);
    c.footprints = [...c.footprints, ...Array.from({ length: 995 }, (_, i) => ({ id: `f${i}`, seat: "gone", by: "メンバー", at: "2026-09-25T00:00:00.000Z", lat: 35, lng: 139, accuracy: 10 }))];
    expect(await t.host.store.save(row, JSON.stringify(c), row.purge_at, now)).toBe(true);
    now += 60000; expect((await add(t, m.editor)).status).toBe(200);
    expect(await read(t, m.viewer)).toHaveLength(1000);
    now += 60000; expect(await error(await add(t, m.owner))).toEqual([400, "足あとは1旅行1000件までです"]);
    // Leaving footprints writes nothing to the capsule's record: a thousand points would push the history of invites out of it.
    expect(JSON.parse((t.db.db.query("SELECT payload FROM trip_capsules").get() as { payload: string }).payload).audit.some((a: any) => a.event === "footprints")).toBe(false);
    expect((await t.request("/purge", "POST", { title: t.seed.spec.title }, await stepUp(t.request, m.owner))).status).toBe(200);
    expect((await add(t, m.participant)).status).toBe(410);
    expect((await t.request("", "GET", undefined, m.participant)).status).toBe(410);
  });
  test("footprint-interval: a second point within a minute is refused with the same text, and its log line carries the code", async () => {
    const t = await setup(), m = await members(t), lines: Array<Record<string, unknown>> = [];
    t.host.log = line => { lines.push(line); };
    now = during;
    expect((await add(t, m.participant)).status).toBe(200);
    now += 59999;
    expect(await error(await add(t, m.participant))).toEqual([429, "足あとは1分に1回までです"]);
    expect(lines.find(l => l.status === 429)).toMatchObject({ capsule: t.created.id, action: "footprints", method: "PATCH", reason: "footprint-interval" });
  });
  test("footprint auto: kept and read by every role, false refused, the limits and roles still apply", async () => {
    const t = await setup(), m = await members(t);
    now = during;
    // A point left on opening the page carries auto; one left by the button has none and reads as false.
    expect((await add(t, m.participant, { auto: true })).status).toBe(200);
    now += 1000; expect(await error(await add(t, m.participant, { auto: true }))).toEqual([429, "足あとは1分に1回までです"]);
    now += 59000; expect((await add(t, m.participant)).status).toBe(200);
    for (const cookie of [m.owner, m.viewer]) expect((await read(t, cookie)).map(p => p.auto)).toEqual([true, false]);
    expect((await add(t, m.other, { auto: false })).status).toBe(400);
    expect(await error(await add(t, m.viewer, { auto: true }))).toEqual([403, "閲覧者は足あとを残せません"]);
    now = +new Date("2026-09-23T14:00:00Z"); expect(await error(await add(t, m.other, { auto: true }))).toEqual([403, "足あとは旅行期間中だけ残せます"]);
  });
  test("footprint: a revoked seat's points stay with their name", async () => {
    const t = await setup(), m = await members(t);
    now = during;
    expect((await add(t, m.other)).status).toBe(200);
    const seat = (await (await t.request("/grants", "GET", undefined, m.owner)).json()).flatMap((g: any) => g.members).find((x: any) => x.label === "メンバー4");
    expect((await t.request("/revoke", "POST", { member: seat.id, confirm: true }, await stepUp(t.request, m.owner))).status).toBe(200);
    expect(await read(t, m.viewer)).toMatchObject([{ by: "メンバー4", mine: false }]);
    // The owner's freeze takes every other seat; their points stay for the owner to look back on.
    expect((await add(t, m.participant)).status).toBe(200);
    expect((await t.request("/freeze", "POST", { confirm: true }, await stepUp(t.request, m.owner))).status).toBe(200);
    expect((await read(t, m.owner)).map(p => p.by)).toEqual(["メンバー4", "メンバー3"]);
  });
});
describe("個人メモの暗号文", () => {
  const participant = async (t: Awaited<ReturnType<typeof setup>>) => {
    const owner = await stepUp(t.request, await t.login(t.created.url));
    await t.sealByOwner(owner);
    return { owner, member: await t.login((await (await t.request("/grants", "POST", { role: "participant", label: "p", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json()).url) };
  };
  const item = (extra: Record<string, unknown> = {}) => ({ id: "s1", kind: "item", day: "2026-09-25", startsAt: "2026-09-25T10:00:00+09:00", title: seal("題"), body: seal("本文"), ...extra });
  const put = (t: Awaited<ReturnType<typeof setup>>, cookie: string, e: unknown) => t.request("/private", "PATCH", { type: "put", entry: e }, cookie);
  test("the title, body and place are taken only as v1. ciphertext of a bounded length", async () => {
    const t = await setup(), { member } = await participant(t); await withKey(t.request, member);
    for (const bad of [{ title: "目印" }, { title: "x1.AAAA" }, { title: "v1.目印" }, { title: `v1.${"A".repeat(698)}` }, { body: "本文の目印" }, { body: `v1.${"A".repeat(16_098)}` }, { place: JSON.stringify({ label: "駅" }) }, { place: `v1.${"A".repeat(17_398)}` }, { place: { label: "駅" } }])
      expect((await put(t, member, item(bad))).status).toBe(400);
    expect((await put(t, member, item({ title: `v1.${"A".repeat(697)}`, body: `v1.${"A".repeat(16_097)}`, place: `v1.${"A".repeat(17_397)}` }))).status).toBe(200);
    // The plain times are kept as they were written: the browser sealed the words against those very strings.
    expect((await put(t, member, item({ startsAt: "2026-09-25T10:00:00+09:00", endsAt: "2026-09-25T11:30:00+09:00" }))).status).toBe(200);
    expect((await (await t.request("", "GET", undefined, member)).json()).private[0]).toMatchObject({ startsAt: "2026-09-25T10:00:00+09:00", endsAt: "2026-09-25T11:30:00+09:00" });
  });
  test("a seat without its key cannot write, but may remove", async () => {
    const t = await setup(), { member } = await participant(t);
    const refused = await put(t, member, item()); expect(refused.status).toBe(400); expect((await refused.json()).error).toBe("自分だけのメモの鍵がありません");
    expect((await t.request("/private", "PATCH", { type: "remove", id: "s1" }, member)).status).toBe(200);
    expect((await (await t.request("", "GET", undefined, member)).json()).privateKey).toBeNull();
  });
  test("the wrapped key is handed in once, after the seat's passkey check, and goes back to that seat only", async () => {
    const t = await setup(), { owner, member } = await participant(t), wrapped = seal("wrapped-memo-key");
    expect((await t.request("/private", "PATCH", { type: "key", wrapped }, member)).status).toBe(428);
    await stepUp(t.request, member);
    expect((await t.request("/private", "PATCH", { type: "key", wrapped: "plain key" }, member)).status).toBe(400);
    expect((await t.request("/private", "PATCH", { type: "key", wrapped }, member)).status).toBe(200);
    const again = await t.request("/private", "PATCH", { type: "key", wrapped: seal("another") }, member); expect(again.status).toBe(409); expect((await again.json()).error).toBe("自分だけのメモの鍵はもうあります");
    expect((await (await t.request("", "GET", undefined, member)).json()).privateKey).toBe(wrapped);
    expect((await (await t.request("", "GET", undefined, owner)).json()).privateKey).toBeNull();
    const listed = await (await t.request("/grants", "GET", undefined, owner)).text(); expect(listed).not.toContain(wrapped); expect(listed).not.toContain("privateKey");
    expect((await put(t, member, item())).status).toBe(200);
  });
  test("replacing the passkey of a seat with a key needs the key rewrapped; a seat without one may not send one", async () => {
    const t = await setup(), { member } = await participant(t), wrapped = seal("wrapped-by-the-first");
    await withKey(t.request, member, wrapped);
    const current = devices.get(member)!, next = fakeAuthenticator();
    const challenge = async () => (await (await t.request("/passkey/challenge", "POST", {})).json()).challenge as string;
    const replace = async (extra: Record<string, unknown>) => { const check = await challenge(), fresh = await challenge(); return t.request("/passkey", "POST", { challenge: fresh, ...next.register(fresh), check: { challenge: check, id: current.id, ...current.assert(check) }, ...extra }, member); };
    const refused = await replace({}); expect(refused.status).toBe(400); expect((await refused.json()).error).toBe("自分だけのメモの鍵を包み直してください");
    expect((await replace({ privateKey: seal("rewrapped-by-the-second") })).status).toBe(200);
    expect((await (await t.request("", "GET", undefined, member)).json()).privateKey).toBe(seal("rewrapped-by-the-second"));
    expect(JSON.parse((t.db.db.query("SELECT payload FROM trip_capsules").get() as { payload: string }).payload).sessions.find((s: any) => s.privateKey).privateKey.passkey).toBe(next.id);
    // A seat that never had a key: its first passkey sends none, and a key sent anyway is refused.
    const u = await setup(), other = await participant(u), first = await (await u.request("/passkey/challenge", "POST", {})).json(), device = fakeAuthenticator();
    const sent = await u.request("/passkey", "POST", { challenge: first.challenge, ...device.register(first.challenge), privateKey: seal("nothing to rewrap") }, other.member);
    expect(sent.status).toBe(400); expect((await sent.json()).error).toBe("自分だけのメモの鍵がありません");
  });
});
describe("trip keys", () => {
  // Made as the browser makes them (src/trip-keys.ts): the host is handed only public keys and what is already wrapped.
  async function made(capsuleId: string, withSecret = true) {
    const seat = await newSeatKeys(), pub = await seatPublic(seat), prf = crypto.getRandomValues(new Uint8Array(32));
    const wrap = await wrapTripKey(await newTripKey(), pub.x25519, capsuleId, 1);
    return { seat, prf, body: { type: "seat", ...pub, ephemeral: wrap.ephemeral, generation: 1, wrapped: wrap.wrapped, ...(withSecret ? { secret: await wrapSeatSecret(seat, prf, capsuleId) } : {}) } as Record<string, any> };
  }
  const put = (t: Awaited<ReturnType<typeof setup>>, cookie: string, body: unknown) => t.request("/keys", "PATCH", body, cookie);
  const invite = async (t: Awaited<ReturnType<typeof setup>>, owner: string, body: object = {}) => t.login((await (await t.request("/grants", "POST", { role: "participant", label: "p", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true, ...body }, owner)).json()).url);
  const sessions = (t: Awaited<ReturnType<typeof setup>>) => JSON.parse((t.db.db.query("SELECT payload FROM trip_capsules").get() as { payload: string }).payload).sessions as any[];

  test("the owner's browser puts the keys once, and reads them back and opens them", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url)), k = await made(t.created.id);
    const before = await (await t.request("", "GET", undefined, owner)).json(); expect(before.seatKey).toBeNull(); expect(before.keyed).toBe(false);
    expect((await put(t, owner, k.body)).status).toBe(200);
    const view = await (await t.request("", "GET", undefined, owner)).json();
    expect(view.keyed).toBe(true); expect(view.seatKey).toMatchObject({ x25519: k.body.x25519, ed25519: k.body.ed25519, generation: 1, wrapped: k.body.wrapped, ephemeral: k.body.ephemeral });
    const back = await unwrapSeatSecret(view.seatKey.secret, k.prf, t.created.id);
    expect(await unwrapTripKey(view.seatKey.wrapped, view.seatKey.ephemeral, back.x25519, t.created.id, 1)).toBeDefined();
    expect(sessions(t).find(s => s.seatKey).seatKey.secret.passkey).toBe(devices.get(owner)!.id);
    // The trip is read as it was: the plan, the revision and the schema do not move.
    expect(view.document.revision).toBe(before.document.revision);
  });
  // The list tells whether each seat holds the present generation and whether each invite carries it, and never the values.
  test("grants list keyed: seats holding the key, seats waiting and invites carrying it", async () => {
    const t = await keyedTrip(), a = await t.hand(t.owner, await t.join()), w = await t.join(), who = { seat: t.owner.id, ...t.owner.pub };
    const carried = await (await t.request("/grants", "POST", { role: "participant", id: crypto.randomUUID().replaceAll("-", ""), expiresAt: t.seed.spec.lifecycle.purgeAt, seats: 2, confirm: true, linkKey: { generation: 1, wrapped: await sealLinkKey(t.trip, newLinkSecret(), t.created.id, 1, who), owner: who } }, t.owner.cookie)).json();
    const res = await t.request("/grants", "GET", undefined, t.owner.cookie), text = await res.clone().text(), list = await res.json() as any[];
    const seat = (id: string) => list.flatMap(g => g.members).find((m: any) => m.id === id);
    expect([seat(t.owner.id).keyed, seat(a.id).keyed, seat(w.id).keyed]).toEqual([true, true, false]);
    expect(list.find(g => g.id === carried.grantId).carriesKey).toBe(true);
    expect(list.find(g => g.id === w.grant).carriesKey).toBe(false);
    for (const word of ["linkKey", "seatKey", "wrapped"]) expect(text).not.toContain(word);
    // What was already listed stays as it was.
    expect(Object.keys(seat(a.id))).toEqual(expect.arrayContaining(["id", "label", "device", "created", "passkey", "publicKey", "self"]));
  });
  test("grants list keyed: a plain trip tells no key, and seats stored before `seen` are listed", async () => {
    // A plain trip is opened only by its owner until it is sealed (`plain trips are refused`), so the owner's seat is the one listed.
    // Its owner's browser puts the seat's keys before it seals the trip: a seat holding generation 1 is still told no key.
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
    expect((await put(t, owner, (await made(t.created.id)).body)).status).toBe(200);
    const row = t.db.db.query("SELECT key, payload FROM trip_capsules").get() as { key: string; payload: string }, c = JSON.parse(row.payload);
    for (const s of c.sessions) delete s.seen;
    t.db.db.query("UPDATE trip_capsules SET payload = ? WHERE key = ?").run(JSON.stringify(c), row.key);
    const res = await t.request("/grants", "GET", undefined, owner); expect(res.status).toBe(200);
    const list = await res.json() as any[];
    expect(list.map(g => g.carriesKey)).toEqual(list.map(() => false));
    expect(list.flatMap(g => g.members).map((m: any) => [m.keyed, m.seen])).toEqual([[false, undefined]]);
  });
  describe("the key of an invite link", () => {
    const issueBody = (t: Awaited<ReturnType<typeof setup>>, body: object = {}) => ({ role: "participant", label: "招待リンク", id: crypto.randomUUID().replaceAll("-", ""), expiresAt: t.seed.spec.lifecycle.purgeAt, seats: 1, confirm: true, ...body });
    // A sealed trip and a link issued as the screen issues it.
    async function linked() {
      const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url)), s = await sealedTrip(t.request, t.created.id, owner);
      const self = (await (await t.request("", "GET", undefined, owner)).json()).self.id as string, who = { seat: self, ...s.owner.pub };
      const issue = async (body: object = {}) => { const linkSecret = newLinkSecret(); return { res: await t.request("/grants", "POST", issueBody(t, { linkKey: { generation: 1, wrapped: await sealLinkKey(s.trip, linkSecret, t.created.id, 1, who), owner: who }, ...body }), owner), linkSecret }; };
      return { t, owner, s, who, issue };
    }
    const take = (t: Awaited<ReturnType<typeof setup>>, cookie: string, secret: string) => t.request("/keys", "PATCH", { type: "link", secret }, cookie);
    const secretOf = (url: string) => new URLSearchParams(new URL(url).hash.slice(1)).get("k")!;
    test("a seat that opened the link takes the key and puts its own, and is told apart in the seats", async () => {
      const { t, owner, who, issue } = await linked(), { res, linkSecret } = await issue(), { url } = await res.json(), member = await t.login(url), k = secretOf(url);
      expect(JSON.stringify(await (await t.request("/grants", "GET", undefined, owner)).json())).not.toContain("linkKey");
      const got = await (await take(t, member, k)).json();
      expect(got.linkKey.owner).toEqual(who);
      const trip = await openLinkKey(got.linkKey.wrapped, linkSecret, t.created.id, 1, got.linkKey.owner);
      const seat = await newSeatKeys(), pub = await seatPublic(seat), wrap = await wrapTripKey(trip, pub.x25519, t.created.id, 1);
      expect((await t.request("/keys", "PATCH", { type: "seat-link", secret: k, ...pub, ...wrap, generation: 1 }, member)).status).toBe(200);
      const view = await (await t.request("", "GET", undefined, member)).json();
      expect(await unwrapTripKey(view.seatKey.wrapped, view.seatKey.ephemeral, seat.x25519.privateKey, t.created.id, 1)).toBeDefined();
      expect((await (await t.request("", "GET", undefined, owner)).json()).seats.find((x: any) => x.id === view.self.id).linked).toBe(true);
    });
    test("a wrong secret, other owner keys or another generation do not open it", async () => {
      const { t, s, who } = await linked(), right = newLinkSecret(), wrapped = await sealLinkKey(s.trip, right, t.created.id, 1, who);
      await expect(openLinkKey(wrapped, newLinkSecret(), t.created.id, 1, who)).rejects.toThrow();
      await expect(openLinkKey(wrapped, right, t.created.id, 1, { ...who, ed25519: "A".repeat(43) })).rejects.toThrow();
      await expect(openLinkKey(wrapped, right, t.created.id, 2, who)).rejects.toThrow();
    });
    test("no seat, a revoked invite or an invite without a key gets nothing", async () => {
      const { t, owner, issue } = await linked(), { url } = await (await issue()).res.json(), member = await t.login(url);
      expect((await take(t, "capsule=none", secretOf(url))).status).toBe(401);
      const plain = await (await t.request("/grants", "POST", issueBody(t), owner)).json();
      expect((await take(t, member, secretOf(plain.url))).status).toBe(409);
      expect((await take(t, member, "x".repeat(40))).status).toBe(409);
      const other = await (await issue()).res.json();
      expect((await t.request("/revoke", "POST", { id: other.grantId, confirm: true }, owner)).status).toBe(200);
      expect((await take(t, member, secretOf(other.url))).status).toBe(409);
    });
    test("a link of another generation is refused when issued", async () => {
      const { issue, who } = await linked(), { res } = await issue({ linkKey: { generation: 2, wrapped: "v1." + "A".repeat(100), owner: who } });
      expect(res.status).toBe(400);
    });
    test("a seat of an invite that holds no key reads the trip as before", async () => {
      const { t, owner } = await linked(), plain = await (await t.request("/grants", "POST", issueBody(t), owner)).json();
      expect((await t.request("", "GET", undefined, await t.login(plain.url))).status).toBe(200);
    });
    test("an invite past its end gets nothing", async () => {
      const { t, issue } = await linked(), { url } = await (await issue()).res.json(), member = await t.login(url);
      const soon = new Date(now + 3600000).toISOString(), short = await (await issue({ expiresAt: soon })).res.json(), before = now;
      now += 2 * 3600000;
      expect((await take(t, member, secretOf(short.url))).status).toBe(409); now = before;
    });
    test("past its seats and its time to take them, a link still hands the key to one who has a seat", async () => {
      const { t, issue } = await linked(), { url } = await (await issue()).res.json(), member = await t.login(url), used = await (await issue()).res.json();
      await t.login(used.url);
      expect((await take(t, member, secretOf(used.url))).status).toBe(200);
    });
    test("a member's seat puts a new pair by a link, as a browser that lost its storage does; an owner's holding the key does not, one left out does", async () => {
      const { t, owner, s, issue, who } = await linked(), { res, linkSecret } = await issue(), { url } = await res.json(), member = await t.login(url), k = secretOf(url);
      const put = async (cookie: string) => { const seat = await newSeatKeys(), pub = await seatPublic(seat); return t.request("/keys", "PATCH", { type: "seat-link", secret: k, ...pub, ...await wrapTripKey(await openLinkKey((await sealLinkKey(s.trip, linkSecret, t.created.id, 1, who)), linkSecret, t.created.id, 1, who), pub.x25519, t.created.id, 1), generation: 1 }, cookie); };
      expect((await put(member)).status).toBe(200); expect((await put(member)).status).toBe(200);
      expect((await put(owner)).status).toBe(409); expect((await take(t, owner, k)).status).toBe(409);
      expect((await (await t.request("", "GET", undefined, owner)).json()).seatKey.x25519).toBe(s.owner.pub.x25519);
      // An owner seat left at an older generation takes it, its passkey checked just now (the test's owner was).
      const row = t.db.db.query("SELECT payload FROM trip_capsules").get() as { payload: string }, c = JSON.parse(row.payload);
      c.sessions.find((x: any) => x.seatKey?.x25519 === s.owner.pub.x25519).seatKey.generation = 0; t.db.db.run("UPDATE trip_capsules SET payload = ?", [JSON.stringify(c)]);
      expect((await put(owner)).status).toBe(200);
    });
    test("a link names any seat holding the key with its keys as they stand, and no seat without it", async () => {
      const { t, owner, s, who, issue } = await linked(), { res, linkSecret } = await issue(), { url } = await res.json(), member = await t.login(url), k = secretOf(url), seat = await newSeatKeys(), pub = await seatPublic(seat);
      await t.request("/keys", "PATCH", { type: "seat-link", secret: k, ...pub, ...await wrapTripKey(s.trip, pub.x25519, t.created.id, 1), generation: 1 }, member);
      const id = (await (await t.request("", "GET", undefined, member)).json()).self.id as string, named = { seat: id, ...pub };
      expect((await issue({ linkKey: { generation: 1, wrapped: await sealLinkKey(s.trip, linkSecret, t.created.id, 1, named), owner: named } })).res.status).toBe(201);
      const keyless = (await (await t.request("", "GET", undefined, await t.login((await (await issue()).res.json()).url))).json()).self.id as string;
      expect((await issue({ linkKey: { generation: 1, wrapped: await sealLinkKey(s.trip, linkSecret, t.created.id, 1, { ...named, seat: keyless }), owner: { ...named, seat: keyless } } })).res.status).toBe(400); void owner; void who;
    });
    test("the owner's keys a link names are the owner seat's as they stand", async () => {
      const { t, owner, s, issue, who } = await linked(), wrapped = await sealLinkKey(s.trip, newLinkSecret(), t.created.id, 1, who);
      for (const named of [{ ...who, seat: "nobody" }, { ...who, ed25519: "A".repeat(43) }, { ...who, x25519: "A".repeat(43) }]) expect((await issue({ linkKey: { generation: 1, wrapped, owner: named } })).res.status).toBe(400);
      const { url } = await (await issue()).res.json(), member = (await (await t.request("", "GET", undefined, await t.login(url))).json()).self.id as string;
      expect((await issue({ linkKey: { generation: 1, wrapped, owner: { ...who, seat: member } } })).res.status).toBe(400); void owner;
    });
  });
  test("a value that is not a wrapped key is refused with 400", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url)), { body } = await made(t.created.id);
    for (const bad of [{ x25519: "short" }, { ed25519: `${"A".repeat(42)}=` }, { ephemeral: "目印" }, { generation: 2 }, { wrapped: "plain" }, { wrapped: `v1.${"A".repeat(198)}` }, { type: "other" }, { extra: 1 }, { secret: { x25519: "plain", ed25519: body.secret.ed25519 } }, { secret: { x25519: body.secret.x25519 } }])
      expect((await put(t, owner, { ...body, ...bad })).status).toBe(400);
    expect(sessions(t).some(s => s.seatKey)).toBe(false);
  });
  test("only the owner puts the first key; a second owner seat waits (409)", async () => {
    // The owner's seat puts the first key as it seals the trip, before anyone else has a seat (sealByOwner).
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
    await t.sealByOwner(owner);
    const member = await stepUp(t.request, await invite(t, owner)), second = await stepUp(t.request, await invite(t, owner, { role: "owner" }));
    expect((await put(t, member, (await made(t.created.id)).body)).status).toBe(403);
    const again = await put(t, second, (await made(t.created.id)).body); expect(again.status).toBe(409); expect((await again.json()).error).toBe("旅行の鍵はもうあります");
    expect((await put(t, member, (await made(t.created.id)).body)).status).toBe(403);
    expect((await (await t.request("", "GET", undefined, member)).json())).toMatchObject({ seatKey: null, keyed: true });
  });
  test("a seat without a PRF keeps no wrapped secret key, and one with keys puts a new set only with its passkey checked", async () => {
    const t = await setup(), owner = await t.login(t.created.url), k = await made(t.created.id, false);
    // No passkey at all: public keys and the wrapped trip key only.
    expect((await put(t, owner, k.body)).status).toBe(200);
    expect(sessions(t).find(s => s.seatKey).seatKey.secret).toBeUndefined();
    const view = await (await t.request("", "GET", undefined, owner)).json(); expect(view.seatKey.secret).toBeUndefined();
    // Putting a new set with a secret needs the passkey, then the check just made.
    const next = await made(t.created.id);
    const none = await put(t, owner, next.body); expect(none.status).toBe(400);
    await stepUp(t.request, owner);
    expect((await put(t, owner, { ...next.body, secret: undefined })).status).toBe(400);
    expect((await put(t, owner, next.body)).status).toBe(200);
    expect(sessions(t).find(s => s.seatKey).seatKey).toMatchObject({ x25519: next.body.x25519, secret: { passkey: devices.get(owner)!.id } });
    now += 6 * 60_000;  // the check is old
    expect((await put(t, owner, (await made(t.created.id)).body)).status).toBe(428);
  });
  test("replacing the passkey drops the secret key wrapped by the old one", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url)), k = await made(t.created.id);
    expect((await put(t, owner, k.body)).status).toBe(200);
    const current = devices.get(owner)!, next = fakeAuthenticator();
    const challenge = async () => (await (await t.request("/passkey/challenge", "POST", {})).json()).challenge as string;
    const check = await challenge(), fresh = await challenge();
    expect((await t.request("/passkey", "POST", { challenge: fresh, ...next.register(fresh), check: { challenge: check, id: current.id, ...current.assert(check) } }, owner)).status).toBe(200);
    const seat = sessions(t).find(s => s.seatKey).seatKey; expect(seat.secret).toBeUndefined(); expect(seat.wrapped).toBe(k.body.wrapped);
  });
  test("a seat waiting for approval and a revoked seat cannot put keys", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
    await t.sealByOwner(owner);
    const pending = await invite(t, owner, { approval: "owner" }), k = await made(t.created.id);
    expect((await put(t, pending, k.body)).status).toBe(403);
    const other = await invite(t, owner), listed = await (await t.request("/grants", "GET", undefined, owner)).json();
    const id = listed.flatMap((g: any) => g.members).find((m: any) => !m.pending && !m.self).id;
    expect((await t.request("/revoke", "POST", { member: id, confirm: true }, owner)).status).toBe(200);
    expect((await put(t, other, k.body)).status).toBe(401);
    expect((await put(t, "", k.body)).status).toBe(401);
  });
  test("keys are taken after sharing ends, and the grants list shows public keys only", async () => {
    // The seat's next set of keys, put after sharing has ended in a trip sealed as its owner's seat was taken.
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url)), k = await made(t.created.id);
    await t.sealByOwner(owner);
    expect((await t.request("/freeze", "POST", { confirm: true }, owner)).status).toBe(200);
    expect((await put(t, owner, k.body)).status).toBe(200);
    const text = await (await t.request("/grants", "GET", undefined, owner)).text();
    const self = JSON.parse(text).flatMap((g: any) => g.members).find((m: any) => m.self);
    expect(self.publicKey).toEqual({ x25519: k.body.x25519, ed25519: k.body.ed25519 });
    for (const hidden of [k.body.wrapped, k.body.ephemeral, k.body.secret.x25519, "seatKey"]) expect(text).not.toContain(hidden);
  });
  test("a trip with no keys reads as before", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
    const view = await (await t.request("", "GET", undefined, owner)).json();
    expect(view).toMatchObject({ seatKey: null, keyed: false, role: "owner" }); expect(view.spec.schemaVersion).toBe(t.seed.spec.schemaVersion);
    const listed = (await (await t.request("/grants", "GET", undefined, owner)).json()).flatMap((g: any) => g.members);
    expect(listed.every((m: any) => m.publicKey === null)).toBe(true);
  });

});
describe("passkeys", () => {
  const challenge = async (t: Awaited<ReturnType<typeof setup>>) => (await (await t.request("/passkey/challenge", "POST", {})).json()) as { challenge: string; rpId: string };
  test("passkey registration is optional, bound to the member, and its challenge is single-use", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url)), device = fakeAuthenticator();
    await t.sealByOwner(owner);
    const invite = await (await t.request("/grants", "POST", { role: "participant", label: "p", seats: 2, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json();
    // Without a passkey everything works as before.
    const plain = await t.login(invite.url), member = await t.login(invite.url);
    expect((await (await t.request("", "GET", undefined, plain)).json()).passkey).toBe(false);
    expect((await t.request("/document", "PATCH", { type: "check", id: "c3", done: true }, plain)).status).toBe(200);
    const first = await challenge(t); expect(first.rpId).toBe("trip.example"); expect(first.challenge.length).toBeGreaterThanOrEqual(32);
    // Registration needs the member's cookie (a request without one is refused before it can spend anything).
    expect((await t.request("/passkey", "POST", { challenge: first.challenge, ...device.register(first.challenge) })).status).toBe(401);
    const second = await challenge(t), registered = await t.request("/passkey", "POST", { challenge: second.challenge, ...device.register(second.challenge) }, member);
    expect(registered.status).toBe(200); expect(await registered.json()).toEqual({ ok: true });
    expect((await (await t.request("", "GET", undefined, member)).json()).passkey).toBe(true);
    expect((await (await t.request("", "GET", undefined, plain)).json()).passkey).toBe(false);
    // The challenge the registration used cannot be used again; a forged one is refused.
    expect((await t.request("/passkey", "POST", { challenge: second.challenge, ...device.register(second.challenge) }, member)).status).toBe(401);
    expect((await t.request("/passkey", "POST", { challenge: "x".repeat(72), ...device.register("x".repeat(72)) }, member)).status).toBe(401);
    // A ceremony for another site is refused, and the refusal writes nothing.
    const third = await challenge(t);
    const version = (t.db.db.query("SELECT version FROM trip_capsules").get() as { version: number }).version;
    expect((await t.request("/passkey", "POST", { challenge: third.challenge, ...fakeAuthenticator({ origin: "https://evil.example" }).register(third.challenge) }, plain)).status).toBe(400);
    expect((t.db.db.query("SELECT version FROM trip_capsules").get() as { version: number }).version).toBe(version);
    // One credential belongs to one member.
    const fourth = await challenge(t);
    expect((await t.request("/passkey", "POST", { challenge: fourth.challenge, ...device.register(fourth.challenge) }, plain)).status).toBe(400);
    // Registering again replaces the member's passkey, with a check by the one it replaces in the same request.
    const checked = await challenge(t), fifth = await challenge(t), replacement = fakeAuthenticator();
    expect((await t.request("/passkey", "POST", { challenge: fifth.challenge, ...replacement.register(fifth.challenge), check: { challenge: checked.challenge, id: device.id, ...device.assert(checked.challenge) } }, member)).status).toBe(200);
    // The public key never leaves the host; the owner sees only whether a member has one.
    const listed = await (await t.request("/grants", "GET", undefined, owner)).json(), text = JSON.stringify(listed) + JSON.stringify(await (await t.request("", "GET", undefined, member)).json());
    expect(listed.find((g: any) => g.id === invite.grantId).members.map((m: any) => m.passkey).sort()).toEqual([false, true]);
    // A seat's public key for the trip (#689) is an object or null, never the passkey's string.
    expect(text).not.toContain("\"publicKey\":\""); expect(text).not.toContain(replacement.register("z").publicKey);
    // Stored: the credential id and the public key. A challenge is only ever stored once it has been used.
    const stored = (t.db.db.query("SELECT payload FROM trip_capsules").get() as any).payload as string;
    expect(stored).toContain(replacement.id); expect(stored).not.toContain(device.id);
    for (const c of [first, second, fourth, fifth]) expect(stored).not.toContain(c.challenge);
  });
  test("a passkey registered on another trip's seat is taken only with its signature, and opens that seat only", async () => {
    type T = Awaited<ReturnType<typeof setup>>;
    // A trip with an owner and two plain participant seats; the stored sessions are read straight from its database.
    const trip = async () => {
      const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url)); await t.sealByOwner(owner);
      const invite = await (await t.request("/grants", "POST", { role: "participant", label: "p", seats: 2, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json();
      return { t, owner, first: await t.login(invite.url), second: await t.login(invite.url) };
    };
    const stored = (t: T) => JSON.parse((t.db.db.query("SELECT payload FROM trip_capsules").get() as { payload: string }).payload).sessions.map((s: any) => s.passkey?.id ?? null) as Array<string | null>;
    const body = async (r: Response) => (await r.json()) as { error?: string };
    const x = await trip(), y = await trip(), z = await trip(), device = fakeAuthenticator();
    // Trip X's seat makes the passkey the usual way.
    const made = await challenge(x.t);
    expect((await x.t.request("/passkey", "POST", { challenge: made.challenge, ...device.register(made.challenge) }, x.first)).status).toBe(200);
    // Trip Y's seat takes the same passkey from its public key and a signature of Y's own challenge.
    const before = stored(y.t), once = await challenge(y.t);
    const wrongKey = await y.t.request("/passkey", "POST", { challenge: once.challenge, ...device.remembered(once.challenge, { key: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey }) }, y.first);
    expect(wrongKey.status).toBe(400); expect((await body(wrongKey)).error).toBe("パスキーを登録できませんでした"); expect(stored(y.t)).toEqual(before);
    // A signature of another trip's challenge is not a signature of this one's.
    const foreign = await challenge(z.t), foreignSent = await y.t.request("/passkey", "POST", { challenge: foreign.challenge, ...device.remembered(foreign.challenge) }, y.first);
    expect(foreignSent.status).toBe(401); expect((await body(foreignSent)).error).toBe("もう一度やり直してください"); expect(stored(y.t)).toEqual(before);
    // A challenge that signed one thing signs nothing else: the signature must be of the challenge sent.
    const other = await challenge(y.t), mismatched = await y.t.request("/passkey", "POST", { challenge: once.challenge, ...device.remembered(other.challenge) }, y.first);
    expect(mismatched.status).toBe(400); expect(stored(y.t)).toEqual(before);
    // The two shapes do not mix: a created passkey's fields with the signature, or a remembered one without its key, are no input at all.
    const mixed = await y.t.request("/passkey", "POST", { challenge: once.challenge, ...device.register(once.challenge), signature: device.remembered(once.challenge).signature }, y.first);
    expect(mixed.status).toBe(400); expect((await body(mixed)).error).toBe("入力内容を確認してください");
    const { publicKey: _, ...keyless } = device.remembered(once.challenge);
    expect((await y.t.request("/passkey", "POST", { challenge: once.challenge, ...keyless }, y.first)).status).toBe(400); expect(stored(y.t)).toEqual(before);
    // The real thing: 200, and the passkey is Y's seat's.
    expect((await y.t.request("/passkey", "POST", { challenge: once.challenge, ...device.remembered(once.challenge) }, y.first)).status).toBe(200);
    expect(stored(y.t)).toContain(device.id);
    // Its challenge is used up.
    const replay = await y.t.request("/passkey", "POST", { challenge: once.challenge, ...device.remembered(once.challenge) }, y.second);
    expect(replay.status).toBe(401); expect((await body(replay)).error).toBe("もう一度やり直してください");
    // Another seat of Y cannot take the passkey the first seat holds.
    const dup = await challenge(y.t), duplicate = await y.t.request("/passkey", "POST", { challenge: dup.challenge, ...device.remembered(dup.challenge) }, y.second);
    expect(duplicate.status).toBe(400); expect((await body(duplicate)).error).toBe("パスキーを登録できませんでした");
    // A seat that has a passkey does not swap it for another without checking with the one it has.
    const held = stored(y.t), next = fakeAuthenticator(), swap = await challenge(y.t), swapped = await y.t.request("/passkey", "POST", { challenge: swap.challenge, ...next.remembered(swap.challenge) }, y.first);
    expect(swapped.status).toBe(401); expect((await body(swapped)).error).toBe("パスキーで本人確認してください"); expect(stored(y.t)).toEqual(held);
    // A check with the challenge that registers is no check.
    const same = await challenge(y.t), reused = await y.t.request("/passkey", "POST", { challenge: same.challenge, ...next.remembered(same.challenge), check: { challenge: same.challenge, id: device.id, ...device.assert(same.challenge) } }, y.first);
    expect(reused.status).toBe(401); expect(stored(y.t)).toEqual(held);
    // The passkey brings back Y's seat, and checks it. Trip Z, where it was never registered, takes it for nothing.
    const back = async (t: T, d: typeof device) => { const c = (await challenge(t)).challenge; return t.request("/passkey/session", "POST", { challenge: c, id: d.id, ...d.assert(c) }); };
    expect((await back(y.t, device)).status).toBe(200); now += 61000; // the login rate limit is 15 a minute
    const refused = await back(z.t, device); expect(refused.status).toBe(401); expect((await body(refused)).error).toBe("この端末の登録は失効したか、期限が切れました");
    const verifyOn = await challenge(z.t), verified = await z.t.request("/passkey/verify", "POST", { challenge: verifyOn.challenge, id: device.id, ...device.assert(verifyOn.challenge) }, z.first);
    expect(verified.status).toBe(401); expect((await body(verified)).error).toBe("本人確認できませんでした");
    // Replacing X's passkey leaves Y's seat on the one it took.
    const replacement = fakeAuthenticator(), check = await challenge(x.t), fresh = await challenge(x.t);
    expect((await x.t.request("/passkey", "POST", { challenge: fresh.challenge, ...replacement.register(fresh.challenge), check: { challenge: check.challenge, id: device.id, ...device.assert(check.challenge) } }, x.first)).status).toBe(200);
    expect(stored(x.t)).toContain(replacement.id); now += 61000;
    expect((await back(y.t, device)).status).toBe(200); expect((await back(x.t, device)).status).toBe(401);
  });

  test("another seat holds the same id with another key: the seat's own passkey is still taken, and returns to its own seat", async () => {
    const refusal = async (r: Response) => ({ status: r.status, error: ((await r.json()) as { error?: string }).error });
    const device = fakeAuthenticator(), copied = fakeAuthenticator({ credentialId: Buffer.from(device.id, "base64url") });
    expect(copied.id).toBe(device.id);
    // The squatter takes its seat before the holder of the passkey, so it is the first seat with that id in the capsule.
    const trip = async () => {
      const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url)); await t.sealByOwner(owner);
      const invite = await (await t.request("/grants", "POST", { role: "participant", label: "p", seats: 3, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json();
      const squatter = await t.login(invite.url), holder = await t.login(invite.url), third = await t.login(invite.url);
      const made = await challenge(t);
      expect((await t.request("/passkey", "POST", { challenge: made.challenge, ...copied.register(made.challenge) }, squatter)).status).toBe(200);
      return { t, squatter, holder, third };
    };
    const payload = (t: Awaited<ReturnType<typeof setup>>) => (t.db.db.query("SELECT payload FROM trip_capsules").get() as { payload: string }).payload;
    const self = async (t: Awaited<ReturnType<typeof setup>>, cookie: string) => ((await (await t.request("", "GET", undefined, cookie)).json()) as { self: { id: string } }).self.id;
    // Both shapes are taken: a passkey just made, and one remembered from another trip's seat.
    const x = await trip(), made = await challenge(x.t);
    expect(await refusal(await x.t.request("/passkey", "POST", { challenge: made.challenge, ...device.register(made.challenge) }, x.holder))).toEqual({ status: 200, error: undefined });
    const y = await trip(), kept = await challenge(y.t);
    expect(await refusal(await y.t.request("/passkey", "POST", { challenge: kept.challenge, ...device.remembered(kept.challenge) }, y.holder))).toEqual({ status: 200, error: undefined });
    // The same id with the same key is still one seat's only, however the other seat got it.
    const dup = await challenge(x.t), before = payload(x.t);
    expect(await refusal(await x.t.request("/passkey", "POST", { challenge: dup.challenge, ...device.remembered(dup.challenge) }, x.third))).toEqual({ status: 400, error: "パスキーを登録できませんでした" });
    expect(payload(x.t)).toBe(before);
    // Coming back goes to the seat whose key the signature passes.
    now += 61000; // the login rate limit is 15 a minute
    const back = async (d: typeof device, key?: KeyObject) => { const c = (await challenge(x.t)).challenge; return x.t.request("/passkey/session", "POST", { challenge: c, id: d.id, ...d.assert(c, { key }) }); };
    const seats = { holder: await self(x.t, x.holder), squatter: await self(x.t, x.squatter) };
    expect(seats.holder).not.toBe(seats.squatter);
    for (const [d, seat] of [[device, seats.holder], [copied, seats.squatter]] as const) {
      const returned = await back(d);
      expect(returned.status).toBe(200);
      expect(await self(x.t, returned.headers.get("set-cookie")!.split(";")[0]!)).toBe(seat);
    }
    // A signature neither seat's key passes is refused like any other, and nothing is written.
    const stored = payload(x.t);
    expect(await refusal(await back(device, generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey))).toEqual({ status: 401, error: "この端末の登録は失効したか、期限が切れました" });
    expect(payload(x.t)).toBe(stored);
    // Nor is a seat whose invite is revoked, or past its time, whatever its key passes. The stored invite alone is changed: the
    // Host drops a seat past its own time before it looks for one.
    for (const closed of [{ revoked: now }, { expires: now }]) {
      const c = JSON.parse(stored) as { grants: Array<{ id: string }>; sessions: Array<{ id: string; grantId: string }> };
      Object.assign(c.grants.find(g => g.id === c.sessions.find(s => s.id === seats.holder)!.grantId)!, closed);
      x.t.db.db.query("UPDATE trip_capsules SET payload = ?").run(JSON.stringify(c));
      expect(await refusal(await back(device))).toEqual({ status: 401, error: "この端末の登録は失効したか、期限が切れました" });
    }
  });

  // A seat with a passkey and the key of its own entries, and a second passkey this browser remembers from another trip's seat,
  // sent to the seat in the remembered shape with the current passkey's check.
  const remembering = async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url)); await t.sealByOwner(owner);
    const member = await t.login((await (await t.request("/grants", "POST", { role: "participant", label: "p", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json()).url);
    await withKey(t.request, member, seal("wrapped-by-the-first"));
    const current = devices.get(member)!, x = await setup(), next = fakeAuthenticator(), made = await challenge(x);
    expect((await x.request("/passkey", "POST", { challenge: made.challenge, ...next.register(made.challenge) }, await x.login(x.created.url))).status).toBe(200);
    const seat = () => JSON.parse((t.db.db.query("SELECT payload FROM trip_capsules").get() as { payload: string }).payload).sessions.find((s: any) => s.privateKey) as { passkey: { id: string }; privateKey: { wrapped: string; passkey: string } };
    const replace = async (extra: Record<string, unknown>) => {
      const check = (await challenge(t)).challenge, fresh = (await challenge(t)).challenge;
      return t.request("/passkey", "POST", { challenge: fresh, ...next.remembered(fresh), check: { challenge: check, id: current.id, ...current.assert(check) }, ...extra }, member);
    };
    return { current, next, seat, replace };
  };
  test("a remembered passkey replaces the seat's passkey with the current one's check and the memo key rewrapped", async () => {
    const { current, next, seat, replace } = await remembering();
    expect(seat().privateKey).toEqual({ wrapped: seal("wrapped-by-the-first"), passkey: current.id });
    expect((await replace({ privateKey: seal("rewrapped-by-the-second") })).status).toBe(200);
    expect(seat().passkey.id).toBe(next.id);
    expect(seat().privateKey).toEqual({ wrapped: seal("rewrapped-by-the-second"), passkey: next.id });
  });
  test("a remembered passkey without the memo key rewrapped is refused and changes nothing", async () => {
    const { seat, replace } = await remembering(), before = seat();
    const refused = await replace({});
    expect(refused.status).toBe(400); expect(((await refused.json()) as { error: string }).error).toBe("自分だけのメモの鍵を包み直してください");
    expect(seat().passkey).toEqual(before.passkey); expect(seat().privateKey).toEqual(before.privateKey);
  });

  test("a seat's own passkey handed in again keeps the highest counter seen, and an id in another spelling is no passkey", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url)); await t.sealByOwner(owner);
    const invite = await (await t.request("/grants", "POST", { role: "participant", label: "p", seats: 1, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json();
    const seat = await t.login(invite.url), device = fakeAuthenticator();
    const passkeyOf = () => (JSON.parse((t.db.db.query("SELECT payload FROM trip_capsules").get() as { payload: string }).payload).sessions as Array<{ passkey?: { id: string; counter: number } }>).map(s => s.passkey).find(p => p?.id === device.id);
    device.setCounter(3); const made = await challenge(t);
    expect((await t.request("/passkey", "POST", { challenge: made.challenge, ...device.register(made.challenge) }, seat)).status).toBe(200);
    expect(passkeyOf()!.counter).toBe(3);
    // The id spelled with a stray bit decodes to the same bytes: refused, so it never sits beside the real one as another passkey.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_", odd = await challenge(t), check0 = await challenge(t);
    device.setCounter(4); const sent = device.remembered(odd.challenge); device.setCounter(5);
    const spelled = await t.request("/passkey", "POST", { challenge: odd.challenge, ...sent, id: sent.id.slice(0, -1) + alphabet[alphabet.indexOf(sent.id.at(-1)!) ^ 1], check: { challenge: check0.challenge, id: device.id, ...device.assert(check0.challenge) } }, seat);
    expect(spelled.status).toBe(400); expect(((await spelled.json()) as { error: string }).error).toBe("パスキーを登録できませんでした"); expect(passkeyOf()!.counter).toBe(3);
    // The same passkey again: its own assertion carries 6, the check made after it 9. The seat keeps 9, not the 6 checked from zero.
    now += 61000; const again = await challenge(t), check = await challenge(t);
    device.setCounter(6); const candidate = device.remembered(again.challenge); device.setCounter(9);
    expect((await t.request("/passkey", "POST", { challenge: again.challenge, ...candidate, check: { challenge: check.challenge, id: device.id, ...device.assert(check.challenge) } }, seat)).status).toBe(200);
    expect(passkeyOf()!.counter).toBe(9);
    const back = async (n: number) => { device.setCounter(n); const c = (await challenge(t)).challenge; return t.request("/passkey/session", "POST", { challenge: c, id: device.id, ...device.assert(c) }); };
    // The same holds when the stored key is spelled another way than the one handed in: a seat registered by the created shape
    // keeps the key string as sent (here with a stray bit), and the id alone says it is the seat's own passkey.
    {
      const s2 = await setup(), o2 = await stepUp(s2.request, await s2.login(s2.created.url)); await s2.sealByOwner(o2);
      const i2 = await (await s2.request("/grants", "POST", { role: "participant", label: "p", seats: 1, expiresAt: s2.seed.spec.lifecycle.purgeAt, confirm: true }, o2)).json();
      const seat2 = await s2.login(i2.url), d2 = fakeAuthenticator(), counterOf = () => (JSON.parse((s2.db.db.query("SELECT payload FROM trip_capsules").get() as { payload: string }).payload).sessions as Array<{ passkey?: { id: string; counter: number; publicKey: string } }>).map(s => s.passkey).find(p => p?.id === d2.id)!;
      d2.setCounter(3); const m2 = await challenge(s2), created = d2.register(m2.challenge), respelt = created.publicKey.slice(0, -1) + alphabet[alphabet.indexOf(created.publicKey.at(-1)!) ^ 1];
      expect(Buffer.from(respelt, "base64url").equals(Buffer.from(created.publicKey, "base64url"))).toBe(true); expect(respelt).not.toBe(created.publicKey);
      expect((await s2.request("/passkey", "POST", { challenge: m2.challenge, ...created, publicKey: respelt }, seat2)).status).toBe(200);
      expect(counterOf().publicKey).toBe(respelt);
      const a2 = await challenge(s2), c2 = await challenge(s2);
      d2.setCounter(6); const cand = d2.remembered(a2.challenge); d2.setCounter(9);
      expect((await s2.request("/passkey", "POST", { challenge: a2.challenge, ...cand, check: { challenge: c2.challenge, id: d2.id, ...d2.assert(c2.challenge) } }, seat2)).status).toBe(200);
      expect(counterOf().counter).toBe(9);
      // Another key handed in under the same id is another passkey: it starts from its own counter (here an authenticator that
      // never counts), not the 9 of the key it replaces, so it is not locked out of the seat it now holds.
      const other = fakeAuthenticator(), a3 = await challenge(s2), c3 = await challenge(s2);
      d2.setCounter(10);
      expect((await s2.request("/passkey", "POST", { challenge: a3.challenge, ...other.remembered(a3.challenge), id: d2.id, check: { challenge: c3.challenge, id: d2.id, ...d2.assert(c3.challenge) } }, seat2)).status).toBe(200);
      expect(counterOf().counter).toBe(0);
      now += 61000; const c4 = (await challenge(s2)).challenge;
      expect((await s2.request("/passkey/session", "POST", { challenge: c4, id: d2.id, ...other.assert(c4) })).status).toBe(200);
    }
    now += 61000; const stale = await back(8); expect(stale.status).toBe(401); expect(((await stale.json()) as { error: string }).error).toBe("この端末の登録は失効したか、期限が切れました");
    expect((await back(10)).status).toBe(200);
  });
  test("a passkey returns the same member without consuming a seat; revocation closes it", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url)), device = fakeAuthenticator();
    await t.sealByOwner(owner);
    const invite = await (await t.request("/grants", "POST", { role: "participant", label: "p", seats: 2, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json();
    const cookie = await t.login(invite.url), reg = await challenge(t);
    expect((await t.request("/passkey", "POST", { challenge: reg.challenge, ...device.register(reg.challenge) }, cookie)).status).toBe(200);
    const members = async () => (await (await t.request("/grants", "GET", undefined, owner)).json()).find((g: any) => g.id === invite.grantId);
    const before = await members();
    const back = async (d = device, c?: string) => { const ch = c ?? (await challenge(t)).challenge; return t.request("/passkey/session", "POST", { challenge: ch, id: d.id, ...d.assert(ch) }); };
    // The browser lost its cookie: the passkey brings back the same member, role and seat.
    device.setCounter(1);
    const returned = await back(); expect(returned.status).toBe(200); expect(await returned.json()).toEqual({ role: "participant" });
    const fresh = returned.headers.get("Set-Cookie")!; expect(fresh).toContain("HttpOnly; Secure; SameSite=Strict");
    const next = fresh.split(";")[0]!, after = await members();
    expect(after.claimed).toBe(before.claimed); expect(after.members.map((m: any) => m.id)).toEqual(before.members.map((m: any) => m.id));
    expect((await t.request("/document", "PATCH", { type: "check", id: "c3", done: true }, next)).status).toBe(200);
    expect((await t.request("/document", "PATCH", { type: "notes", body: "x" }, next, 2)).status).toBe(403);
    now += 61000; // the login rate limit is 15 a minute
    // One member is one browser: the cookie it replaced no longer works.
    expect((await t.request("", "GET", undefined, cookie)).status).toBe(401);
    // A challenge cannot be replayed even by a device whose counter has moved on, and the counter must advance.
    const replay = (await challenge(t)).challenge; device.setCounter(2);
    expect((await back(device, replay)).status).toBe(200);
    device.setCounter(3); expect((await back(device, replay)).status).toBe(401);
    expect((await back()).status).toBe(200);
    device.setCounter(3); expect((await back()).status).toBe(401);
    // A refused attempt leaves the capsule untouched.
    const version = () => (t.db.db.query("SELECT version FROM trip_capsules").get() as { version: number }).version;
    const untouched = version(); device.setCounter(3);
    expect((await back()).status).toBe(401); expect(version()).toBe(untouched);
    device.setCounter(4);
    now += 61000; // the login rate limit is 15 a minute
    // Someone else's credential, or an unknown one, gets the same answer as a revoked member.
    const stranger = fakeAuthenticator(); expect((await back(stranger)).status).toBe(401);
    // A credential is looked up inside its own capsule: the other capsule's own challenge does not find it either.
    const other = await t.publish();
    const post = (path: string, body: unknown) => t.host.fetch(new Request(`${origin}/v1/c/${other.id}/${path}`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) }));
    const elsewhere = await (await post("passkey/challenge", {})).json() as { challenge: string };
    expect((await post("passkey/session", { challenge: elsewhere.challenge, id: device.id, ...device.assert(elsewhere.challenge) })).status).toBe(401);
    // …and this capsule's challenge is not valid over there.
    const mineHere = (await challenge(t)).challenge;
    expect((await post("passkey/session", { challenge: mineHere, id: device.id, ...device.assert(mineHere) })).status).toBe(401);
    // Nothing secret is stored or returned.
    const stored = (t.db.db.query("SELECT payload FROM trip_capsules WHERE payload LIKE ?").get(`%${device.id}%`) as any).payload as string;
    expect(stored).not.toContain(next.split("=")[1]!); expect(JSON.parse(stored).audit.map((a: any) => a.event)).toContain("passkey/session");
    now += 61000; // the login rate limit is 15 a minute
    // Revoking the member closes the passkey too; so does revoking the invite, and a purge.
    device.setCounter(10); const current = (await back()).headers.get("Set-Cookie")!.split(";")[0]!;
    const self = (await members()).members.find((m: any) => m.passkey);
    expect((await t.request("/revoke", "POST", { member: self.id, confirm: true }, owner)).status).toBe(200);
    device.setCounter(11); const refused = await back(); expect(refused.status).toBe(401); expect((await refused.json()).error).toBe("この端末の登録は失効したか、期限が切れました");
    expect((await t.request("", "GET", undefined, current)).status).toBe(401);
    now += 61000; // the login rate limit is 15 a minute
    const second = fakeAuthenticator(), seat = await t.login(invite.url), again = await challenge(t);
    expect((await t.request("/passkey", "POST", { challenge: again.challenge, ...second.register(again.challenge) }, seat)).status).toBe(200);
    expect((await t.request("/revoke", "POST", { id: invite.grantId, confirm: true }, owner)).status).toBe(200);
    second.setCounter(1); expect((await back(second)).status).toBe(401);
    const mine = fakeAuthenticator(), oc = await challenge(t), ov = await challenge(t), held = devices.get(owner)!;
    expect((await t.request("/passkey", "POST", { challenge: oc.challenge, ...mine.register(oc.challenge), check: { challenge: ov.challenge, id: held.id, ...held.assert(ov.challenge) } }, owner)).status).toBe(200);
    const last = (await challenge(t)).challenge;
    expect((await t.request("/purge", "POST", { title: t.seed.spec.title }, owner)).status).toBe(200);
    mine.setCounter(1); expect((await back(mine, last)).status).toBe(410);
  });
  test("handing out challenges writes nothing; a challenge expires; the capsule is unchanged throughout", async () => {    const t = await setup(), owner = await t.login(t.created.url), device = fakeAuthenticator();
    const row = () => t.db.db.query("SELECT version, payload FROM trip_capsules").get() as { version: number; payload: string };
    const before = row(), early = await challenge(t);
    // Anyone holding the capsule id can ask; it must cost the capsule nothing (no write, no audit entry, no version bump).
    for (let i = 0; i < 25; i++) { if (i % 10 === 9) now += 60000; await challenge(t); }
    expect(row()).toEqual(before);
    expect(JSON.parse(before.payload).audit.map((a: { event: string }) => a.event)).not.toContain("passkey/challenge");
    now += 5 * 60000 + 1;
    expect((await t.request("/passkey", "POST", { challenge: early.challenge, ...device.register(early.challenge) }, owner)).status).toBe(401);
    expect(row().version).toBe(before.version);
    // A capsule published before passkeys existed has no stored field of its own and keeps working.
    expect(JSON.parse(before.payload).spent).toBeUndefined();
    expect((await t.request("", "GET", undefined, owner)).status).toBe(200);
  });

  test("a refused registration leaves the challenge usable for the next attempt", async () => {
    const t = await setup(), owner = await t.login(t.created.url), device = fakeAuthenticator();
    const { challenge: once } = await challenge(t);
    expect((await t.request("/passkey", "POST", { challenge: once, ...fakeAuthenticator({ origin: "https://evil.example" }).register(once) }, owner)).status).toBe(400);
    expect((await (await t.request("", "GET", undefined, owner)).json()).passkey).toBe(false);
    expect((await t.request("/passkey", "POST", { challenge: once, ...device.register(once) }, owner)).status).toBe(200);
    // Once it has been used, it is refused for good.
    expect((await t.request("/passkey", "POST", { challenge: once, ...device.register(once) }, owner)).status).toBe(401);
  });

  test("a used challenge stays used until it expires, however many ceremonies follow", async () => {
    const t = await setup(), owner = await t.login(t.created.url), device = fakeAuthenticator();
    // Each request comes from its own address so the per-address limit does not hide the point.
    const from = (ip: string) => (path: string, body: unknown) => t.host.fetch(new Request(`${origin}/v1/c/${t.created.id}${path}?ui=2`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "cf-connecting-ip": ip, Cookie: owner }, body: JSON.stringify(body) }));
    const first = await (await from("10.0.0.1")("/passkey/challenge", {})).json() as { challenge: string };
    expect((await from("10.0.0.1")("/passkey", { challenge: first.challenge, ...device.register(first.challenge) })).status).toBe(200);
    for (let i = 0; i < 60; i++) {
      const post = from(`10.0.1.${i}`), next = await (await post("/passkey/challenge", {})).json() as { challenge: string };
      expect((await post("/passkey/verify", { challenge: next.challenge, id: device.id, ...device.assert(next.challenge) })).status).toBe(200);
    }
    const stored = JSON.parse((t.db.db.query("SELECT payload FROM trip_capsules").get() as { payload: string }).payload);
    expect(stored.spent.length).toBe(61);
    // The very first challenge is still inside its five minutes, and still refused.
    expect((await from("10.0.0.1")("/passkey/verify", { challenge: first.challenge, id: device.id, ...device.assert(first.challenge) })).status).toBe(401);
    // It becomes usable again for nobody: once it expires it is simply invalid.
    now += 5 * 60000 + 1;
    expect((await from("10.0.0.1")("/passkey/verify", { challenge: first.challenge, id: device.id, ...device.assert(first.challenge) })).status).toBe(401);
    expect(JSON.parse((t.db.db.query("SELECT payload FROM trip_capsules").get() as { payload: string }).payload).spent.length).toBe(61);
  });

  test("a capsule saturated with ceremonies refuses more rather than forgetting one", async () => {
    const t = await setup(), owner = await t.login(t.created.url), device = fakeAuthenticator();
    const from = (ip: string) => (path: string, body: unknown) => t.host.fetch(new Request(`${origin}/v1/c/${t.created.id}${path}?ui=2`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "cf-connecting-ip": ip, Cookie: owner }, body: JSON.stringify(body) }));
    const ceremony = async (ip: string) => { const post = from(ip), next = await (await post("/passkey/challenge", {})).json() as { challenge: string }; return (await post("/passkey/verify", { challenge: next.challenge, id: device.id, ...device.assert(next.challenge) })).status; };
    const first = await (await from("10.1.1.1")("/passkey/challenge", {})).json() as { challenge: string };
    expect((await from("10.1.1.1")("/passkey", { challenge: first.challenge, ...device.register(first.challenge) })).status).toBe(200);
    let last = 0;
    for (let i = 0; i < 100; i++) last = await ceremony(`10.1.0.${i}`);
    expect(last).toBe(429);
    // Refused because the capsule is saturated, not because a request was rate limited: the list stopped at the cap.
    expect(JSON.parse((t.db.db.query("SELECT payload FROM trip_capsules").get() as { payload: string }).payload).spent.length).toBe(100);
    // The window passes and the capsule accepts ceremonies again.
    now += 5 * 60000 + 1;
    expect(await ceremony("10.2.0.1")).toBe(200);
  });

  test("the unauthenticated endpoints share the login rate limit", async () => {
    const t = await setup();
    const device = fakeAuthenticator(), ceremony = (c: string) => ({ challenge: c, id: device.id, ...device.assert(c) });
    let last = 0;
    for (let i = 0; i < 16; i++) last = (await t.request("/passkey/challenge", "POST", {})).status;
    expect(last).toBe(429);
    now += 61000;
    const { challenge: fresh } = await challenge(t);
    // Returning by passkey draws on the same bucket as redeeming an invite does.
    for (let i = 0; i < 14; i++) last = (await t.request("/passkey/session", "POST", ceremony(fresh))).status;
    expect(last).toBe(401);
    expect((await t.request("/passkey/session", "POST", ceremony(fresh))).status).toBe(429);
    expect((await t.request("/sessions", "POST", { secret: "x".repeat(40) })).status).toBe(429);
  });
});
describe("step-up", () => {
  const window = 5 * 60000;
  const challenge = async (t: Awaited<ReturnType<typeof setup>>) => ((await (await t.request("/passkey/challenge", "POST", {})).json()) as { challenge: string }).challenge;
  const register = async (t: Awaited<ReturnType<typeof setup>>, cookie: string, device = fakeAuthenticator()) => { const c = await challenge(t); expect((await t.request("/passkey", "POST", { challenge: c, ...device.register(c) }, cookie)).status).toBe(200); return device; };
  const check = (t: Awaited<ReturnType<typeof setup>>, cookie: string, device: ReturnType<typeof fakeAuthenticator>, c: string) => t.request("/passkey/verify", "POST", { challenge: c, id: device.id, ...device.assert(c) }, cookie);
  test("important owner actions refuse a cookie alone and accept one after a passkey check", async () => {
    const t = await setup(), owner = await t.login(t.created.url), device = await register(t, owner);
    await t.sealByOwner(owner, false);  // the registration was the check
    now += window;
    const invite = { role: "participant", label: "p", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, spec = { ...t.seed.spec, summary: "書き換えた説明" };
    const actions = [["/grants", "POST", invite], ["/revoke", "POST", { id: "x", confirm: true }], ["/spec", "PATCH", { spec, confirm: true }], ["/freeze", "POST", { confirm: true }], ["/purge", "POST", { title: t.seed.spec.title }]] as const;
    for (const [path, method, body] of actions) {
      const refused = await t.request(path, method, body, owner);
      expect(refused.status).toBe(428); expect((await refused.json()).error).toBe("パスキーで本人確認してください");
    }
    // Reading and editing the plan stay on the cookie alone.
    expect((await t.request("", "GET", undefined, owner)).status).toBe(200);
    expect((await t.request("/document", "PATCH", { type: "check", id: "c3", done: true }, owner)).status).toBe(200);
    expect((await check(t, owner, device, await challenge(t))).status).toBe(200);
    const issued = await t.request("/grants", "POST", invite, owner); expect(issued.status).toBe(201);
    expect((await t.request("/revoke", "POST", { id: (await issued.json()).grantId, confirm: true }, owner)).status).toBe(200);
    expect((await t.request("/spec", "PATCH", { spec, confirm: true }, owner, 2)).status).toBe(200);
    expect((await t.request("/freeze", "POST", { confirm: true }, owner, 3)).status).toBe(200);
    expect((await t.request("/purge", "POST", { title: t.seed.spec.title }, owner)).status).toBe(200);
  });
  test("a passkey check lasts five minutes, for that session and that capsule only", async () => {
    const t = await setup(), owner = await t.login(t.created.url), device = await register(t, owner);
    await t.sealByOwner(owner, false);  // the registration was the check
    const issue = (cookie: string, role = "viewer") => t.request("/grants", "POST", { role, label: role, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, cookie);
    // The first registration was the check; it holds until five minutes have passed, and not a moment longer.
    now += window - 1; const second = await issue(owner, "owner"); expect(second.status).toBe(201);
    now += 1; expect((await issue(owner)).status).toBe(428);
    const used = await challenge(t); expect((await check(t, owner, device, used)).status).toBe(200);
    expect((await issue(owner)).status).toBe(201);
    // Another owner's session is not checked by this one's passkey check.
    const other = await t.login((await second.json()).url); expect((await issue(other)).status).toBe(428);
    now += 61000; // the login rate limit is 15 a minute
    // A used challenge, one from another capsule, an expired one, and another member's passkey or an unknown one are all refused alike.
    device.setCounter(1); expect((await check(t, other, device, await challenge(t))).status).toBe(401);
    expect((await check(t, owner, device, used)).status).toBe(401);
    const elsewhere = await t.publish(), foreign = ((await (await t.host.fetch(new Request(`${origin}/v1/c/${elsewhere.id}/passkey/challenge`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}" }))).json()) as { challenge: string }).challenge;
    expect((await check(t, owner, device, foreign)).status).toBe(401);
    const early = await challenge(t);
    expect((await check(t, owner, fakeAuthenticator(), await challenge(t))).status).toBe(401);
    const theirs = await register(t, other); expect((await check(t, owner, theirs, await challenge(t))).status).toBe(401);
    now += window + 1; expect((await check(t, owner, device, early)).status).toBe(401);
    // A refusal writes nothing and does not count as a check.
    const version = (t.db.db.query("SELECT version FROM trip_capsules WHERE payload LIKE ?").get(`%${device.id}%`) as { version: number }).version;
    const refused = await check(t, owner, fakeAuthenticator(), await challenge(t)); expect((await refused.json()).error).toBe("本人確認できませんでした");
    expect((t.db.db.query("SELECT version FROM trip_capsules WHERE payload LIKE ?").get(`%${device.id}%`) as { version: number }).version).toBe(version);
    expect((await issue(owner)).status).toBe(428);
  });
  test("a passkey check is a real assertion by this seat's passkey, and draws on the login rate limit", async () => {
    const t = await setup(), owner = await t.login(t.created.url), device = await register(t, owner), stranger = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
    await t.sealByOwner(owner, false);  // the registration was the check
    now += window;
    // Signed by another key, for another site or relying party, without user verification, or as a registration: all refused.
    for (const o of [{ key: stranger }, { origin: "https://evil.example" }, { rpId: "evil.example" }, { flags: 0x01 }, { type: "webauthn.create" }]) {
      const c = await challenge(t); expect((await t.request("/passkey/verify", "POST", { challenge: c, id: device.id, ...device.assert(c, o) }, owner)).status).toBe(401);
    }
    expect((await t.request("/freeze", "POST", { confirm: true }, owner)).status).toBe(428);
    // An authenticator that counts must move forward.
    device.setCounter(5); expect((await check(t, owner, device, await challenge(t))).status).toBe(200);
    now += 61000; // the login rate limit is 15 a minute
    expect((await check(t, owner, device, await challenge(t))).status).toBe(401);
    now += 61000;
    const junk = { challenge: "x", id: "x", clientDataJSON: "x", authenticatorData: "x", signature: "x" };
    for (let i = 0; i < 15; i++) expect((await t.request("/passkey/verify", "POST", junk, owner)).status).toBe(401);
    expect((await t.request("/passkey/verify", "POST", junk, owner)).status).toBe(429);
  });
  test("an owner without a passkey is asked to register, and the first registration counts as the check", async () => {
    // Sealing the trip is the first such action of an owner's browser (sealByOwner).
    const t = await setup(), owner = await t.login(t.created.url);
    expect((await t.request("/seal", "POST", { confirm: true }, owner)).status).toBe(428);
    await register(t, owner);
    await t.sealByOwner(owner, false);
    expect((await t.request("/freeze", "POST", { confirm: true }, owner)).status).toBe(200);
  });
  test("replacing a member's passkey needs a check by the current one in the same request, and it is used once", async () => {
    const t = await setup(), owner = await t.login(t.created.url), device = await register(t, owner), replacement = fakeAuthenticator(), stranger = fakeAuthenticator();
    await t.sealByOwner(owner, false);  // the registration was the check
    const body = async (checker?: ReturnType<typeof fakeAuthenticator>, c?: string) => { const r = await challenge(t), k = c ?? await challenge(t); return { challenge: r, ...replacement.register(r), ...(checker ? { check: { challenge: k, id: checker.id, ...checker.assert(k) } } : {}) }; };
    const replace = (b: unknown) => t.request("/passkey", "POST", b, owner);
    const back = async (d: ReturnType<typeof fakeAuthenticator>) => { const c = await challenge(t); return t.request("/passkey/session", "POST", { challenge: c, id: d.id, ...d.assert(c) }); };
    const refusedAs = async (r: Response) => { expect(r.status).toBe(401); expect((await r.json()).error).toBe("パスキーで本人確認してください"); };
    // The registration just now made this session's check (five minutes): it does not replace, nor does a check by another passkey.
    await refusedAs(await replace(await body()));
    await refusedAs(await replace(await body(stranger)));
    // A check made for another action within five minutes does not either.
    expect((await check(t, owner, device, await challenge(t))).status).toBe(200);
    await refusedAs(await replace(await body()));
    // A check whose challenge expired, or is the registration's own, is refused.
    const early = await challenge(t); now += window + 1; await refusedAs(await replace(await body(device, early)));
    const same = await challenge(t); await refusedAs(await replace({ challenge: same, ...replacement.register(same), check: { challenge: same, id: device.id, ...device.assert(same) } }));
    // The check must be a real assertion by the current passkey: another key's signature, no user verification, a registration's
    // ceremony, or a counter that does not move are refused, though the id and the challenge are right.
    const forged = async (o: Parameters<typeof device.assert>[1]) => { const r = await challenge(t), k = await challenge(t); return replace({ challenge: r, ...replacement.register(r), check: { challenge: k, id: device.id, ...device.assert(k, o) } }); };
    now += 61000; // the login rate limit is 15 a minute
    for (const o of [{ key: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey }, { flags: 0x01 }, { type: "webauthn.create" }]) await refusedAs(await forged(o));
    device.setCounter(3); expect((await check(t, owner, device, await challenge(t))).status).toBe(200);
    now += 61000; await refusedAs(await forged({}));
    now += 61000; // the login rate limit is 15 a minute
    device.setCounter(4); const ok = await body(device); expect((await replace(ok)).status).toBe(200);
    // The same request sent again is refused: its check is used.
    expect((await replace(ok)).status).toBe(401);
    // The old passkey no longer opens the seat; the new one does.
    expect((await back(device)).status).toBe(401); expect((await back(replacement)).status).toBe(200);
  });
  test("a stolen member cookie cannot swap in its own passkey", async () => {
    const t = await setup(), owner = await t.login(t.created.url), mine = await register(t, owner), thief = fakeAuthenticator();
    await t.sealByOwner(owner, false);  // the registration was the check
    // The same cookie, sent from another address and another browser, while the member's own check is still fresh.
    const stolen = (path: string, body: unknown) => t.host.fetch(new Request(`${origin}/v1/c/${t.created.id}${path}?ui=2`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", Cookie: owner, "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0", "cf-connecting-ip": "203.0.113.9" }, body: JSON.stringify(body) }));
    const c = await challenge(t), k = await challenge(t);
    expect((await stolen("/passkey", { challenge: c, ...thief.register(c) })).status).toBe(401);
    expect((await stolen("/passkey", { challenge: c, ...thief.register(c), check: { challenge: k, id: thief.id, ...thief.assert(k) } })).status).toBe(401);
    // The member's own passkey still opens the seat; the thief's does not.
    const e = await challenge(t); expect((await t.request("/passkey/session", "POST", { challenge: e, id: thief.id, ...thief.assert(e) })).status).toBe(401);
    const f = await challenge(t); expect((await t.request("/passkey/session", "POST", { challenge: f, id: mine.id, ...mine.assert(f) })).status).toBe(200);
  });
});

describe("signing out and idle sessions", () => {
  const day = 86400000, idle = 30 * day;
  const challenge = async (t: Awaited<ReturnType<typeof setup>>) => ((await (await t.request("/passkey/challenge", "POST", {})).json()) as { challenge: string }).challenge;
  const register = async (t: Awaited<ReturnType<typeof setup>>, cookie: string, device = fakeAuthenticator()) => { const c = await challenge(t); expect((await t.request("/passkey", "POST", { challenge: c, ...device.register(c) }, cookie)).status).toBe(200); return device; };
  const back = async (t: Awaited<ReturnType<typeof setup>>, device: ReturnType<typeof fakeAuthenticator>) => { const c = await challenge(t); return t.request("/passkey/session", "POST", { challenge: c, id: device.id, ...device.assert(c) }); };
  const version = (t: Awaited<ReturnType<typeof setup>>) => (t.db.db.query("SELECT version FROM trip_capsules").get() as { version: number }).version;
  const stored = (t: Awaited<ReturnType<typeof setup>>) => JSON.parse((t.db.db.query("SELECT payload FROM trip_capsules").get() as { payload: string }).payload);
  // Each call is a fresh one-seat invite from the owner, who checks with their passkey when the last check is over five minutes old.
  const owners = new WeakMap<object, string>();
  // The trip is sealed by its owner's browser as the seat is taken (sealByOwner, which makes the first check).
  const invite = async (t: Awaited<ReturnType<typeof setup>>) => {
    let owner = owners.get(t);
    if (owner) await stepUp(t.request, owner); else { owner = await t.login(t.created.url); await t.sealByOwner(owner); owners.set(t, owner); }
    return (await (await t.request("/grants", "POST", { role: "participant", label: "p", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json()) as { url: string; grantId: string };
  };
  test("a member who signs out cannot come back with a copy of the cookie, but can with their passkey", async () => {
    const t = await setup(), member = await t.login((await invite(t)).url), device = await register(t, member);
    expect((await t.request("/signout", "POST", { confirm: true })).status).toBe(401);
    expect((await t.request("/signout", "POST", {}, member)).status).toBe(400);
    const out = await t.request("/signout", "POST", { confirm: true }, member);
    expect(out.status).toBe(200); expect(out.headers.get("Set-Cookie")).toStartWith(`capsule_${t.created.id}=; `); expect(out.headers.get("Set-Cookie")).toContain("Max-Age=0");
    // A copy of the cookie kept from before is refused everywhere, and signing out again with it is refused too.
    expect((await t.request("", "GET", undefined, member)).status).toBe(401);
    expect((await t.request("/document", "PATCH", { type: "check", id: "c3", done: true }, member)).status).toBe(401);
    expect((await t.request("/signout", "POST", { confirm: true }, member)).status).toBe(401);
    // The seat and its passkey stay: the member's passkey brings them back.
    device.setCounter(1); const returned = await back(t, device); expect(returned.status).toBe(200);
    expect((await t.request("", "GET", undefined, returned.headers.get("Set-Cookie")!.split(";")[0]!)).status).toBe(200);
    expect((await t.request("", "GET", undefined, member)).status).toBe(401);
  });
  test("a member without a passkey who signs out needs a new invite", async () => {
    const t = await setup(), link = await invite(t), member = await t.login(link.url);
    expect((await t.request("/signout", "POST", { confirm: true }, member)).status).toBe(200);
    expect((await t.request("", "GET", undefined, member)).status).toBe(401);
    // The one seat of the link was taken, and re-opening the link with the old cookie is not the same browser any more.
    expect((await t.request("/sessions", "POST", { secret: new URL(link.url).hash.slice(3) }, member)).status).toBe(401);
    const again = await t.login((await invite(t)).url); expect((await t.request("", "GET", undefined, again)).status).toBe(200);
  });
  test("a session unused for 30 days is refused; one used daily lasts until its invite expires", async () => {
    const t = await setup(), link = await invite(t), started = now, idleOne = await t.login(link.url), device = await register(t, idleOne);
    const daily = await t.login((await invite(t)).url);
    // A second read within a day stores nothing, and a read is never an audit event.
    const unchanged = version(t); now += day - 1;
    expect((await t.request("", "GET", undefined, daily)).status).toBe(200); expect(version(t)).toBe(unchanged);
    now = started + 29 * day;
    expect((await t.request("", "GET", undefined, daily)).status).toBe(200); expect(version(t)).toBe(unchanged + 1);
    expect((await t.request("", "GET", undefined, daily)).status).toBe(200); expect(version(t)).toBe(unchanged + 1);
    expect(stored(t).audit.map((a: { event: string }) => a.event)).not.toContain("");
    // Thirty days to the millisecond after it was last used, the other seat's cookie is refused, and so is re-opening its link.
    now = started + idle;
    const refused = await t.request("", "GET", undefined, idleOne); expect(refused.status).toBe(401); expect((await refused.json()).error).toBe("この端末の登録は失効したか、期限が切れました");
    expect((await t.request("/sessions", "POST", { secret: new URL(link.url).hash.slice(3) }, idleOne)).status).toBe(401);
    // Its passkey still brings it back.
    device.setCounter(1); const returned = await back(t, device); expect(returned.status).toBe(200);
    expect((await t.request("", "GET", undefined, returned.headers.get("Set-Cookie")!.split(";")[0]!)).status).toBe(200);
    // The one read every 29 days lasts until the invite itself ends.
    const expires = +new Date(t.seed.spec.lifecycle.purgeAt);
    now = started + 29 * day + (expires - (started + 29 * day)) - 1; expect(now - (started + 29 * day)).toBeLessThan(idle);
    expect((await t.request("", "GET", undefined, daily)).status).toBe(200);
    now = expires; expect((await t.request("", "GET", undefined, daily)).status).toBe(410);
  });
  test("a revoked seat's 401 says the seat is gone; an idle cookie's does not", async () => {
    const text = "この端末の登録は失効したか、期限が切れました";
    const refusal = async (t: Awaited<ReturnType<typeof setup>>, cookie: string) => { const r = await t.request("", "GET", undefined, cookie); return [r.status, await r.json()]; };
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url)); owners.set(t, owner);
    await t.sealByOwner(owner);
    const self = async (cookie: string) => (await (await t.request("", "GET", undefined, cookie)).json()).self.id as string;
    // The owner revokes a member, rotates an invite, revokes an invite: each seat's cookie is told its seat is gone.
    const revoked = await t.login((await invite(t)).url);
    expect((await t.request("/revoke", "POST", { member: await self(revoked), confirm: true }, owner)).status).toBe(200);
    const rotatedLink = await invite(t), rotated = await t.login(rotatedLink.url);
    expect((await t.request("/grants", "POST", { role: "participant", label: "p", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true, rotate: rotatedLink.grantId }, owner)).status).toBe(201);
    const cutLink = await invite(t), cut = await t.login(cutLink.url);
    expect((await t.request("/revoke", "POST", { id: cutLink.grantId, confirm: true }, owner)).status).toBe(200);
    for (const cookie of [revoked, rotated, cut]) expect(await refusal(t, cookie)).toEqual([401, { error: text, seat: "gone" }]);
    // A member whose passkey brought the seat back in another browser (however many times), and a kept copy of a signed-out
    // cookie: the seat is still there, so the answer is the one an idle cookie gets. (A minute apart, for the limit on sign-ins.)
    now += 60000; const moved = await t.login((await invite(t)).url), device = await register(t, moved);
    for (let i = 1; i <= 6; i++) { now += 60000; device.setCounter(i); expect((await back(t, device)).status).toBe(200); }
    const left = await t.login((await invite(t)).url); expect((await t.request("/signout", "POST", { confirm: true }, left)).status).toBe(200);
    for (const cookie of [moved, left]) expect(await refusal(t, cookie)).toEqual([401, { error: text }]);
    // A seat taken away before the host kept the gone seats' cookies is not known to be gone: its browser keeps its keys.
    now += 60000; const earlier = await t.login((await invite(t)).url), seat = await self(earlier);
    const row = t.db.db.query("SELECT key, payload FROM trip_capsules").get() as { key: string; payload: string }, c = JSON.parse(row.payload);
    c.sessions = c.sessions.filter((s: { id: string }) => s.id !== seat); t.db.db.query("UPDATE trip_capsules SET payload = ? WHERE key = ?").run(JSON.stringify(c), row.key);
    expect(await refusal(t, earlier)).toEqual([401, { error: text }]);
    // An invite that ended takes its seat with it.
    now += 60000; const short = await t.login((await (await t.request("/grants", "POST", { role: "participant", label: "p", expiresAt: new Date(now + 2 * day).toISOString(), confirm: true }, await stepUp(t.request, owner))).json()).url);
    now += 3 * day; expect(await refusal(t, short)).toEqual([401, { error: text, seat: "gone" }]);
    // Sharing ended: every seat but the owner's is gone.
    const frozen = await t.login((await invite(t)).url);
    expect((await t.request("/freeze", "POST", { confirm: true }, owner)).status).toBe(200);
    expect(await refusal(t, frozen)).toEqual([401, { error: text, seat: "gone" }]);
    // Thirty days unused: the owner's seat is still there, and its passkey brings it back.
    now += idle; expect(await refusal(t, owner)).toEqual([401, { error: text }]);
  });
  test("the record of gone seats keeps the newest 1000", async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url)); owners.set(t, owner);
    await t.sealByOwner(owner);
    const first = await t.login((await invite(t)).url), second = await t.login((await invite(t)).url);
    const self = async (cookie: string) => (await (await t.request("", "GET", undefined, cookie)).json()).self.id as string;
    expect((await t.request("/revoke", "POST", { member: await self(first), confirm: true }, owner)).status).toBe(200);
    // 999 more seats gone since, then one more: the first falls off the end, and its browser is answered as an idle cookie is.
    const row = t.db.db.query("SELECT key, payload FROM trip_capsules").get() as { key: string; payload: string }, c = JSON.parse(row.payload);
    c.left = [...c.left, ...Array.from({ length: 999 }, (_, i) => String(i).padStart(64, "0"))]; t.db.db.query("UPDATE trip_capsules SET payload = ? WHERE key = ?").run(JSON.stringify(c), row.key);
    expect((await t.request("/revoke", "POST", { member: await self(second), confirm: true }, owner)).status).toBe(200);
    expect(stored(t).left).toHaveLength(1000);
    expect((await (await t.request("", "GET", undefined, first)).json()).seat).toBeUndefined();
    expect((await (await t.request("", "GET", undefined, second)).json()).seat).toBe("gone");
  });
  test("a session stored before idle expiry keeps working", async () => {
    const t = await setup(), member = await t.login((await invite(t)).url);
    // A capsule stored before `seen` existed: its sessions carry none, and this one was made 40 days ago.
    const row = (await t.host.store.get(t.host.digest(t.created.id)))!, c = JSON.parse(row.payload!);
    for (const s of c.sessions) { delete s.seen; s.created = s.lastUsed = now - 40 * day; }
    expect(await t.host.store.save(row, JSON.stringify(c), row.purge_at, now)).toBe(true);
    now += day;
    expect((await t.request("", "GET", undefined, member)).status).toBe(200);
    // The read writes `seen` on this member's session alone; the owner's, not read, still has none.
    expect(stored(t).sessions.map((s: { seen?: number }) => s.seen)).toEqual([undefined, now]);
    now += idle; expect((await t.request("", "GET", undefined, member)).status).toBe(401);
  });
});

describe("creators", () => {
  // A creator is a Host-wide person who may publish new trips. The IAM publisher enrolls one; a passkey is required.
  function creatorHost() {
    const db = new LocalD1(); dbs.push(db);
    const box = { identity: null as string | null };
    const host = new CloudHost({ DB: db, CAPSULE_HMAC_KEY: key, CAPSULE_ORIGIN: origin }, () => now, async () => box.identity);
    const post = (action: string, body: unknown, cookie?: string) => host.fetch(new Request(`${origin}/v1/creators/${action}`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Version/19.0 Mobile/15E148 Safari/604.1", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) }));
    const asPublisher = async <T>(f: () => Promise<T>) => { box.identity = "aws-publisher"; try { return await f(); } finally { box.identity = null; } };
    const enroll = async (label = "作成者A") => { const r = await asPublisher(() => post("enroll", { label, confirm: true })); expect(r.status).toBe(201); return new URL((await r.json()).url).hash.slice("#creator=".length); };
    const challenge = async () => (await (await post("challenge", {})).json()).challenge as string;
    const register = async (secret: string, device = fakeAuthenticator(), cookie?: string) => { const c = await challenge(); return post("register", { secret, challenge: c, ...device.register(c) }, cookie); };
    const signIn = async (device: ReturnType<typeof fakeAuthenticator>) => { const c = await challenge(); return post("session", { challenge: c, id: device.id, ...device.assert(c) }); };
    // A signed-in creator asks for a link for another device of theirs, confirming with a passkey of theirs in the same request.
    const addDevice = async (cookie: string, device: ReturnType<typeof fakeAuthenticator>) => { const c = await challenge(); return post("enroll", { confirm: true, challenge: c, id: device.id, ...device.assert(c) }, cookie); };
    const cookieOf = (r: Response) => r.headers.get("Set-Cookie")!.split(";")[0]!;
    const list = async () => (await asPublisher(() => post("list", {}))).json() as Promise<any[]>;
    const row = () => db.db.query("SELECT payload, version FROM trip_capsules").get() as { payload: string; version: number } | null;
    return { host, db, box, post, asPublisher, enroll, challenge, register, signIn, addDevice, cookieOf, list, row };
  }

  test("an enrollment link and a passkey make a creator, who can then sign in", async () => {
    const t = creatorHost(), device = fakeAuthenticator();
    const issued = await t.asPublisher(() => t.post("enroll", { label: "作成者A", confirm: true }));
    const body = await issued.json();
    expect(body.url).toStartWith(`${origin}/#creator=`); expect(body.expires).toBe(now + 86400000);
    const registered = await t.register(new URL(body.url).hash.slice(9), device);
    expect(registered.status).toBe(201); expect(await registered.json()).toEqual({ label: "作成者A" });
    const cookie = registered.headers.get("Set-Cookie")!;
    expect(cookie).toStartWith("capsule_creator="); expect(cookie).toContain("HttpOnly; Secure; SameSite=Strict; Path=/v1; Max-Age=43200");
    device.setCounter(1);
    const signedIn = await t.signIn(device); expect(signedIn.status).toBe(200); expect(await signedIn.json()).toEqual({ label: "作成者A" });
    const listed = await t.list();
    expect(listed).toEqual([{ id: expect.any(String), label: "作成者A", created: now, lastUsed: now, revoked: null, passkeys: [{ id: device.id, device: "iPhone · Safari", created: now, revoked: null }] }]);
    // Neither the link's secret nor the public key leaves the host or is stored.
    const text = JSON.stringify(listed) + t.row()!.payload;
    expect(text).not.toContain(new URL(body.url).hash.slice(9)); expect(JSON.stringify(listed)).not.toContain(device.register("z").publicKey);
  });

  test("a browser that cannot make a passkey creates no creator and does not spend the link", async () => {
    const t = creatorHost(), secret = await t.enroll(), before = t.row();
    const c = await t.challenge();
    // No passkey at all, a ceremony without user verification, and one made for another site.
    expect((await t.post("register", { secret, challenge: c })).status).toBe(400);
    expect((await t.post("register", { secret, challenge: c, ...fakeAuthenticator().register(c, { flags: 0x41 }) })).status).toBe(400);
    expect((await t.post("register", { secret, challenge: c, ...fakeAuthenticator({ origin: "https://evil.example" }).register(c) })).status).toBe(400);
    expect(t.row()).toEqual(before); expect(await t.list()).toEqual([]);
    // The same link still works once a passkey can be made, and only once.
    expect((await t.register(secret)).status).toBe(201);
    expect((await t.register(secret)).status).toBe(401);
    expect((await t.register("x".repeat(43))).status).toBe(401);
    expect(await t.list()).toHaveLength(1);
  });

  test("a creator adds a second device; losing one passkey leaves the other", async () => {
    const t = creatorHost(), phone = fakeAuthenticator(), tablet = fakeAuthenticator();
    const cookie = t.cookieOf(await t.register(await t.enroll(), phone));
    // Only a signed-in creator may ask for a link for themself, and not for a new creator.
    expect((await t.post("enroll", { confirm: true })).status).toBe(401);
    const c = await t.challenge(); expect((await t.post("enroll", { label: "別人", confirm: true, challenge: c, id: phone.id, ...phone.assert(c) }, cookie)).status).toBe(400);
    const more = await t.addDevice(cookie, phone); expect(more.status).toBe(201);
    expect((await t.register(new URL((await more.json()).url).hash.slice(9), tablet)).status).toBe(201);
    const [creator] = await t.list(); expect(creator.passkeys.map((p: any) => p.id)).toEqual([phone.id, tablet.id]);
    phone.setCounter(1); tablet.setCounter(1);
    expect((await t.signIn(phone)).status).toBe(200); expect((await t.signIn(tablet)).status).toBe(200);
    // Revoking the phone's passkey closes its sign-in and its cookie; the tablet goes on.
    expect((await t.asPublisher(() => t.post("revoke", { passkey: phone.id, confirm: true }))).status).toBe(200);
    phone.setCounter(2); tablet.setCounter(2); now += 60000;  // sign-in shares the per-address limit of 15 a minute
    expect((await t.signIn(phone)).status).toBe(401); expect((await t.signIn(tablet)).status).toBe(200);
    expect((await t.post("enroll", { confirm: true }, cookie)).status).toBe(401);
    // A credential already registered cannot be registered again.
    expect((await t.register(await t.enroll("作成者B"), tablet)).status).toBe(400);
  });

  test("revoking a creator closes every passkey, every cookie and every pending link", async () => {
    const t = creatorHost(), phone = fakeAuthenticator();
    const cookie = t.cookieOf(await t.register(await t.enroll(), phone));
    const pending = new URL((await (await t.addDevice(cookie, phone)).json()).url).hash.slice(9);
    const [creator] = await t.list();
    expect((await t.asPublisher(() => t.post("revoke", { creator: creator.id, confirm: true }))).status).toBe(200);
    phone.setCounter(1);
    expect((await t.signIn(phone)).status).toBe(401);
    expect((await t.post("enroll", { confirm: true }, cookie)).status).toBe(401);
    expect((await t.register(pending)).status).toBe(401);
    expect((await t.list())[0].revoked).toBe(now);
    expect((await t.asPublisher(() => t.post("revoke", { creator: "nobody", confirm: true }))).status).toBe(404);
  });

  test("sign-in refusals look alike, a challenge is single-use and a cookie expires", async () => {
    const t = creatorHost(), phone = fakeAuthenticator(), stranger = fakeAuthenticator();
    const cookie = t.cookieOf(await t.register(await t.enroll(), phone));
    // The counter stays 0 (an authenticator that never counts), so only the recorded challenge can refuse the replay.
    const c = await t.challenge(), ceremony = { challenge: c, id: phone.id, ...phone.assert(c) };
    expect((await t.post("session", ceremony)).status).toBe(200);
    const replay = await t.post("session", ceremony), unknown = await t.signIn(stranger), forged = await t.post("session", { ...ceremony, challenge: "x".repeat(72) });
    for (const r of [replay, unknown, forged]) { expect(r.status).toBe(401); expect(await r.json()).toEqual({ error: "サインインできませんでした" }); }
    // The cookie is signed, not stored: a tampered one is refused, and after 12 hours it is refused too.
    expect((await t.post("enroll", { confirm: true }, cookie.slice(0, -2) + "AA")).status).toBe(401);
    now += 12 * 3600000;
    expect((await t.post("enroll", { confirm: true }, cookie)).status).toBe(401);
  });

  test("a sign-in that is not a genuine ceremony for this site, by this passkey, with user verification, is refused and writes nothing", async () => {
    const t = creatorHost(), phone = fakeAuthenticator();
    await t.register(await t.enroll(), phone);
    const before = t.row(), attempt = async (o: Parameters<typeof phone.assert>[1]) => { const c = await t.challenge(); return (await t.post("session", { challenge: c, id: phone.id, ...phone.assert(c, o) })).status; };
    expect(await attempt({ origin: "https://evil.example" })).toBe(401);
    expect(await attempt({ rpId: "evil.example" })).toBe(401);
    expect(await attempt({ flags: 0x01 })).toBe(401);                  // no user verification
    expect(await attempt({ type: "webauthn.create" })).toBe(401);
    now += 60000;
    expect(await attempt({ key: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey })).toBe(401);  // another key's signature
    const stale = await t.challenge(); now += 5 * 60000 + 1;          // a challenge lives five minutes
    expect((await t.post("session", { challenge: stale, id: phone.id, ...phone.assert(stale) })).status).toBe(401);
    expect((await t.post("session", { challenge: "x".repeat(72), id: phone.id, ...phone.assert("x".repeat(72)) })).status).toBe(401);
    expect(t.row()).toEqual(before);
    // A counting authenticator must move forward.
    phone.setCounter(5); expect(await attempt({})).toBe(200);
    now += 60000; phone.setCounter(5); expect(await attempt({})).toBe(401);
  });

  test("one creator's device links cannot use up the enrollments of everyone else", async () => {
    const phone = fakeAuthenticator(), t = creatorHost(), cookie = t.cookieOf(await t.register(await t.enroll(), phone));
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) { statuses.push((await t.addDevice(cookie, phone)).status); now += 60000; }
    expect(statuses).toEqual([201, 201, 201, 429]);
    expect((await t.asPublisher(() => t.post("enroll", { label: "作成者B", confirm: true }))).status).toBe(201);
  });

  test("a challenge asked for with an enrollment link says whether the link is still usable, before any passkey is made", async () => {
    const t = creatorHost(), secret = await t.enroll(), ask = async (body: unknown) => (await t.post("challenge", body)).status;
    const before = t.row();
    expect(await ask({ secret })).toBe(200); expect(await ask({})).toBe(200);
    expect(await ask({ secret: "x".repeat(43) })).toBe(401);
    expect(t.row()).toEqual(before);
    // Used: the next browser to open the link is told before its OS makes a passkey.
    const phone = fakeAuthenticator(), cookie = t.cookieOf(await t.register(secret, phone));
    now += 60000; expect(await ask({ secret })).toBe(401);
    // A device link dies with its creator, and any link after a day.
    const device = new URL((await (await t.addDevice(cookie, phone)).json()).url).hash.slice(9), later = await t.enroll("作成者B");
    const [creator] = await t.list(); await t.asPublisher(() => t.post("revoke", { creator: creator.id, confirm: true }));
    const settled = t.row();
    expect(await ask({ secret: device })).toBe(401); expect(await ask({ secret: later })).toBe(200);
    now += 86400000; expect(await ask({ secret: later })).toBe(401); expect(await ask({ secret })).toBe(401);
    expect(t.row()).toEqual(settled);
  });

  test("a creator adds a device only with their own passkey in the same request", async () => {
    const t = creatorHost(), phone = fakeAuthenticator(), other = fakeAuthenticator();
    const cookie = t.cookieOf(await t.register(await t.enroll(), phone)); await t.register(await t.enroll("作成者B"), other);
    const before = t.row();
    // The cookie alone, another creator's passkey, one that is not registered, a forged challenge: refused alike, nothing written.
    const refusals = [await t.post("enroll", { confirm: true }, cookie), await t.addDevice(cookie, other), await t.addDevice(cookie, fakeAuthenticator())];
    const forged = "x".repeat(72); refusals.push(await t.post("enroll", { confirm: true, challenge: forged, id: phone.id, ...phone.assert(forged) }, cookie));
    for (const r of refusals) { expect(r.status).toBe(401); expect(await r.json()).toEqual({ error: "パスキーで本人確認してください" }); }
    expect(t.row()).toEqual(before);
    // With their own passkey it is issued; the same ceremony cannot be sent again.
    const c = await t.challenge(), ceremony = { confirm: true, challenge: c, id: phone.id, ...phone.assert(c) };
    expect((await t.post("enroll", ceremony, cookie)).status).toBe(201);
    expect((await t.post("enroll", ceremony, cookie)).status).toBe(401);
    // Signed by another key, without user verification, with a challenge past its five minutes, or a counter that does not move.
    now += 60000; // the login rate limit is 15 a minute
    const refused = async (o: Parameters<typeof phone.assert>[1]) => { const c = await t.challenge(); return (await t.post("enroll", { confirm: true, challenge: c, id: phone.id, ...phone.assert(c, o) }, cookie)).status; };
    expect(await refused({ key: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey })).toBe(401);
    expect(await refused({ flags: 0x01 })).toBe(401);
    const stale = await t.challenge(); now += 5 * 60000 + 1;
    expect((await t.post("enroll", { confirm: true, challenge: stale, id: phone.id, ...phone.assert(stale) }, t.cookieOf(await t.signIn(phone)))).status).toBe(401);
    phone.setCounter(7); expect((await t.addDevice(t.cookieOf(await t.signIn(phone)), phone)).status).toBe(401);
  });

  test("revoking a creator's passkey drops their unused device links", async () => {
    const t = creatorHost(), phone = fakeAuthenticator(), tablet = fakeAuthenticator();
    const cookie = t.cookieOf(await t.register(await t.enroll(), phone));
    const tabletLink = new URL((await (await t.addDevice(cookie, phone)).json()).url).hash.slice(9);
    expect((await t.register(tabletLink, tablet)).status).toBe(201);
    const pending = new URL((await (await t.addDevice(cookie, phone)).json()).url).hash.slice(9), others = await t.enroll("作成者B");
    // The phone is lost and its passkey revoked: the link it asked for goes with it, the creator and the tablet stay.
    expect((await t.asPublisher(() => t.post("revoke", { passkey: phone.id, confirm: true }))).status).toBe(200);
    now += 60000;
    expect((await t.register(pending)).status).toBe(401);
    expect(JSON.parse(t.row()!.payload).enrollments).toHaveLength(1);
    expect((await t.register(others)).status).toBe(201);
    tablet.setCounter(1); expect((await t.signIn(tablet)).status).toBe(200);
  });

  test("handing out a challenge writes nothing; only the publisher lists, revokes and enrolls new creators", async () => {
    const t = creatorHost();
    expect((await t.post("challenge", {})).status).toBe(200); expect(t.row()).toBeNull();
    expect((await t.post("list", {})).status).toBe(401);
    expect((await t.post("revoke", { creator: "x", confirm: true })).status).toBe(401);
    expect((await t.post("enroll", { label: "勝手に", confirm: true })).status).toBe(401);
    expect((await t.asPublisher(() => t.post("enroll", { confirm: true }))).status).toBe(400);
    expect(t.row()).toBeNull();
    // A link lasts one day.
    const secret = await t.enroll(); now += 86400000;
    expect((await t.register(secret)).status).toBe(401);
  });

  test("a creator who signs out on one device stays signed in on another", async () => {
    const t = creatorHost(), phone = fakeAuthenticator(), tablet = fakeAuthenticator();
    const account = async (cookie?: string) => (await (await t.host.fetch(new Request(`${origin}/v1/account`, { headers: cookie ? { Cookie: cookie } : {} }))).json()).canCreate as boolean;
    const onPhone = t.cookieOf(await t.register(await t.enroll(), phone));
    const onTablet = t.cookieOf(await t.register(new URL((await (await t.addDevice(onPhone, phone)).json()).url).hash.slice(9), tablet));
    expect(await account(onPhone)).toBe(true); expect(await account(onTablet)).toBe(true);
    expect((await t.post("signout", {})).status).toBe(401);
    const out = await t.post("signout", {}, onPhone);
    expect(out.status).toBe(200); expect(out.headers.get("Set-Cookie")).toStartWith("capsule_creator=; "); expect(out.headers.get("Set-Cookie")).toContain("Max-Age=0");
    // The phone's cookie, and any copy of it, is refused; the tablet's goes on.
    expect(await account(onPhone)).toBe(false); expect((await t.post("trips", {}, onPhone)).status).toBe(401); expect((await t.post("signout", {}, onPhone)).status).toBe(401);
    expect(await account(onTablet)).toBe(true);
    // A sign-in in the same millisecond as the sign-out is not after it; one a moment later is.
    phone.setCounter(1); expect(await account(t.cookieOf(await t.signIn(phone)))).toBe(false);
    now += 1; phone.setCounter(2); expect(await account(t.cookieOf(await t.signIn(phone)))).toBe(true);
  });

  // #108: a creator hands the right to create to one trip's owner. The link is redeemed under that trip, by its owner seat only.
  async function delegation() {
    const t = creatorHost(), phone = fakeAuthenticator(), creator = t.cookieOf(await t.register(await t.enroll(), phone));
    const req = (path: string, method = "GET", body?: unknown, cookie?: string, revision = 1) => t.host.fetch(new Request(origin + screen(path), { method, headers: { Origin: origin, "Content-Type": "application/json", "If-Match": `"${revision}"`, ...(cookie ? { Cookie: cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    // A trip made by `by`, whose owner seat this test's browser takes.
    const trip = async (by = creator) => {
      const made = await (await req("/v1/publish", "POST", { ...testTrip(), confirm: true }, by)).json();
      const seat = await req(`/v1/c/${made.id}/sessions`, "POST", { secret: new URL(made.url).hash.slice(3) });
      return { id: made.id as string, owner: seat.headers.get("Set-Cookie")!.split(";")[0]! };
    };
    // Each step is a passkey ceremony; the clock moves on so that the per-IP sign-in limit is not what answers.
    const delegate = async (cookie: string, device: ReturnType<typeof fakeAuthenticator>, ownerOf: string) => { now += 61000; const c = await t.challenge(); return t.post("enroll", { confirm: true, ownerOf, challenge: c, id: device.id, ...device.assert(c) }, cookie); };
    const redeem = async (id: string, secret: string, cookie?: string, device = fakeAuthenticator()) => { now += 61000; const c = await t.challenge(); return req(`/v1/c/${id}/creators/register`, "POST", { secret, challenge: c, ...device.register(c) }, cookie); };
    const secretOf = async (r: Response) => { expect(r.status).toBe(201); return new URL((await r.json()).url).hash.slice("#delegate=".length); };
    const account = async (cookie: string) => (await (await req("/v1/account", "GET", undefined, cookie)).json()).creator;
    return { ...t, phone, creator, req, trip, delegate, redeem, secretOf, account };
  }

  test("a creator delegates the right to create to a trip's owner, whose passkey makes them a creator who cannot read any trip", async () => {
    const t = await delegation(), mine = await t.trip();
    // The creator's cookie alone is not enough: a passkey of theirs is checked in the same request.
    expect((await t.post("enroll", { confirm: true, ownerOf: mine.id }, t.creator)).status).toBe(401);
    expect((await t.post("enroll", { confirm: true, ownerOf: mine.id })).status).toBe(401);
    const issued = await t.delegate(t.creator, t.phone, mine.id); expect(issued.status).toBe(201);
    const { url } = await issued.json(); expect(url).toStartWith(`${origin}/c/${mine.id}#delegate=`);
    const secret = new URL(url).hash.slice("#delegate=".length);
    // Not outside a trip, not under another trip, not without the owner's cookie, and not by an editor of the trip.
    const c = await t.challenge();
    expect((await t.post("register", { secret, challenge: c, ...fakeAuthenticator().register(c) })).status).toBe(401);
    const other = await t.trip();
    expect((await t.redeem(other.id, secret, other.owner)).status).toBe(401);
    expect((await t.redeem(mine.id, secret)).status).toBe(401);
    const owner = await stepUp((p, m, b, c) => t.req(`/v1/c/${mine.id}${p}`, m, b, c), mine.owner);
    t.req = await sealAt(t.req, mine.id, owner);
    for (const role of ["editor", "participant", "viewer"]) {
      const invite = await (await t.req(`/v1/c/${mine.id}/grants`, "POST", { role, label: role, expiresAt: testTrip().spec.lifecycle.purgeAt, confirm: true }, owner)).json();
      const member = (await t.req(`/v1/c/${mine.id}/sessions`, "POST", { secret: new URL(invite.url).hash.slice(3) })).headers.get("Set-Cookie")!.split(";")[0]!;
      expect((await t.redeem(mine.id, secret, member)).status).toBe(403);
    }
    // A browser that makes no passkey becomes nobody, and the link stays usable.
    now += 61000; const noPasskey = await t.challenge();
    expect((await t.req(`/v1/c/${mine.id}/creators/register`, "POST", { secret, challenge: noPasskey }, owner)).status).toBe(400);
    const device = fakeAuthenticator(), made = await t.redeem(mine.id, secret, owner, device);
    expect(made.status).toBe(201); expect(await made.json()).toEqual({ label: "作成者A の委任" });
    const delegated = t.cookieOf(made);
    // Used once only.
    expect((await t.redeem(mine.id, secret, owner)).status).toBe(401);
    // The new creator publishes and signs in again with the passkey, and reads no trip with the creator's right, not even their own.
    expect(await t.account(delegated)).toMatchObject({ label: "作成者A の委任", delegated: true, delegates: [] });
    const theirs = await (await t.req("/v1/publish", "POST", { ...testTrip(), confirm: true }, delegated)).json(); expect(theirs.id).toBeString();
    now += 61000; expect((await t.signIn(device)).status).toBe(200);
    for (const id of [mine.id, theirs.id]) {
      expect((await t.req(`/v1/c/${id}`, "GET", undefined, delegated)).status).toBe(401);
      expect((await t.req(`/v1/c/${id}/grants`, "GET", undefined, delegated)).status).toBe(401);
      expect((await t.req(`/v1/c/${id}/recover`, "POST", { confirm: true }, delegated)).status).toBe(401);
    }
    // No handing it on.
    expect((await t.delegate(delegated, device, theirs.id)).status).toBe(403);
    // The one who delegated sees them; the IAM list names who delegated.
    expect(await t.account(t.creator)).toMatchObject({ delegated: false, delegates: [{ id: expect.any(String), label: "作成者A の委任", created: expect.any(Number), device: expect.any(String) }] });
    const [listed] = (await t.account(t.creator)).delegates, self = (await t.list()).find(c => c.label === "作成者A")!;
    expect((await t.list()).find(c => c.id === listed.id)).toMatchObject({ delegatedBy: self.id });
    expect(t.row()!.payload).not.toContain(secret);
  });

  test("a creator revokes the creators they delegated to, and nobody else", async () => {
    const t = await delegation(), mine = await t.trip();
    const delegated = t.cookieOf(await t.redeem(mine.id, await t.secretOf(await t.delegate(t.creator, t.phone, mine.id)), mine.owner));
    const id = (await t.account(t.creator)).delegates[0].id;
    const other = t.cookieOf(await t.register(await t.enroll("作成者B"), fakeAuthenticator()));
    expect((await t.post("revoke", { creator: id, confirm: true })).status).toBe(401);
    expect((await t.post("revoke", { creator: id, confirm: true }, other)).status).toBe(404);
    // Not themself, not a passkey.
    const self = (await t.list()).find(c => c.label === "作成者A")!.id;
    expect((await t.post("revoke", { creator: self, confirm: true }, t.creator)).status).toBe(404);
    expect((await t.post("revoke", { passkey: t.phone.id, confirm: true }, t.creator)).status).toBe(400);
    expect((await t.req("/v1/publish", "POST", { ...testTrip(), confirm: true }, delegated)).status).toBe(201);
    expect((await t.post("revoke", { creator: id, confirm: true }, t.creator)).status).toBe(200);
    expect((await t.req("/v1/publish", "POST", { ...testTrip(), confirm: true }, delegated)).status).toBe(401);
    expect((await t.account(t.creator)).delegates).toEqual([]);
    expect((await t.post("revoke", { creator: id, confirm: true }, t.creator)).status).toBe(404);
  });

  test("delegation links are 3 a creator, apart from the IAM publisher's 20, and go with the passkey or the creator that made them", async () => {
    const t = await delegation(), mine = await t.trip(), statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await t.delegate(t.creator, t.phone, mine.id)).status);
    expect(statuses).toEqual([201, 201, 201, 429]);
    // A device link of the same creator is counted apart from their delegation links, and the IAM publisher's 20 as well.
    now += 61000; const c = await t.challenge();
    expect((await t.post("enroll", { confirm: true, challenge: c, id: t.phone.id, ...t.phone.assert(c) }, t.creator)).status).toBe(201);
    for (let i = 0; i < 20; i++) { now += 5000; await t.enroll(`作成者${i}`); }
    now += 61000; const full = await t.asPublisher(() => t.post("enroll", { label: "21人目", confirm: true }));
    expect(full.status).toBe(429); expect((await full.json()).error).toContain("登録リンクが多すぎます");
    // The IAM publisher revokes the passkey a link was asked for from: the link, not used yet, goes with it.
    now += 86400000;
    const tablet = fakeAuthenticator(), b = t.cookieOf(await t.register(await t.enroll("作成者B"), tablet)), theirs = await t.trip(b);
    const pending = await t.secretOf(await t.delegate(b, tablet, theirs.id));
    expect((await t.asPublisher(() => t.post("revoke", { passkey: tablet.id, confirm: true }))).status).toBe(200);
    expect((await t.redeem(theirs.id, pending, theirs.owner)).status).toBe(401);
    // Revoking the creator takes theirs too; the creators they delegated to stay (another person's right).
    now += 61000; const again = t.cookieOf(await t.signIn(t.phone));
    const kept = t.cookieOf(await t.redeem(mine.id, await t.secretOf(await t.delegate(again, t.phone, mine.id)), mine.owner));
    const left = await t.secretOf(await t.delegate(again, t.phone, mine.id));
    const self = (await t.list()).find(c => c.label === "作成者A")!.id;
    expect((await t.asPublisher(() => t.post("revoke", { creator: self, confirm: true }))).status).toBe(200);
    expect((await t.redeem(mine.id, left, mine.owner)).status).toBe(401);
    expect((await t.req("/v1/publish", "POST", { ...testTrip(), confirm: true }, kept)).status).toBe(201);
  });
});
describe("what a creator may do", () => {
  // A creator may make a new trip and see how to make one. Nothing more: no trip opens to a creator's cookie.
  async function signedIn() {
    const db = new LocalD1(); dbs.push(db);
    const box = { identity: null as string | null };
    const host = new CloudHost({ DB: db, CAPSULE_HMAC_KEY: key, CAPSULE_ORIGIN: origin }, () => now, async () => box.identity);
    const req = (path: string, method = "GET", body?: unknown, cookie?: string, revision = 1) => host.fetch(new Request(origin + screen(path), { method, headers: { Origin: origin, "Content-Type": "application/json", "If-Match": `"${revision}"`, ...(cookie ? { Cookie: cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    box.identity = "aws-publisher";
    const secret = new URL((await (await req("/v1/creators/enroll", "POST", { label: "作成者A", confirm: true })).json()).url).hash.slice(9);
    box.identity = null;
    const c = (await (await req("/v1/creators/challenge", "POST", {})).json()).challenge, device = fakeAuthenticator();
    const registered = await req("/v1/creators/register", "POST", { secret, challenge: c, ...device.register(c) });
    // A creator's cookie lasts 12 hours; after that the creator signs in again with the same passkey.
    const signIn = async () => { const c = (await (await req("/v1/creators/challenge", "POST", {})).json()).challenge; return (await req("/v1/creators/session", "POST", { challenge: c, id: device.id, ...device.assert(c) })).headers.get("Set-Cookie")!.split(";")[0]!; };
    return { host, db, box, req, signIn, creator: registered.headers.get("Set-Cookie")!.split(";")[0]! };
  }
  const trip = () => ({ ...testTrip(), confirm: true });

  test("only a signed-in creator is shown the recipe, has a paste checked and publishes", async () => {
    const t = await signedIn();
    expect(await (await t.req("/v1/account")).json()).toEqual({ signedIn: false, canCreate: false, creator: null, localOnly: false, assistKey: false });
    expect(await (await t.req("/v1/account", "GET", undefined, t.creator)).json()).toEqual({ signedIn: false, canCreate: true, creator: { label: "作成者A", delegated: false, delegates: [] }, localOnly: false, assistKey: false });
    expect((await t.req("/v1/recipe")).status).toBe(401);
    expect((await t.req("/v1/check", "POST", { text: JSON.stringify(testTrip()) })).status).toBe(401);
    expect((await t.req("/v1/publish", "POST", trip())).status).toBe(401);
    expect((await t.req("/v1/recipe", "GET", undefined, t.creator)).status).toBe(200);
    expect((await t.req("/v1/check", "POST", { text: JSON.stringify({ schemaVersion: 1, ...testTrip() }) }, t.creator)).status).toBe(200);
    expect((await t.req("/v1/publish", "POST", trip(), t.creator)).status).toBe(201);
    // A forged or revoked cookie is no creator.
    expect((await t.req("/v1/recipe", "GET", undefined, t.creator.slice(0, -2) + "AA")).status).toBe(401);
    const [listed] = await (t.box.identity = "aws-publisher", await t.req("/v1/creators/list", "POST", {})).json();
    await t.req("/v1/creators/revoke", "POST", { creator: listed.id, confirm: true }); t.box.identity = null;
    expect((await t.req("/v1/publish", "POST", trip(), t.creator)).status).toBe(401);
    expect(await (await t.req("/v1/account", "GET", undefined, t.creator)).json()).toMatchObject({ canCreate: false, creator: null });
  });

  test("a creator cannot read any trip, even one they made, nor recover its owner", async () => {
    const t = await signedIn();
    const made = await (await t.req("/v1/publish", "POST", trip(), t.creator)).json(), path = `/v1/c/${made.id}`;
    expect((await t.req(path, "GET", undefined, t.creator)).status).toBe(401);
    expect((await t.req(path + "/grants", "GET", undefined, t.creator)).status).toBe(401);
    expect((await t.req(path + "/history", "GET", undefined, t.creator)).status).toBe(401);
    expect((await t.req(path + "/revise", "POST", { text: "{}", confirm: true }, t.creator)).status).toBe(401);
    expect((await t.req(path + "/recover", "POST", { confirm: true }, t.creator)).status).toBe(401);
    // The owner link in the response is what gives this browser the owner seat.
    const seat = await t.req(path + "/sessions", "POST", { secret: new URL(made.url).hash.slice(3) });
    const owner = await stepUp((p, m, b, c) => t.req(path + p, m, b, c), seat.headers.get("Set-Cookie")!.split(";")[0]!);
    t.req = await sealAt(t.req, made.id, owner);
    const opened = await t.req(path, "GET", undefined, `${t.creator}; ${owner}`);
    expect(opened.status).toBe(200); expect((await opened.json()).role).toBe("owner");
    expect((await t.req(path + "/grants", "POST", { role: "viewer", label: "閲覧", expiresAt: testTrip().spec.lifecycle.purgeAt, confirm: true }, owner)).status).toBe(201);
  });

  test("a creator who lost the answer retries the operation id and gets the owner link while the seat is still free", async () => {
    const t = await signedIn(), operationId = "0123456789abcdef".repeat(2), rows = () => t.db.db.query("SELECT * FROM trip_capsules").all().length;
    const claim = (id: string, url: string) => t.req(`/v1/c/${id}/sessions`, "POST", { secret: new URL(url).hash.slice(3) });
    const before = rows(), first = await (await t.req("/v1/publish", "POST", { ...trip(), operationId }, t.creator)).json();
    const again = await t.req("/v1/publish", "POST", { ...trip(), operationId }, t.creator); expect(again.status).toBe(200);
    const replay = await again.json();
    expect(replay).toMatchObject({ id: first.id, hash: first.hash, replayed: true }); expect(replay.url).toBeString(); expect(rows()).toBe(before + 1);
    // The lost link stops working: only one owner invite is live at a time. An answer lost again is retried again.
    const twice = await (await t.req("/v1/publish", "POST", { ...trip(), operationId }, t.creator)).json(); expect(twice.url).toBeString();
    expect((await claim(first.id, first.url)).status).toBe(401);
    expect((await claim(first.id, replay.url)).status).toBe(401);
    expect((await claim(first.id, twice.url)).status).toBe(200);
    // Once the seat is taken, a retry is only told the trip exists. The creator gets nothing more than the first answer held.
    const taken = await (await t.req("/v1/publish", "POST", { ...trip(), operationId }, t.creator)).json();
    expect(taken).toEqual({ id: first.id, hash: first.hash, replayed: true });
    // Another creator's same operation id is another trip.
    t.box.identity = "aws-publisher";
    const secret = new URL((await (await t.req("/v1/creators/enroll", "POST", { label: "作成者B", confirm: true })).json()).url).hash.slice(9);
    t.box.identity = null;
    const c = (await (await t.req("/v1/creators/challenge", "POST", {})).json()).challenge;
    const other = (await t.req("/v1/creators/register", "POST", { secret, challenge: c, ...fakeAuthenticator().register(c) })).headers.get("Set-Cookie")!.split(";")[0]!;
    const theirs = await t.req("/v1/publish", "POST", { ...trip(), operationId }, other); expect(theirs.status).toBe(201);
    expect((await theirs.json()).id).not.toBe(first.id); expect(rows()).toBe(before + 2);
  });

  test("a creator's retry never takes over an owner invite the IAM publisher recovered", async () => {
    const t = await signedIn(), operationId = "00112233445566778899aabbccddeeff";
    const first = await (await t.req("/v1/publish", "POST", { ...trip(), operationId }, t.creator)).json(), path = `/v1/c/${first.id}`;
    now += 3600000;
    t.box.identity = "aws-publisher"; const recovered = await (await t.req(path + "/recover", "POST", { confirm: true })).json(); t.box.identity = null;
    expect(await (await t.req("/v1/publish", "POST", { ...trip(), operationId }, t.creator)).json()).toEqual({ id: first.id, hash: first.hash, replayed: true });
    expect((await t.req(path + "/sessions", "POST", { secret: new URL(recovered.url).hash.slice(3) })).status).toBe(200);
  });

  test("a creator's retry never takes over a recovered owner invite, even when the trip is purged within the claim window", async () => {
    const t = await signedIn(), operationId = "0f".repeat(16), short = trip();
    short.spec.lifecycle.purgeAt = new Date(now + 36 * 3600000).toISOString();
    short.spec.trip = { ...short.spec.trip, startsOn: "2026-09-16", endsOn: "2026-09-16" };
    short.document.items = short.document.items.map(i => ({ ...i, day: "2026-09-16", startsAt: "2026-09-16T10:00:00+09:00", endsAt: undefined }));
    const first = await t.req("/v1/publish", "POST", { ...short, operationId }, t.creator); expect(first.status).toBe(201);
    const made = await first.json(), path = `/v1/c/${made.id}`;
    now += 3600000;
    t.box.identity = "aws-publisher"; const recovered = await (await t.req(path + "/recover", "POST", { confirm: true })).json(); t.box.identity = null;
    expect((await (await t.req("/v1/publish", "POST", { ...short, operationId }, t.creator)).json()).url).toBeUndefined();
    expect((await t.req(path + "/sessions", "POST", { secret: new URL(recovered.url).hash.slice(3) })).status).toBe(200);
  });

  test("a creator's retry keeps the first owner invite's claim window and gives no link after it", async () => {
    const t = await signedIn(), operationId = "fedcba9876543210".repeat(2);
    const first = await (await t.req("/v1/publish", "POST", { ...trip(), operationId }, t.creator)).json();
    now += 2 * 86400000;
    const replay = await (await t.req("/v1/publish", "POST", { ...trip(), operationId }, await t.signIn())).json();
    expect(replay.url).toBeString();
    // The fresh link closes when the first one would have: three days from publishing, not from the retry.
    now += 86400000;
    expect((await t.req(`/v1/c/${first.id}/sessions`, "POST", { secret: new URL(replay.url).hash.slice(3) })).status).toBe(401);
    expect(await (await t.req("/v1/publish", "POST", { ...trip(), operationId }, await t.signIn())).json()).toEqual({ id: first.id, hash: first.hash, replayed: true });
  });

  describe("trips the creator has not given an owner yet", () => {
    const trips = (t: Awaited<ReturnType<typeof signedIn>>, body: unknown = {}, cookie = t.creator) => t.req("/v1/creators/trips", "POST", body, cookie);
    const claim = (t: Awaited<ReturnType<typeof signedIn>>, id: string, url: string) => t.req(`/v1/c/${id}/sessions`, "POST", { secret: new URL(url).hash.slice(3) });

    test("a saved trip nobody owns is listed to its creator by title, dates and deletion date only", async () => {
      const t = await signedIn();
      expect(await (await trips(t)).json()).toEqual([]);
      const made = await (await t.req("/v1/publish", "POST", trip(), t.creator)).json();
      const listed = await (await trips(t)).json();
      expect(listed).toEqual([{ id: made.id, title: testTrip().spec.title, startsOn: testTrip().spec.trip.startsOn, endsOn: testTrip().spec.trip.endsOn, purgeAt: testTrip().spec.lifecycle.purgeAt, created: now }]);
      // Without a creator's cookie there is no list, and a trip that is not one's own is not found.
      expect((await trips(t, {}, "")).status).toBe(401);
      expect((await trips(t, { id: "0".repeat(32), owner: true })).status).toBe(404);
    });

    test("the creator takes a fresh owner link from the list; once the seat is taken the trip is handed over for good", async () => {
      const t = await signedIn();
      const made = await (await t.req("/v1/publish", "POST", trip(), t.creator)).json(), path = `/v1/c/${made.id}`;
      now += 4 * 86400000;  // the first owner link's claim window has closed
      const fresh = await trips(t, { id: made.id, owner: true }, await t.signIn()); expect(fresh.status).toBe(201);
      const { url } = await fresh.json(); const creator = await t.signIn();
      expect((await claim(t, made.id, made.url)).status).toBe(401);
      const seat = await claim(t, made.id, url); expect(seat.status).toBe(200);
      const owner = await stepUp((p, m, b, c) => t.req(path + p, m, b, c), seat.headers.get("Set-Cookie")!.split(";")[0]!);
      t.req = await sealAt(t.req, made.id, owner);
      // The owner sees that the creator made the owner link again. (The seal dropped the names of the lines before it, #712.)
      const lines = await (await t.req(path + "/history", "GET", undefined, owner)).json();
      expect(lines.map(({ at, ...rest }: { at: number }) => rest).slice(0, 2)).toEqual([{ event: "sessions", role: "owner", device: "不明な端末" }, { event: "creator-owner", role: "owner", by: "作成者" }]);
      expect(await (await trips(t, {}, creator)).json()).toEqual([]);
      expect((await trips(t, { id: made.id, owner: true }, creator)).status).toBe(404);
      expect((await trips(t, { id: made.id, purge: true, confirm: true }, creator)).status).toBe(404);
      // The owner loses the device and the IAM publisher recovers the owner invite: the trip does not come back to the creator.
      t.box.identity = "aws-publisher"; expect((await t.req(path + "/recover", "POST", { confirm: true })).status).toBe(201); t.box.identity = null;
      expect(await (await trips(t, {}, creator)).json()).toEqual([]);
      expect((await trips(t, { id: made.id, owner: true }, creator)).status).toBe(404);
    });

    test("the creator deletes a trip nobody owns, and it leaves the list and the quota", async () => {
      const t = await signedIn();
      const made = await (await t.req("/v1/publish", "POST", trip(), t.creator)).json();
      expect((await trips(t, { id: made.id, purge: true })).status).toBe(400);
      expect((await trips(t, { id: made.id, purge: true, confirm: true })).status).toBe(200);
      expect(await (await trips(t)).json()).toEqual([]);
      expect((await claim(t, made.id, made.url)).status).toBe(410);
      now += 60000;
      for (let i = 0; i < 5; i++) expect((await t.req("/v1/publish", "POST", trip(), t.creator)).status).toBe(201);
      now += 60000;
      for (let i = 0; i < 5; i++) expect((await t.req("/v1/publish", "POST", trip(), t.creator)).status).toBe(201);
    });

    test("a trip whose owner seat was taken before handing over was recorded is still handed over", async () => {
      const t = await signedIn();
      const made = await (await t.req("/v1/publish", "POST", trip(), t.creator)).json();
      expect((await claim(t, made.id, made.url)).status).toBe(200);
      // As a capsule claimed before `ownedAt` existed looks.
      for (const row of t.db.db.query("SELECT key, payload FROM trip_capsules WHERE payload LIKE '%ownedAt%'").all() as Array<{ key: string; payload: string }>) {
        const c = JSON.parse(row.payload); delete c.ownedAt; t.db.db.query("UPDATE trip_capsules SET payload = ? WHERE key = ?").run(JSON.stringify(c), row.key);
      }
      expect(await (await trips(t)).json()).toEqual([]);
      expect((await trips(t, { id: made.id, owner: true })).status).toBe(404);
      expect((await trips(t, { id: made.id, purge: true, confirm: true })).status).toBe(404);
    });

    test("the newest is listed first, a publish refused for the quota leaves nothing behind, and the IAM publisher is not shown the ids", async () => {
      const t = await signedIn(), ids: string[] = [];
      for (let i = 0; i < 10; i++) { if (i && i % 5 === 0) now += 60000; now += 1; ids.push((await (await t.req("/v1/publish", "POST", trip(), t.creator)).json()).id); }
      now += 60000;
      expect((await t.req("/v1/publish", "POST", trip(), t.creator)).status).toBe(429);
      expect((await (await trips(t)).json()).map((x: { id: string }) => x.id)).toEqual([...ids].reverse());
      t.box.identity = "aws-publisher";
      const [listed] = await (await t.req("/v1/creators/list", "POST", {})).json(); t.box.identity = null;
      expect(listed.unowned).toBeUndefined();
    });

    test("creator step-up: five minutes after signing in, a trip is neither handed over nor deleted until the creator signs in again", async () => {
      const t = await signedIn();
      const made = await (await t.req("/v1/publish", "POST", trip(), t.creator)).json(), before = t.db.db.query("SELECT * FROM trip_capsules").all();
      now += 5 * 60000;
      for (const body of [{ id: made.id, owner: true }, { id: made.id, purge: true, confirm: true }]) {
        const r = await trips(t, body); expect(r.status).toBe(428); expect((await r.json()).error).toBe("パスキーで本人確認してください");
      }
      expect(t.db.db.query("SELECT * FROM trip_capsules").all()).toEqual(before);
      // Listing and saving go on with the same cookie.
      expect((await trips(t)).status).toBe(200);
      expect((await t.req("/v1/publish", "POST", trip(), t.creator)).status).toBe(201);
      const fresh = await t.signIn();
      expect((await trips(t, { id: made.id, owner: true }, fresh)).status).toBe(201);
      expect((await trips(t, { id: made.id, purge: true, confirm: true }, fresh)).status).toBe(200);
    });

    test("another creator sees none of them and can do nothing to them", async () => {
      const t = await signedIn();
      const made = await (await t.req("/v1/publish", "POST", trip(), t.creator)).json();
      t.box.identity = "aws-publisher";
      const secret = new URL((await (await t.req("/v1/creators/enroll", "POST", { label: "作成者B", confirm: true })).json()).url).hash.slice(9);
      t.box.identity = null;
      const c = (await (await t.req("/v1/creators/challenge", "POST", {})).json()).challenge;
      const other = (await t.req("/v1/creators/register", "POST", { secret, challenge: c, ...fakeAuthenticator().register(c) })).headers.get("Set-Cookie")!.split(";")[0]!;
      expect(await (await trips(t, {}, other)).json()).toEqual([]);
      expect((await trips(t, { id: made.id, owner: true }, other)).status).toBe(404);
      expect((await trips(t, { id: made.id, purge: true, confirm: true }, other)).status).toBe(404);
      expect(await (await trips(t)).json()).toHaveLength(1);
    });
  });

  test("a creator keeps at most 10 trips and makes at most 5 a minute, apart from the IAM publisher", async () => {
    const t = await signedIn();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await t.req("/v1/publish", "POST", trip(), t.creator)).status);
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
    now += 60000;
    for (let i = 0; i < 5; i++) statuses.push((await t.req("/v1/publish", "POST", trip(), t.creator)).status);
    expect(statuses.slice(6)).toEqual([201, 201, 201, 201, 201]);
    expect((await (await t.req("/v1/publish", "POST", trip(), t.creator)).json()).error).toBe("操作が多すぎます。1分後に再試行してください");
    now += 60000;
    expect((await (await t.req("/v1/publish", "POST", trip(), t.creator)).json()).error).toBe("同時に保持できる旅行は10件までです");
    t.box.identity = "aws-publisher";
    expect((await t.req("/v1/publish", "POST", trip())).status).toBe(201);
  });
});
describe("pasting an answer from a chat assistant", () => {
  const post = (t: Awaited<ReturnType<typeof setup>>, path: string, body: unknown) =>
    t.host.fetch(new Request(origin + path, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  const paste = (trip: unknown) => `承知しました。ご希望の旅程です。\n\n\`\`\`json\n${JSON.stringify(trip, null, 2)}\n\`\`\`\n\nいかがでしょうか。`;

  test("the instructions are handed out to whoever may make a trip, and to nobody else", async () => {
    const t = await setup(), anonymous = new CloudHost({ DB: t.db, CAPSULE_HMAC_KEY: key, CAPSULE_ORIGIN: origin }, () => now);
    const refused = await anonymous.fetch(new Request(origin + "/v1/recipe", { headers: { Origin: origin } }));
    expect(refused.status).toBe(401); expect(await refused.json()).toEqual({ error: "作成者としてサインインしてください" });
    expect((await anonymous.fetch(new Request(origin + "/v1/check", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ text: "x" }) }))).status).toBe(401);
    const response = await t.host.fetch(new Request(origin + "/v1/recipe", { headers: { Origin: origin } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kind: "trip", text: recipe.text });
    expect(recipe.text).toContain("bun run validate");
  });

  test("a board's instructions are asked for by its kind; a kind not registered is 404, and none is the trip's", async () => {
    const t = await setup(), get = (q: string) => t.host.fetch(new Request(origin + "/v1/recipe" + q, { headers: { Origin: origin } }));
    expect(await (await get("?kind=board")).json()).toEqual({ kind: "board", text: boardRecipe });
    expect(await (await get("?kind=trip")).json()).toEqual({ kind: "trip", text: recipe.text });
    for (const q of ["?kind=x", "?kind=constructor", "?kind="]) expect((await get(q)).status).toBe(404);
  });

  test("a pasted board is checked as a board, by the kind it names: summarised without a count of plans, or what is wrong", async () => {
    const t = await setup(), board = { schemaVersion: 1, ...testBoard() };
    expect(await (await post(t, "/v1/check", { text: paste(board) })).json()).toEqual({ ok: true, title: "テストの出欠", purgeAt: board.spec.lifecycle.purgeAt, sha256: expect.any(String), trip: { spec: board.spec, document: board.document } });
    const broken = structuredClone(board) as any; broken.document.items = []; broken.spec.theme.accent = "red";
    const body = await (await post(t, "/v1/check", { text: paste(broken) })).json() as { ok: boolean; errors: Array<{ path: string }>; messages: string[] };
    expect([body.ok, body.errors.map(e => e.path)]).toEqual([false, ["spec.theme.accent", "document"]]);
    expect(body.messages.length).toBe(2);
  });

  test("a pasted answer is checked and summarised, without a cookie", async () => {
    const t = await setup(), trip = { schemaVersion: 1, ...testTrip() };
    const response = await post(t, "/v1/check", { text: paste(trip) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, title: "テスト旅行", purgeAt: "2026-10-26T00:00:00+09:00", items: 3, sha256: expect.any(String), trip: { spec: trip.spec, document: trip.document } });
  });

  test("what is wrong comes back as sentences a person can act on", async () => {
    const t = await setup(), broken = { schemaVersion: 1, ...testTrip() };
    broken.spec.theme.accent = "red"; broken.document.items[0]!.title = "";
    const body = await (await post(t, "/v1/check", { text: paste(broken) })).json() as { ok: boolean; errors: Array<{ path: string }>; messages: string[] };
    expect(body.ok).toBe(false);
    expect(body.errors.map(e => e.path)).toEqual(["spec.theme.accent", "document.items.0.title"]);
    expect(body.messages).toEqual(["差し色: 形式が正しくありません", "1 つめの予定の題: 1 文字以上で指定してください"]);
  });

  test("an answer with no trip in it says so instead of listing fields", async () => {
    const t = await setup();
    for (const [text, reason] of [["すみません、作れませんでした。", "not-json"], ["", "empty"], [`案1 ${JSON.stringify(testTrip())} 案2 ${JSON.stringify(testTrip())}`, "many"]] as const) {
      const body = await (await post(t, "/v1/check", { text })).json();
      expect(body).toEqual({ ok: false, reason });
    }
  });

  test("a paste that is too long is refused before it is parsed, counted in bytes", async () => {
    const t = await setup();
    // Japanese is three bytes a character, so the limit has to be measured in bytes to mean anything.
    expect((await post(t, "/v1/check", { text: "あ".repeat(70_000) })).status).toBe(413);
    expect((await post(t, "/v1/check", { text: "x".repeat(200_001) })).status).toBe(413);
    expect((await post(t, "/v1/check", { text: "x".repeat(200_000) })).status).toBe(200);
  });

  test("nothing the answer carried besides the trip is echoed back", async () => {
    const t = await setup(), secret = "k=" + "S".repeat(43);
    const body = await (await post(t, "/v1/check", { text: paste({ schemaVersion: 1, ...testTrip(), link: `https://trip.example/c/abc#${secret}` }) })).json() as { ok: boolean; trip: Record<string, unknown> };
    expect(body.ok).toBe(true);
    expect(Object.keys(body.trip)).toEqual(["spec", "document"]);
    expect(JSON.stringify(body)).not.toContain(secret);
  });

  test("neither endpoint touches the capsule", async () => {
    const t = await setup(), before = t.db.db.query("SELECT payload, version FROM trip_capsules").get() as { payload: string; version: number };
    await t.host.fetch(new Request(origin + "/v1/recipe", { headers: { Origin: origin } }));
    await post(t, "/v1/check", { text: paste({ schemaVersion: 1, ...testTrip() }) });
    await post(t, "/v1/check", { text: "だめな返事" });
    expect(t.db.db.query("SELECT payload, version FROM trip_capsules").get()).toEqual(before);
  });

  test("they draw on the same per-address limit as everything else", async () => {
    const t = await setup();
    let last = 0;
    for (let i = 0; i < 302; i++) last = (await t.host.fetch(new Request(origin + "/v1/recipe", { headers: { Origin: origin } }))).status;
    expect(last).toBe(429);
  });
});
describe("時刻を変えたら並びも移る", () => {
  const day = "2026-09-24", at = (time: string, on = day) => `${on}T${time}:00+09:00`;
  const make = (id: string, time?: string, on = day) => ({ id, title: id, day: on, kind: "activity", status: "confirmed", revision: 1, ...(time ? { startsAt: at(time, on) } : {}) });
  // The day reads 9:00, (no time), 12:00, 15:00; another day holds 10:00 and 18:00. Published in that order, so nothing has been placed yet.
  async function trip(first = [make("nine", "09:00"), make("untimed"), make("noon", "12:00"), make("three", "15:00")]) {
    const t = await setup(), seed = testTrip();
    seed.document.items = [...first, make("next-ten", "10:00", "2026-09-25"), make("next-six", "18:00", "2026-09-25")] as typeof seed.document.items;
    const created = await publishUntimed(t.host, seed), plain = capsuleAt(t.host, created.id); let revision = 1;
    const owner = await stepUp(plain, (await plain("/sessions", "POST", { secret: new URLSearchParams(new URL(created.url).hash.slice(1)).get("k") })).headers.get("Set-Cookie")!.split(";")[0]!);
    // Sealed by the owner's browser as its seat is taken (src/test-fixture.ts sealedTrip), then read and written as that browser does.
    const sealed = sealedRequests(plain, created.id, await sealedTrip(plain, created.id, owner)), call = (path: string, method: string, body: unknown, cookie?: string) => sealed(path, method, body, cookie, revision);
    const items = async () => (await (await call("", "GET", undefined, owner)).json()).document.items as Array<{ id: string; day: string; startsAt?: string; revision: number }>;
    const save = async (item: object) => { const res = await call("/document", "PATCH", { type: "item", item }, owner); expect(res.status).toBe(200); revision++; return (await items()).map(i => i.id); };
    return { items, save };
  }
  test("a new time moves the item to where that time belongs in its day; items without a time and the other days stay put", async () => {
    const t = await trip();
    expect(await t.save(make("nine", "13:00"))).toEqual(["untimed", "noon", "nine", "three", "next-ten", "next-six"]);
    expect((await t.items()).find(i => i.id === "nine")).toMatchObject({ startsAt: at("13:00"), revision: 2 });
    // Later than everything: after the day's last item. Earlier than everything: before the first item with a later time.
    expect(await t.save(make("noon", "16:00"))).toEqual(["untimed", "nine", "three", "noon", "next-ten", "next-six"]);
    expect(await t.save(make("three", "08:00"))).toEqual(["untimed", "three", "nine", "noon", "next-ten", "next-six"]);
  });
  test("an edit that leaves the time alone, or takes it away, leaves the item where it is", async () => {
    const t = await trip();
    expect(await t.save({ ...make("three", "15:00"), title: "題だけ変えた" })).toEqual(["nine", "untimed", "noon", "three", "next-ten", "next-six"]);
    // The same instant written another way is the same time.
    expect(await t.save({ ...make("nine"), startsAt: "2026-09-24T00:00:00.000Z" })).toEqual(["nine", "untimed", "noon", "three", "next-ten", "next-six"]);
    expect(await t.save(make("noon"))).toEqual(["nine", "untimed", "noon", "three", "next-ten", "next-six"]);
  });
  test("an item given its first time moves; in a day published out of order only the saved item moves", async () => {
    const t = await trip();
    expect(await t.save(make("untimed", "16:00"))).toEqual(["nine", "noon", "three", "untimed", "next-ten", "next-six"]);
    // 15:00, 9:00, 12:00 as published. Saving 9:00 as 10:00 puts it before the first item that starts later; the other two are not sorted.
    const mixed = await trip([make("three", "15:00"), make("nine", "09:00"), make("noon", "12:00")]);
    expect(await mixed.save(make("nine", "10:00"))).toEqual(["nine", "three", "noon", "next-ten", "next-six"]);
    expect(await mixed.save({ ...make("noon", "12:00"), title: "題だけ" })).toEqual(["nine", "three", "noon", "next-ten", "next-six"]);
  });
  test("an item moved to another day takes its place by time there", async () => {
    const t = await trip();
    expect(await t.save(make("nine", "12:00", "2026-09-25"))).toEqual(["untimed", "noon", "three", "next-ten", "nine", "next-six"]);
  });
  test("a new item with a time goes where the time belongs; one without goes last", async () => {
    const t = await trip();
    expect(await t.save(make("ten-thirty", "10:30"))).toEqual(["nine", "untimed", "ten-thirty", "noon", "three", "next-ten", "next-six"]);
    expect(await t.save(make("someday"))).toEqual(["nine", "untimed", "ten-thirty", "noon", "three", "next-ten", "next-six", "someday"]);
    // The first item of a day that has none goes to the end of the list.
    expect(await t.save(make("last-day", "07:00", "2026-09-26"))).toEqual(["nine", "untimed", "ten-thirty", "noon", "three", "next-ten", "next-six", "someday", "last-day"]);
  });
});
describe("予定の並べ替え", () => {
  const day = "2026-09-24", at = (time: string, on = day) => `${on}T${time}:00+09:00`, utc = (time: string, on = day) => new Date(at(time, on)).toISOString();
  const make = (id: string, time?: string, extra: object = {}) => ({ id, title: id, day, kind: "activity", status: "confirmed", revision: 1, ...(time ? { startsAt: at(time) } : {}), ...extra });
  type Stored = { id: string; day: string; startsAt?: string; endsAt?: string; timeTentative?: boolean; revision: number };
  // A trip whose first day holds the given items, followed by one item on the next day. Every write goes through `move`, which counts the version.
  async function trip(items: object[]) {
    const t = await setup(), seed = testTrip(); seed.document.items = [...items, { ...make("tomorrow", "10:00"), day: "2026-09-25", startsAt: at("10:00", "2026-09-25") }] as typeof seed.document.items;
    const created = await publishUntimed(t.host, seed), plain = capsuleAt(t.host, created.id); let revision = 1;
    const join = async (url: string) => (await plain("/sessions", "POST", { secret: new URLSearchParams(new URL(url).hash.slice(1)).get("k") })).headers.get("Set-Cookie")!.split(";")[0]!;
    const owner = await stepUp(plain, await join(created.url));
    // Sealed by the owner's browser as its seat is taken (src/test-fixture.ts sealedTrip), then read and written as that browser does.
    const sealed = sealedRequests(plain, created.id, await sealedTrip(plain, created.id, owner)), call = (path: string, method: string, body: unknown, cookie?: string, version = revision) => sealed(path, method, body, cookie, version);
    const invite = async (role: string) => { const g = await call("/grants", "POST", { role, label: role, expiresAt: seed.spec.lifecycle.purgeAt, confirm: true }, owner); expect(g.status).toBe(201); return join((await g.json()).url); };
    const items_ = async (cookie = owner) => (await (await call("", "GET", undefined, cookie)).json()).document.items as Stored[];
    const move = async (id: string, before: string | null, cookie = owner, version = revision) => { const res = await call("/document", "PATCH", { type: "move", id, before }, cookie, version); if (res.status === 200) revision++; return res; };
    return { call, invite, owner, items: items_, move, bump: () => { revision++; }, ids: async () => (await items_()).map(i => i.id) };
  }
  const three = () => trip([make("nine", "09:00"), make("noon", "12:00"), make("three", "15:00")]);
  test("the third item dropped before the first goes half an hour ahead of it, marked a placeholder; its version goes up and the answer says so", async () => {
    const t = await three(), before = await t.items(), r = await t.move("three", "nine");
    expect(r.status).toBe(200); expect(await r.json()).toEqual({ revision: 2, moved: { id: "three", startsAt: utc("08:30") } });
    expect(await t.ids()).toEqual(["three", "nine", "noon", "tomorrow"]);
    const after = await t.items(); expect(after[0]).toEqual({ ...before[2]!, startsAt: utc("08:30"), timeTentative: true, revision: 2 });
    // Nothing else changed: the other items are the same objects, and the next day is where it was.
    for (const id of ["nine", "noon", "tomorrow"]) expect(after.find(i => i.id === id)).toEqual(before.find(i => i.id === id));
  });
  test("a time that already fits its new neighbours is kept, and so are the version and the mark", async () => {
    const t = await trip([make("nine", "09:00"), make("ten", "10:00"), make("untimed"), make("three", "15:00")]), r = await t.move("ten", "three");
    expect(r.status).toBe(200); expect(await r.json()).toEqual({ revision: 2 });
    expect(await t.ids()).toEqual(["nine", "untimed", "ten", "three", "tomorrow"]); expect((await t.items())[2]).toEqual(make("ten", "10:00") as Stored);
    // A placeholder that fits stays a placeholder, and a decided time stays decided.
    const marked = await trip([make("nine", "09:00"), make("ten", "10:00", { timeTentative: true }), make("three", "15:00")]);
    expect(await (await marked.move("ten", "three")).json()).toEqual({ revision: 2 }); expect((await marked.items())[1]).toEqual(make("ten", "10:00", { timeTentative: true }) as Stored);
  });
  test("between two items: when the one before ends, an hour after it starts when it has no end, or halfway in five-minute steps when that would pass the one after", async () => {
    const wide = await three(); expect(await (await wide.move("nine", "three")).json()).toEqual({ revision: 2, moved: { id: "nine", startsAt: utc("13:00") } });
    const ends = await trip([make("nine", "09:00"), make("lunch", "12:00", { endsAt: at("12:45") }), make("three", "15:00")]);
    expect(await (await ends.move("nine", "three")).json()).toEqual({ revision: 2, moved: { id: "nine", startsAt: utc("12:45") } });
    // An end past the next start is not a place between them: halfway between the two starts.
    const overlap = await trip([make("nine", "09:00"), make("long", "12:00", { endsAt: at("16:00") }), make("three", "15:00")]);
    expect(await (await overlap.move("nine", "three")).json()).toEqual({ revision: 2, moved: { id: "nine", startsAt: utc("13:30") } });
    const tight = await trip([make("first", "10:00"), make("second", "10:20"), make("late", "18:00")]);
    expect(await (await tight.move("late", "second")).json()).toEqual({ revision: 2, moved: { id: "late", startsAt: utc("10:10") } });
    const tighter = await trip([make("first", "10:02"), make("second", "10:04"), make("late", "18:00")]);
    // Never earlier than the one before, even when the five-minute step would fall there.
    expect(await (await tighter.move("late", "second")).json()).toEqual({ revision: 2, moved: { id: "late", startsAt: utc("10:02") } });
  });
  test("dropped last: an hour after the one before (or when it ends); when that would leave the day, the same time as the one before", async () => {
    const t = await three(); expect(await (await t.move("nine", null)).json()).toEqual({ revision: 2, moved: { id: "nine", startsAt: utc("16:00") } });
    expect(await t.ids()).toEqual(["noon", "three", "nine", "tomorrow"]);
    const night = await trip([make("early", "08:00"), make("late", "23:50")]); expect(await (await night.move("early", null)).json()).toEqual({ revision: 2, moved: { id: "early", startsAt: utc("23:50") } });
    const dawn = await trip([make("first", "00:10"), make("second", "09:00")]); expect(await (await dawn.move("second", "first")).json()).toEqual({ revision: 2, moved: { id: "second", startsAt: utc("00:10") } });
  });
  test("an item without a time is given one where it was dropped, marked a placeholder; neighbours without a time are looked past", async () => {
    const t = await trip([make("nine", "09:00"), make("untimed"), make("noon", "12:00"), make("three", "15:00")]);
    expect(await (await t.move("untimed", "nine")).json()).toEqual({ revision: 2, moved: { id: "untimed", startsAt: utc("08:30") } });
    expect((await t.items())[0]).toEqual({ ...make("untimed"), startsAt: utc("08:30"), timeTentative: true, revision: 2 } as Stored);
    // Dropped between two timed items, it goes an hour after the one before.
    const between = await trip([make("nine", "09:00"), make("noon", "12:00"), make("untimed")]);
    expect(await (await between.move("untimed", "noon")).json()).toEqual({ revision: 2, moved: { id: "untimed", startsAt: utc("10:00") } });
    // "three" dropped before "nine" has only an untimed item above it, so it goes ahead of nine.
    const past = await trip([make("untimed"), make("nine", "09:00"), make("noon", "12:00"), make("three", "15:00")]);
    expect(await (await past.move("three", "nine")).json()).toEqual({ revision: 2, moved: { id: "three", startsAt: utc("08:30") } });
    expect((await past.items())[0]).toEqual(make("untimed") as Stored);
  });
  test("an item without a time in a day with no times takes 09:00 of its own zone; its end is kept only when it still comes after", async () => {
    const t = await trip([make("a"), make("b", undefined, { endsAt: at("10:00") })]);
    expect(await (await t.move("a", null)).json()).toEqual({ revision: 2, moved: { id: "a", startsAt: utc("09:00") } });
    expect(await (await t.move("b", "a")).json()).toEqual({ revision: 3, moved: { id: "b", startsAt: utc("08:30") } });
    expect((await t.items())[0]).toMatchObject({ id: "b", startsAt: utc("08:30"), endsAt: utc("10:00"), timeTentative: true });
    const late = await trip([make("nine", "09:00"), make("c", undefined, { endsAt: at("09:30") })]);
    expect(await (await late.move("c", null)).json()).toEqual({ revision: 2, moved: { id: "c", startsAt: utc("10:00") } });
    expect((await late.items())[1]).toEqual({ ...make("c"), startsAt: utc("10:00"), timeTentative: true, revision: 2 } as Stored);
    // Kept in Los Angeles time, dropped before 00:10 Tokyo time (the day before there): no neighbour's time is its day, so 09:00 in Los Angeles.
    const zones = await trip([make("tokyo", "00:10"), make("la", undefined, { timezone: "America/Los_Angeles" })]);
    expect(await (await zones.move("la", "tokyo")).json()).toEqual({ revision: 2, moved: { id: "la", startsAt: "2026-09-24T16:00:00.000Z" } });
  });
  test("an item without a time stays without one while the others of its day are moved and edited", async () => {
    const t = await trip([make("nine", "09:00"), make("untimed"), make("noon", "12:00"), make("three", "15:00")]);
    await t.move("three", "nine"); await t.move("nine", null);
    const r = await t.call("/document", "PATCH", { type: "item", item: { ...make("noon", "12:00"), title: "昼" } }, t.owner); expect(r.status).toBe(200); t.bump();
    expect((await t.items()).find(i => i.id === "untimed")).toEqual(make("untimed") as Stored);
  });
  test("a time changed by a move is marked a placeholder; an edit may keep or clear the mark, and it is read back", async () => {
    const t = await three(); await t.move("three", "nine");
    expect((await t.items())[0]).toMatchObject({ id: "three", timeTentative: true });
    const r = await t.call("/document", "PATCH", { type: "item", item: { ...make("three", "08:30") } }, t.owner); expect(r.status).toBe(200); t.bump();
    expect((await t.items())[0]).toEqual({ ...make("three", "08:30"), revision: 3 });
    expect((await t.call("/document", "PATCH", { type: "item", item: { ...make("three", "08:30"), timeTentative: true } }, t.owner)).status).toBe(200); t.bump();
    expect((await t.items())[0]).toMatchObject({ id: "three", timeTentative: true, revision: 4 });
    expect(await refusal(t.call("/document", "PATCH", { type: "item", item: { ...make("three", "08:30"), timeTentative: "yes" } }, t.owner))).toBe("browser");
  });
  test("a suggestion added to the plan goes after its day's last item, at the time the host gives it there, marked a placeholder", async () => {
    const t = await trip([make("nine", "09:00", { endsAt: at("10:30") }), make("untimed")]);
    expect((await t.call("/document", "PATCH", { type: "suggest", author: "みどり", body: "夜は星を見たい" }, t.owner)).status).toBe(200); t.bump();
    const suggestion = (await (await t.call("", "GET", undefined, t.owner)).json()).document.suggestions.at(-1).id;
    expect((await t.call("/document", "PATCH", { type: "promote", id: suggestion, day }, t.owner)).status).toBe(200); t.bump();
    const items = await t.items(); expect(items.map(i => i.id).slice(0, 2)).toEqual(["nine", "untimed"]); expect(items.at(-1)!.id).toBe("tomorrow");
    expect(items[2]).toMatchObject({ day, startsAt: utc("10:30"), timeTentative: true, revision: 1 });
    // A day with nothing on it: 09:00. A day that is no date is refused.
    const s2 = (await t.call("/document", "PATCH", { type: "suggest", author: "みどり", body: "朝市" }, t.owner)); expect(s2.status).toBe(200); t.bump();
    const second = (await (await t.call("", "GET", undefined, t.owner)).json()).document.suggestions.at(-1).id;
    // One that is no date at all is the browser's to refuse as it makes the item; one outside the trip, the host's.
    for (const [bad, by] of [["2026-09-99", "browser"], ["1800-01-01", 400], ["2026-09-27", 400]] as const) expect(await refusal(t.call("/document", "PATCH", { type: "promote", id: second, day: bad }, t.owner))).toBe(by);
    expect((await t.call("/document", "PATCH", { type: "promote", id: second, day: "2026-09-26" }, t.owner)).status).toBe(200); t.bump();
    expect((await t.items()).at(-1)).toMatchObject({ day: "2026-09-26", startsAt: "2026-09-26T00:00:00.000Z", timeTentative: true });
  });
  test("removing a suggestion already added to the plan leaves its item in the plan", async () => {
    const t = await trip([make("nine", "09:00")]);
    expect((await t.call("/document", "PATCH", { type: "suggest", author: "みどり", body: "夜は星を見たい" }, t.owner)).status).toBe(200); t.bump();
    const suggestion = (await (await t.call("", "GET", undefined, t.owner)).json()).document.suggestions.at(-1).id;
    expect((await t.call("/document", "PATCH", { type: "promote", id: suggestion, day }, t.owner)).status).toBe(200); t.bump();
    expect((await t.call("/document", "PATCH", { type: "remove", list: "suggestions", id: suggestion }, t.owner)).status).toBe(200); t.bump();
    const document = (await (await t.call("", "GET", undefined, t.owner)).json()).document;
    expect(document.suggestions).toEqual([]);
    expect(document.items.map((i: { id: string }) => i.id)[0]).toBe("nine"); expect(document.items[1]).toMatchObject({ day, title: "夜は星を見たい", description: "夜は星を見たい" });
  });
  test("a time that comes out the same, or that no rule can keep inside the item's own day, is left alone: no new version, nothing reported", async () => {
    // Published out of order: noon, nine, noon. The last dropped before "nine" sits between 12:00 and 9:00; halfway is clamped to 12:00, its own time.
    const same = await trip([make("first-noon", "12:00"), make("nine", "09:00"), make("second-noon", "12:00")]);
    expect(await (await same.move("second-noon", "nine")).json()).toEqual({ revision: 2 }); expect((await same.items())[1]).toMatchObject({ id: "second-noon", startsAt: at("12:00"), revision: 1 });
    // An item kept in Los Angeles time, dropped before 0:10 Tokyo time: half an hour earlier and 0:10 itself are both the 23rd in Los Angeles.
    const zones = await trip([make("tokyo", "00:10"), make("la", undefined, { startsAt: "2026-09-24T10:00:00-07:00", timezone: "America/Los_Angeles" })]);
    const r = await zones.move("la", "tokyo"); expect(r.status).toBe(200); expect(await r.json()).toEqual({ revision: 2 });
    expect((await zones.items())[0]).toMatchObject({ id: "la", startsAt: "2026-09-24T10:00:00-07:00", revision: 1 });
  });
  test("a move that ends on the time the item already has, or that no time of its own day fits, changes no time and no version", async () => {
    // Published out of order: 12:00, 9:00, 12:00. The last one dropped before 9:00 would go to 12:30, past 9:00, so halfway: back on 12:00... which it has.
    const mixed = await trip([make("a", "12:00"), make("b", "09:00"), make("c", "12:00")]);
    expect(await (await mixed.move("c", "b")).json()).toEqual({ revision: 2 }); expect(await mixed.ids()).toEqual(["a", "c", "b", "tomorrow"]); expect((await mixed.items())[1]).toMatchObject({ startsAt: at("12:00"), revision: 1 });
    // An item on Los Angeles time dropped before 00:10 Tokyo time: half an hour earlier and 00:10 itself are both the day before in Los Angeles.
    const zones = await trip([make("tokyo", "00:10"), make("la", undefined, { timezone: "America/Los_Angeles", startsAt: "2026-09-24T10:00:00-07:00" })]);
    const r = await zones.move("la", "tokyo"); expect(r.status).toBe(200); expect(await r.json()).toEqual({ revision: 2 });
    expect(await zones.ids()).toEqual(["la", "tokyo", "tomorrow"]); expect((await zones.items())[0]).toMatchObject({ startsAt: "2026-09-24T10:00:00-07:00", revision: 1 });
  });
  test("the end moves by as much as the start", async () => {
    const t = await trip([make("nine", "09:00"), make("noon", "12:00"), make("three", "15:00", { endsAt: at("16:45") })]);
    await t.move("three", "nine"); expect((await t.items())[0]).toMatchObject({ startsAt: utc("08:30"), endsAt: utc("10:15") });
  });
  test("an id that is not there, a target on another day and an item before itself are refused and change nothing", async () => {
    const t = await three();
    for (const [id, before] of [["nobody", "nine"], ["three", "nobody"], ["three", "tomorrow"], ["three", "three"], ["tomorrow", "nine"]] as const) { const r = await t.move(id, before); expect(r.status).toBe(400); expect((await r.json()).error).toBe("予定の並びを確認してください"); }
    expect((await t.call("/document", "PATCH", { type: "move", id: "three" }, t.owner)).status).toBe(400);
    expect(await t.ids()).toEqual(["nine", "noon", "three", "tomorrow"]); expect((await (await t.call("", "GET", undefined, t.owner)).json()).document.revision).toBe(1);
    // The only item of its day dropped last stays where it is.
    expect((await t.move("tomorrow", null)).status).toBe(200); expect(await t.ids()).toEqual(["nine", "noon", "three", "tomorrow"]);
  });
  test("owner and editor move; participant, viewer and anyone after sharing ends are refused; a stale version is 409", async () => {
    const t = await three(), editor = await t.invite("editor"), participant = await t.invite("participant"), viewer = await t.invite("viewer");
    expect((await t.move("three", "nine", participant)).status).toBe(403); expect((await t.move("three", "nine", viewer)).status).toBe(403);
    expect((await t.move("three", "nine", editor)).status).toBe(200);
    expect((await t.move("noon", "three", t.owner, 1)).status).toBe(409); expect(await t.ids()).toEqual(["three", "nine", "noon", "tomorrow"]);
    expect((await t.call("/freeze", "POST", { confirm: true }, t.owner)).status).toBe(200);
    expect((await t.move("noon", "three")).status).toBe(403);
  });
  test("in the reflection window an editor still moves an item; a participant does not", async () => {
    const t = await three(), editor = await t.invite("editor"), participant = await t.invite("participant");
    now = +new Date("2026-09-27T00:00:00Z");
    expect((await t.move("three", "nine", participant)).status).toBe(403); expect((await t.move("three", "nine", editor)).status).toBe(200);
  });
  test("`order`, the operation `move` replaced, is no longer known", async () => {
    const t = await three(), r = await t.call("/document", "PATCH", { type: "order", day, ids: ["three", "nine", "noon"] }, t.owner);
    expect(r.status).toBe(400); expect(await t.ids()).toEqual(["nine", "noon", "three", "tomorrow"]);
    expect((await (await t.call("", "GET", undefined, t.owner)).json()).document.revision).toBe(1);
  });
  // 予定の間に足す: an `item` with `after` goes right after that item of its day, and the host fits its time there.
  const add = async (t: Awaited<ReturnType<typeof trip>>, item: object, after: string, cookie = t.owner) => { const r = await t.call("/document", "PATCH", { type: "item", item, after }, cookie); if (r.status === 200) t.bump(); return r; };
  test("予定の間に足す: a new item goes right after the one named; a time that fits there is kept, one that does not is fitted and reported", async () => {
    const t = await three(), fits = await add(t, make("ten", "10:00"), "nine");
    expect(fits.status).toBe(200); expect(await fits.json()).toEqual({ revision: 2 });
    expect(await t.ids()).toEqual(["nine", "ten", "noon", "three", "tomorrow"]); expect((await t.items())[1]).toEqual(make("ten", "10:00") as Stored);
    // 08:00 after the 10:00 item does not fit: an hour after it (it has no end), a placeholder, and the answer says so.
    const early = await add(t, make("early", "08:00"), "ten");
    expect(await early.json()).toEqual({ revision: 3, moved: { id: "early", startsAt: utc("11:00") } });
    expect(await t.ids()).toEqual(["nine", "ten", "early", "noon", "three", "tomorrow"]);
    expect((await t.items())[2]).toEqual({ ...make("early"), startsAt: utc("11:00"), timeTentative: true, revision: 1 } as Stored);
    // A decided time past the next item does not fit either: it is fitted between the two, and becomes a placeholder.
    const late = await trip([make("nine", "09:00"), make("noon", "12:00")]);
    expect(await (await add(late, make("y", "13:00"), "nine")).json()).toEqual({ revision: 2, moved: { id: "y", startsAt: utc("10:00") } });
    expect((await late.items())[1]).toMatchObject({ id: "y", startsAt: utc("10:00"), timeTentative: true });
    // After an item with an end: its end.
    const ends = await trip([make("nine", "09:00", { endsAt: at("09:40") }), make("noon", "12:00")]);
    expect(await (await add(ends, make("x", "07:00"), "nine")).json()).toEqual({ revision: 2, moved: { id: "x", startsAt: utc("09:40") } });
  });
  test("予定の間に足す: on a day of items at the same time the new one goes where it was asked, not last", async () => {
    const t = await trip([make("a", "10:00"), make("b", "10:00"), make("c", "10:00")]);
    expect((await add(t, make("new", "10:00"), "a")).status).toBe(200); expect(await t.ids()).toEqual(["a", "new", "b", "c", "tomorrow"]);
    // Without `after`, as before: by its time, after the last one that is not later.
    expect((await t.call("/document", "PATCH", { type: "item", item: make("plain", "10:00") }, t.owner)).status).toBe(200); t.bump();
    expect(await t.ids()).toEqual(["a", "new", "b", "c", "plain", "tomorrow"]);
  });
  test("予定の間に足す: an `after` that is not there, is on another day, or an item that already exists is refused and changes nothing", async () => {
    const t = await three();
    for (const [item, after] of [[make("x", "10:00"), "nobody"], [make("x", "10:00"), "tomorrow"], [make("noon", "10:00"), "nine"], [make("x", "10:00"), "x"]] as const) {
      const r = await add(t, item, after); expect(r.status).toBe(400); expect((await r.json()).error).toBe("予定の並びを確認してください");
    }
    expect(await t.ids()).toEqual(["nine", "noon", "three", "tomorrow"]); expect((await (await t.call("", "GET", undefined, t.owner)).json()).document.revision).toBe(1);
  });
  test("予定の間に足す: an editor may; a participant and a viewer may not", async () => {
    const t = await three(), editor = await t.invite("editor"), participant = await t.invite("participant"), viewer = await t.invite("viewer");
    expect((await add(t, make("x", "10:00"), "nine", participant)).status).toBe(403); expect((await add(t, make("x", "10:00"), "nine", viewer)).status).toBe(403);
    expect((await add(t, make("x", "10:00"), "nine", editor)).status).toBe(200); expect(await t.ids()).toEqual(["nine", "x", "noon", "three", "tomorrow"]);
  });
  test("a trip whose timeline page is switched off refuses the move", async () => {
    const t = await three(), spec = structuredClone(testTrip().spec); spec.navigation = spec.navigation.filter(n => n !== spec.modules.find(m => m.kind === "day-timeline")!.id);
    expect((await t.call("/spec", "PATCH", { spec, confirm: true }, t.owner)).status).toBe(200); t.bump();
    const r = await t.move("three", "nine"); expect(r.status).toBe(403); expect((await r.json()).error).toBe("このモジュールは無効です");
  });
});
describe("the operator's list and terminate", () => {
  // The IAM publisher (the operator) lists every live capsule and ends one; a browser's cookie can do neither.
  async function operator() {
    const db = new LocalD1(); dbs.push(db);
    const box = { identity: "aws-publisher" as string | null };
    const host = new CloudHost({ DB: db, CAPSULE_HMAC_KEY: key, CAPSULE_ORIGIN: origin }, () => now, async () => box.identity);
    const req = (path: string, method = "GET", body?: unknown, cookie?: string, revision = 1) => host.fetch(new Request(origin + screen(path), { method, headers: { Origin: origin, "Content-Type": "application/json", "If-Match": `"${revision}"`, ...(cookie ? { Cookie: cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    const publish = async () => { const r = await req("/v1/publish", "POST", { ...testTrip(), confirm: true }); expect(r.status).toBe(201); return await r.json() as { id: string; url: string }; };
    const list = async () => { const r = await req("/v1/capsules/list", "POST", {}); expect(r.status).toBe(200); return await r.json() as Array<Record<string, unknown>>; };
    const login = async (id: string, url: string) => (await req(`/v1/c/${id}/sessions`, "POST", { secret: new URL(url).hash.slice(3) })).headers.get("Set-Cookie")!.split(";")[0]!;
    return { db, box, req, publish, list, login };
  }

  test("lists every live capsule with its counts and nothing of the trip itself", async () => {
    const t = await operator(), a = await t.publish(), b = await t.publish();
    // The creators' registry is a row of the same table; it is no capsule.
    expect((await t.req("/v1/creators/enroll", "POST", { label: "作成者A", confirm: true })).status).toBe(201);
    t.box.identity = null; await t.login(a.id, a.url); t.box.identity = "aws-publisher";
    const listed = await t.list();
    expect(listed.map(c => c.id).sort()).toEqual([a.id, b.id].sort());
    for (const c of listed) {
      expect(Object.keys(c).sort()).toEqual(["created", "grants", "id", "kind", "members", "mustSeal", "purgeAt", "sealed", "state", "updated"]);
      expect(c).toMatchObject({ kind: "trip", state: "active", purgeAt: testTrip().spec.lifecycle.purgeAt, grants: 1 });
    }
    expect(listed.find(c => c.id === a.id)!.members).toBe(1); expect(listed.find(c => c.id === b.id)!.members).toBe(0);
    const text = JSON.stringify(listed);
    for (const word of ["テスト旅行", "集合", "destinations", "items", "label", "digest", "secret", "title"]) expect(text).not.toContain(word);
  });

  test("a browser cannot list or terminate", async () => {
    const t = await operator(), a = await t.publish();
    t.box.identity = null; const owner = await t.login(a.id, a.url);
    expect((await t.req("/v1/capsules/list", "POST", {}, owner)).status).toBe(401);
    expect((await t.req(`/v1/c/${a.id}/terminate`, "POST", { id: a.id, confirm: true }, owner)).status).toBe(401);
    expect((await t.req(`/v1/c/${a.id}`, "GET", undefined, owner)).status).toBe(200);
  });

  test("terminating needs the capsule id typed again, then the capsule is gone at once", async () => {
    const t = await operator(), a = await t.publish(), b = await t.publish();
    t.box.identity = null; const owner = await t.login(a.id, a.url); t.box.identity = "aws-publisher";
    expect((await t.req(`/v1/c/${a.id}/terminate`, "POST", { id: b.id, confirm: true })).status).toBe(400);
    expect((await t.req(`/v1/c/${a.id}/terminate`, "POST", { id: a.id })).status).toBe(400);
    expect((await t.req(`/v1/c/${a.id}`, "GET", undefined, owner)).status).toBe(200);
    expect((await t.req(`/v1/c/${a.id}/terminate`, "POST", { id: a.id, confirm: true })).status).toBe(200);
    expect((await t.req(`/v1/c/${a.id}`, "GET", undefined, owner)).status).toBe(410);
    expect((await t.req(`/v1/c/${a.id}/terminate`, "POST", { id: a.id, confirm: true })).status).toBe(410);
    expect((await t.list()).map(c => c.id)).toEqual([b.id]);
    const row = t.db.db.query("SELECT payload, purged_at FROM trip_capsules WHERE purged_at IS NOT NULL").get() as { payload: string | null; purged_at: number };
    expect(row).toEqual({ payload: null, purged_at: now });
  });

  test("a capsule stored before it held its id is listed as id null until someone writes to it", async () => {
    const t = await operator(), a = await t.publish();
    const stored = t.db.db.query("SELECT payload FROM trip_capsules WHERE owner_key IS NOT NULL").get() as { payload: string }, old = JSON.parse(stored.payload);
    delete old.id; t.db.db.query("UPDATE trip_capsules SET payload=? WHERE owner_key IS NOT NULL").run(JSON.stringify(old));
    expect((await t.list()).map(c => c.id)).toEqual([null]);
    t.box.identity = null; const owner = await stepUp((p, m, b, c) => t.req(`/v1/c/${a.id}${p}`, m, b, c), await t.login(a.id, a.url));
    t.req = await sealAt(t.req, a.id, owner); t.box.identity = "aws-publisher";
    expect((await t.req(`/v1/c/${a.id}/document`, "PATCH", { type: "notes", body: "メモ" }, owner)).status).toBe(200);
    expect((await t.list()).map(c => c.id)).toEqual([a.id]);
  });
});

test("owner-approved invites hide the trip until approval; rejection keeps the seat consumed", async () => {
  const db = new LocalD1(); let identity: string | null = "creator-1", now = +new Date("2026-09-17T00:00:00Z");
  const host = new CloudHost({ DB: db, CAPSULE_HMAC_KEY: "secret".repeat(10), CAPSULE_ORIGIN: origin }, () => now, async () => identity);
  let req: Req = (path: string, method = "GET", body?: unknown, cookie?: string) => host.fetch(new Request(origin + screen(path), { method, headers: { Origin: origin, "Content-Type": "application/json", "If-Match": '"1"', ...(cookie ? { Cookie: cookie } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }));
  try {
    const created = await (await req("/v1/publish", "POST", { ...testTrip(), confirm: true })).json(), path = `/v1/c/${created.id}`; identity = null;
    const claim = (url: string) => req(path + "/sessions", "POST", { secret: new URL(url).hash.slice(3) });
    const owner = await stepUp((p, m, b, c) => req(path + p, m, b, c), (await claim(created.url)).headers.get("Set-Cookie")!.split(";")[0]!);
    req = await sealAt(req, created.id, owner);
    const issue = async (body: object) => (await req(path + "/grants", "POST", { role: "participant", label: "招待", expiresAt: testTrip().spec.lifecycle.purgeAt, confirm: true, ...body }, owner));
    // The default is automatic, as before.
    const auto = await claim((await (await issue({})).json()).url); expect(await auto.json()).toEqual({ role: "participant" });
    expect((await req(path, "GET", undefined, auto.headers.get("Set-Cookie")!.split(";")[0]!)).status).toBe(200);
    // An owner's own invite cannot ask for approval.
    expect((await issue({ role: "owner", approval: "owner" })).status).toBe(400);
    const invite = await (await issue({ approval: "owner", seats: 2 })).json();
    const pending = await claim(invite.url), body = await pending.json(), cookie = pending.headers.get("Set-Cookie")!.split(";")[0]!;
    expect(body).toMatchObject({ role: "participant", pending: true }); expect(body.code).toMatch(/^\d{6}$/);
    const hidden = await req(path, "GET", undefined, cookie); expect(hidden.status).toBe(403);
    const hiddenBody = await hidden.json(); expect(hiddenBody.spec).toBeUndefined(); expect(hiddenBody.code).toBe(body.code); expect(hiddenBody.pending).toBe(true);
    expect((await req(path + "/document", "PATCH", { type: "notes", body: "x" }, cookie)).status).toBe(403);
    expect((await req(path + "/theme.css", "GET", undefined, cookie)).status).toBe(403);
    const listed = (await (await req(path + "/grants", "GET", undefined, owner)).json()).find((g: any) => g.id === invite.grantId);
    expect(listed.members[0]).toMatchObject({ pending: true, code: body.code });
    // Not the pending member, nor any non-owner, can approve.
    expect((await req(path + "/approve", "POST", { member: listed.members[0].id, approve: true, confirm: true }, cookie)).status).toBe(403);
    const ok = await req(path + "/approve", "POST", { member: listed.members[0].id, approve: true, confirm: true }, owner); expect(ok.status).toBe(200);
    expect((await req(path, "GET", undefined, cookie)).status).toBe(200);
    // A second seat is refused: it goes, and the seat does not come back.
    const second = await claim(invite.url), cookie2 = second.headers.get("Set-Cookie")!.split(";")[0]!;
    const again = (await (await req(path + "/grants", "GET", undefined, owner)).json()).find((g: any) => g.id === invite.grantId).members.find((m: any) => m.pending);
    expect((await req(path + "/approve", "POST", { member: again.id, approve: false, confirm: true }, owner)).status).toBe(200);
    expect((await req(path, "GET", undefined, cookie2)).status).toBe(401);
    expect((await claim(invite.url)).status).toBe(401);
    // Rotating an approval invite keeps its approval even when the request names none; only the owner may ask for one.
    const rotated = await (await issue({ rotate: invite.grantId })).json();
    expect((await (await claim(rotated.url)).json()).pending).toBe(true);
  } finally { db.close(); }
});

// The per-capsule count (#609): only requests that passed authentication are counted, so knowing an id is not enough to lock members out.
const asIp = (t: Awaited<ReturnType<typeof setup>>, ip: string, path: string, method: string, body?: unknown, cookie?: string) => t.host.fetch(new Request(`${origin}/v1/c/${t.created.id}${screen(path)}`, { method, headers: { Origin: origin, "Content-Type": "application/json", "cf-connecting-ip": ip, ...(cookie ? { Cookie: cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
const secretOf = (url: string) => new URL(url).hash.slice(3);
test("a cookie-less flood does not lock members out of their trip", async () => {
  const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
  await t.sealByOwner(owner);
  const issued = await (await t.request("/grants", "POST", { role: "participant", label: "旅行メンバー用", seats: 1, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json();
  const participant = await t.login(issued.url);
  for (let i = 0; i < 601; i++) {
    const ip = `10.2.${i >> 8}.${i & 255}`;
    const res = i % 2 ? await asIp(t, ip, "/passkey/challenge", "POST", {}) : await asIp(t, ip, "", "GET");
    expect(res.status).toBe(i % 2 ? 200 : 401);
  }
  expect((await asIp(t, "10.2.9.9", "", "GET", undefined, participant)).status).toBe(200);
  expect((await asIp(t, "10.2.9.9", "", "GET", undefined, owner)).status).toBe(200);
});
test("join from another address is not held back by one address's login limit", async () => {
  const t = await setup(), bad = "x".repeat(40);
  let last = 0;
  for (let i = 0; i < 16; i++) last = (await asIp(t, "10.3.0.1", "/sessions", "POST", { secret: bad })).status;
  expect(last).toBe(429);
  const joined = await asIp(t, "10.3.0.2", "/sessions", "POST", { secret: secretOf(t.created.url) });
  expect(joined.status).toBe(200); expect(joined.headers.get("Set-Cookie")).toBeTruthy();
  expect((await asIp(t, "10.3.0.1", "/sessions", "POST", { secret: secretOf(t.created.url) })).status).toBe(429);
});
test("authenticated requests are still held to 600 a minute per capsule", async () => {
  const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
  await t.sealByOwner(owner);
  // grant:<id> allows 120 a minute, so six grants are needed to reach the capsule's 600.
  const seats: string[] = [];
  for (let i = 0; i < 6; i++) {
    const issued = await (await t.request("/grants", "POST", { role: "participant", label: "旅行メンバー用", seats: 1, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json();
    const res = await asIp(t, `10.4.0.${i}`, "/sessions", "POST", { secret: secretOf(issued.url) }); expect(res.status).toBe(200); seats.push(res.headers.get("Set-Cookie")!.split(";")[0]!);
  }
  now += 61000; // a fresh window: the setup requests above are not counted
  let first = -1;
  for (let i = 0; i < 606 && first < 0; i++) if ((await asIp(t, `10.5.${i >> 8}.${i & 255}`, "", "GET", undefined, seats[i % 6])).status === 429) first = i;
  expect(first).toBe(600);
});

describe("a creator's API key", () => {
  const apiKey = "sk-ant-api03-" + "x".repeat(40);
  function keyHost(accepts = true) {
    const db = new LocalD1(); dbs.push(db);
    const box = { identity: null as string | null }, seen: string[] = [];
    const host = new CloudHost({ DB: db, CAPSULE_HMAC_KEY: key, CAPSULE_ORIGIN: origin, VERIFY_KEY: async k => { seen.push(k); return accepts; }, ASSIST: { generate: async () => ({ kind: "text", text: "{}" }), dispatch: async () => {} } }, () => now, async () => box.identity);
    const send = (path: string, method: string, body?: unknown, cookie?: string) => host.fetch(new Request(origin + path, { method, headers: { Origin: origin, "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }));
    const device = fakeAuthenticator();
    const signIn = async () => { const c = (await (await send("/v1/creators/challenge", "POST", {})).json()).challenge as string; return (await send("/v1/creators/session", "POST", { challenge: c, id: device.id, ...device.assert(c) })).headers.get("Set-Cookie")!.split(";")[0]!; };
    const creator = async () => {
      box.identity = "aws-publisher";
      const secret = new URL((await (await send("/v1/creators/enroll", "POST", { label: "作成者A", confirm: true })).json()).url).hash.slice("#creator=".length);
      box.identity = null;
      const c = (await (await send("/v1/creators/challenge", "POST", {})).json()).challenge as string;
      const r = await send("/v1/creators/register", "POST", { secret, challenge: c, ...device.register(c) });
      expect(r.status).toBe(201);
      return r.headers.get("Set-Cookie")!.split(";")[0]!;
    };
    const assistKey = async (cookie?: string) => (await (await send("/v1/account", "GET", undefined, cookie)).json()).assistKey as boolean;
    return { host, db, box, seen, send, creator, signIn, assistKey };
  }
  test("creator step-up: five minutes after signing in, the key is neither replaced nor deleted until the creator signs in again", async () => {
    const t = keyHost(), cookie = await t.creator(), other = "sk-ant-api03-" + "w".repeat(40);
    expect((await t.send("/v1/account/key", "PUT", { key: apiKey }, cookie)).status).toBe(204);
    const stored = () => t.db.db.query("SELECT subject, sealed FROM creator_keys").all(), before = stored();
    now += 5 * 60000;
    for (const r of [await t.send("/v1/account/key", "PUT", { key: other }, cookie), await t.send("/v1/account/key", "DELETE", undefined, cookie)]) {
      expect(r.status).toBe(428); expect((await r.json()).error).toBe("パスキーで本人確認してください");
    }
    expect(stored()).toEqual(before); expect(t.seen).toEqual([apiKey]);
    // The rest of a creator's day goes on with the same cookie: the account, and a generation with the key.
    expect(await t.assistKey(cookie)).toBe(true);
    expect((await t.send("/v1/assist", "POST", { text: "京都 2泊3日" }, cookie)).status).toBe(202);
    // Signing in again is the check.
    const fresh = await t.signIn();
    expect((await t.send("/v1/account/key", "PUT", { key: other }, fresh)).status).toBe(204); expect(t.seen).toEqual([apiKey, other]);
    expect((await t.send("/v1/account/key", "DELETE", undefined, fresh)).status).toBe(204); expect(stored()).toEqual([]);
  });
  test("creator step-up: the IAM publisher's identity is no cookie and is not asked", async () => {
    const t = keyHost(); t.box.identity = "aws-publisher";
    expect((await t.send("/v1/account/key", "PUT", { key: apiKey })).status).toBe(204);
    now += 60 * 60000;
    expect((await t.send("/v1/account/key", "PUT", { key: apiKey })).status).toBe(204);
    expect((await t.send("/v1/account/key", "DELETE")).status).toBe(204);
  });
  test("registering shows only that a key exists; the value is in no response and not stored in the clear", async () => {
    const t = keyHost(), cookie = await t.creator();
    expect(await t.assistKey(cookie)).toBe(false);
    const put = await t.send("/v1/account/key", "PUT", { key: apiKey }, cookie);
    expect(put.status).toBe(204); expect(await put.text()).toBe("");
    expect(t.seen).toEqual([apiKey]);
    const account = await t.send("/v1/account", "GET", undefined, cookie), text = await account.text();
    expect(JSON.parse(text).assistKey).toBe(true); expect(text).not.toContain("sk-ant");
    const stored = t.db.db.query("SELECT subject, sealed FROM creator_keys").all() as { subject: string; sealed: string }[];
    expect(stored).toHaveLength(1); expect(JSON.stringify(stored)).not.toContain("sk-ant");
    expect(Buffer.from(stored[0]!.sealed, "base64url").toString("latin1")).not.toContain("sk-ant");
    expect(await t.assistKey()).toBe(false);
  });
  test("a key Anthropic refuses is 400 and stores nothing", async () => {
    const t = keyHost(false), cookie = await t.creator();
    const r = await t.send("/v1/account/key", "PUT", { key: apiKey }, cookie);
    expect(r.status).toBe(400); expect((await r.json()).error).toContain("この API キーは使えません");
    expect(await t.assistKey(cookie)).toBe(false);
  });
  test("without a sign-in it is 401; a wrong shape is 400 and is not sent to Anthropic", async () => {
    const t = keyHost(), cookie = await t.creator();
    expect((await t.send("/v1/account/key", "PUT", { key: apiKey })).status).toBe(401);
    expect((await t.send("/v1/account/key", "DELETE")).status).toBe(401);
    for (const body of [{ key: "sk-ant-x" }, { key: "not-an-anthropic-key-at-all" }, { key: apiKey, extra: 1 }, {}])
      expect((await t.send("/v1/account/key", "PUT", body, cookie)).status).toBe(400);
    expect(t.seen).toEqual([]);
  });
  test("deleting removes it", async () => {
    const t = keyHost(), cookie = await t.creator();
    await t.send("/v1/account/key", "PUT", { key: apiKey }, cookie);
    expect((await t.send("/v1/account/key", "DELETE", undefined, cookie)).status).toBe(204);
    expect(await t.assistKey(cookie)).toBe(false);
    expect(t.db.db.query("SELECT * FROM creator_keys").all()).toHaveLength(0);
  });
  test("revoking the creator removes the key", async () => {
    const t = keyHost(), cookie = await t.creator();
    await t.send("/v1/account/key", "PUT", { key: apiKey }, cookie);
    t.box.identity = "aws-publisher";
    const creators = await (await t.send("/v1/creators/list", "POST", {})).json() as { id: string }[];
    expect((await t.send("/v1/creators/revoke", "POST", { creator: creators[0]!.id, confirm: true })).status).toBe(200);
    expect(t.db.db.query("SELECT * FROM creator_keys").all()).toHaveLength(0);
  });
  test("an outage reaching Anthropic is 502, and the attempts are limited", async () => {
    const db = new LocalD1(); dbs.push(db);
    const host = new CloudHost({ DB: db, CAPSULE_HMAC_KEY: key, CAPSULE_ORIGIN: origin, VERIFY_KEY: async () => { throw new Error("offline"); } }, () => now, async () => "aws-publisher");
    const put = () => host.fetch(new Request(origin + "/v1/account/key", { method: "PUT", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ key: apiKey }) }));
    // The publisher's identity holds a key of its own (the local-development case).
    const first = await put(); expect(first.status).toBe(502);
    for (let i = 0; i < 4; i++) await put();
    expect((await put()).status).toBe(429);
  });
});

describe("creator key expires", () => {
  const apiKey = "sk-ant-api03-" + "k".repeat(40), DAY = 86400000;
  function keysHost(KEYS?: import("./key-store").KeyStore) {
    const db = new LocalD1(); dbs.push(db);
    const logs: { reason: string }[] = [];
    const host = new CloudHost({ DB: db, ...(KEYS ? { KEYS } : {}), CAPSULE_HMAC_KEY: key, CAPSULE_ORIGIN: origin, VERIFY_KEY: async () => true, ASSIST: { generate: async () => ({ kind: "text", text: "{}" }), dispatch: async () => {} } }, () => now, async () => "creator-1");
    host.log = line => logs.push(line);
    const send = (path: string, method = "GET", body?: unknown) => host.fetch(new Request(origin + path, { method, headers: { Origin: origin, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
    const assistKey = async () => (await (await send("/v1/account")).json()).assistKey as boolean;
    const keys = () => db.db.query("SELECT subject FROM creator_keys").all();
    return { host, db, logs, send, assistKey, keys };
  }
  test("a key unused for 30 days is gone", async () => {
    const t = keysHost();
    expect((await t.send("/v1/account/key", "PUT", { key: apiKey })).status).toBe(204);
    now += 30 * DAY; await t.host.sweep(now);
    expect(t.keys()).toHaveLength(0);
    expect(await t.assistKey()).toBe(false);
    const r = await t.send("/v1/assist", "POST", { text: "京都 2泊3日" });
    expect(r.status).toBe(412); expect((await r.json()).error).toBe("Anthropic の API キーを登録してください");
  });
  test("a generation keeps the key", async () => {
    const t = keysHost();
    await t.send("/v1/account/key", "PUT", { key: apiKey });
    now += 29 * DAY; expect((await t.send("/v1/assist", "POST", { text: "京都 2泊3日" })).status).toBe(202);
    now += 29 * DAY; await t.host.sweep(now);
    expect(t.keys()).toHaveLength(1); expect(await t.assistKey()).toBe(true);
    now += DAY; await t.host.sweep(now);
    expect(t.keys()).toHaveLength(0); expect(await t.assistKey()).toBe(false);
  });
  test("under 30 days stays", async () => {
    const t = keysHost();
    await t.send("/v1/account/key", "PUT", { key: apiKey });
    now += 30 * DAY - 1; await t.host.sweep(now);
    expect(t.keys()).toHaveLength(1); expect(await t.assistKey()).toBe(true);
  });
  test("a failing touch still answers the started generation", async () => {
    const keysDb = new LocalD1(); dbs.push(keysDb);
    const failing = new (class extends (await import("./key-store")).LocalKeyStore { async touch(): Promise<void> { throw new Error("AccessDeniedException"); } })(keysDb, () => now);
    const t = keysHost(failing);
    expect((await t.send("/v1/account/key", "PUT", { key: apiKey })).status).toBe(204);
    const r = await t.send("/v1/assist", "POST", { text: "京都 2泊3日" });
    expect(r.status).toBe(202); expect((await r.json()).id).toMatch(/^[a-f0-9]{32}$/);
    expect(t.logs.map(l => l.reason)).toEqual(["touch:keys"]);
    expect(JSON.stringify(t.logs)).not.toContain("creator-1");
  });
  test("a failing key sweep leaves the trip sweep done", async () => {
    const keysDb = new LocalD1(); dbs.push(keysDb);
    const failing = new (class extends (await import("./key-store")).LocalKeyStore { async sweep(): Promise<void> { throw new Error("AccessDeniedException"); } })(keysDb);
    const t = keysHost(failing);
    expect((await t.send("/v1/publish", "POST", { ...testTrip(), confirm: true })).status).toBe(201);
    now = +new Date(testTrip().spec.lifecycle.purgeAt);
    await t.host.sweep(now);
    expect(t.db.db.query("SELECT payload FROM trip_capsules").all()).toEqual([{ payload: null }]);
    expect(t.logs.map(l => l.reason)).toEqual(["sweep:keys"]);
    expect(JSON.stringify(t.logs)).not.toContain("creator-1");
  });
});

test("a key registration that was verifying while its creator was revoked stores nothing", async () => {
  const db = new LocalD1(); dbs.push(db);
  const box = { identity: null as string | null }; let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const host = new CloudHost({ DB: db, CAPSULE_HMAC_KEY: key, CAPSULE_ORIGIN: origin, VERIFY_KEY: async () => { await gate; return true; } }, () => now, async () => box.identity);
  const send = (path: string, body: unknown, cookie?: string, method = "POST") => host.fetch(new Request(origin + path, { method, headers: { Origin: origin, "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) }));
  box.identity = "aws-publisher";
  const secret = new URL((await (await send("/v1/creators/enroll", { label: "作成者A", confirm: true })).json()).url).hash.slice("#creator=".length);
  box.identity = null;
  const device = fakeAuthenticator(), c = (await (await send("/v1/creators/challenge", {})).json()).challenge as string;
  const reg = await send("/v1/creators/register", { secret, challenge: c, ...device.register(c) });
  const cookie = reg.headers.get("Set-Cookie")!.split(";")[0]!;
  const pending = send("/v1/account/key", { key: "sk-ant-api03-" + "z".repeat(40) }, cookie, "PUT");
  box.identity = "aws-publisher";
  const creators = await (await send("/v1/creators/list", {})).json() as { id: string }[];
  expect((await send("/v1/creators/revoke", { creator: creators[0]!.id, confirm: true })).status).toBe(200);
  release();
  expect((await pending).status).toBe(401);
  expect(db.db.query("SELECT * FROM creator_keys").all()).toHaveLength(0);
});

describe("assist", () => {
  const apiKey = "sk-ant-api03-" + "y".repeat(40);
  type Gen = (apiKey: string, model: string, text: string, follow?: { answer: string; problems: string[] }) => Promise<import("./assist").Generated>;
  function assistHost(generate: Gen = async () => ({ kind: "text", text: JSON.stringify(testTrip()) }), identityOf = (_: Request) => "creator-1" as string | null) {
    const db = new LocalD1(); dbs.push(db);
    const dispatched: string[] = [], logs: unknown[] = [], calls: { apiKey: string; model: string; text: string }[] = [];
    const host = new CloudHost({
      DB: db, CAPSULE_HMAC_KEY: key, CAPSULE_ORIGIN: origin, CAPSULE_ASSIST_MODEL: "claude-test",
      VERIFY_KEY: async () => true,
      ASSIST: { generate: (k, m, t, _s, f) => { calls.push({ apiKey: k, model: m, text: t }); return generate(k, m, t, f); }, dispatch: async id => { dispatched.push(id); } },
    }, () => now, async req => identityOf(req));
    host.log = line => logs.push(line);
    const as = (identity: string | null) => async (path: string, method = "GET", body?: unknown) => {
      const h = new CloudHost(host.env, () => now, async () => identity); h.log = host.log;
      return h.fetch(new Request(origin + path, { method, headers: { Origin: origin, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
    };
    const send = as("creator-1");
    return { host, db, send, as, dispatched, logs, calls };
  }
  const register = async (t: ReturnType<typeof assistHost>, who = "creator-1") => expect((await t.as(who)("/v1/account/key", "PUT", { key: apiKey })).status).toBe(204);
  const start = async (t: ReturnType<typeof assistHost>, text = "京都 2泊3日", who = "creator-1") => t.as(who)("/v1/assist", "POST", { text });

  test("without a registered key it is 412, and without a sign-in 401", async () => {
    const t = assistHost();
    expect((await start(t)).status).toBe(412);
    expect((await t.as(null)("/v1/assist", "POST", { text: "x" })).status).toBe(401);
    expect((await t.as(null)("/v1/assist/" + "a".repeat(32))).status).toBe(401);
  });
  test("a wish over 6,000 bytes is 413 and starts nothing", async () => {
    const t = assistHost(); await register(t);
    expect((await start(t, "あ".repeat(2001))).status).toBe(413);
    expect((await start(t, "あ".repeat(2000))).status).toBe(202);
    expect(t.dispatched).toHaveLength(1);
  });
  test("a generated trip is checked like a paste and handed back with the same shape", async () => {
    const t = assistHost(); await register(t);
    const accepted = await start(t); expect(accepted.status).toBe(202);
    const { id } = await accepted.json() as { id: string };
    expect(t.dispatched).toEqual([id]);
    expect(await (await t.send("/v1/assist/" + id)).json()).toEqual({ state: "running" });
    await t.host.runAssist(id);
    expect(t.calls).toEqual([{ apiKey, model: "claude-test", text: "今日は 2026-09-16 です。\n\n京都 2泊3日" }]);
    const done = await (await t.send("/v1/assist/" + id)).json() as any;
    const pasted = await (await t.send("/v1/check", "POST", { text: JSON.stringify(testTrip()) })).json() as any;
    expect(done.state).toBe("done"); expect(done.result.ok).toBe(true); expect(done.result).toEqual(pasted);
    // The wish does not stay in the row once the answer is in.
    expect(JSON.stringify(t.db.db.query("SELECT payload FROM trip_capsules").all())).not.toContain("京都 2泊3日");
  });
  test("a broken answer comes back with the same Japanese messages as /v1/check", async () => {
    const broken = { ...testTrip(), spec: { ...testTrip().spec, schemaVersion: 99 } };
    const t = assistHost(async () => ({ kind: "text", text: JSON.stringify(broken) })); await register(t);
    const { id } = await (await start(t)).json() as { id: string };
    await t.host.runAssist(id);
    const done = await (await t.send("/v1/assist/" + id)).json() as any, pasted = await (await t.send("/v1/check", "POST", { text: JSON.stringify(broken) })).json() as any;
    expect(done.result.ok).toBe(false); expect(done.result.messages.length).toBeGreaterThan(0); expect(done.result).toEqual(pasted);
  });
  test("a cut-off answer, a refusal and an API error each end the job", async () => {
    for (const [gen, check] of [
      [async () => ({ kind: "cut-off" as const }), (r: any) => { expect(r.state).toBe("done"); expect(r.result).toEqual({ ok: false, reason: "cut-off" }); }],
      [async () => ({ kind: "refused" as const }), (r: any) => { expect(r.state).toBe("failed"); expect(r.message).toContain("旅程を作れませんでした"); }],
      [async () => { throw Object.assign(new Error("secret detail sk-ant-leak"), { status: 401 }); }, (r: any) => { expect(r.state).toBe("failed"); expect(JSON.stringify(r)).not.toContain("secret detail"); expect(r.message).toContain("鍵を登録し直してください"); }],
    ] as [Gen, (r: any) => void][]) {
      const t = assistHost(gen); await register(t);
      const { id } = await (await start(t)).json() as { id: string };
      await t.host.runAssist(id);
      check(await (await t.send("/v1/assist/" + id)).json());
    }
  });
  test("a refusal by the API says its status and type to the key's owner and to the log, not the wish", async () => {
    const t = assistHost(async () => { throw new Anthropic.BadRequestError(400, { type: "error", error: { type: "invalid_request_error", message: "output_config: Schema is too complex for compilation." } } as never, "400 Schema is too complex for compilation.", new Headers()); }); await register(t);
    const { id } = await (await start(t, "秘密の希望")).json() as { id: string };
    await t.host.runAssist(id);
    const failed = await (await t.send("/v1/assist/" + id)).json() as { state: string; message: string };
    expect(failed.state).toBe("failed"); expect(failed.message).toContain("400 invalid_request_error"); expect(failed.message).toContain("too complex");
    expect(JSON.stringify(t.logs)).toContain("anthropic:invalid_request_error"); expect(JSON.stringify(t.logs)).not.toContain("秘密の希望");
  });
  test("an answer the host's check refuses is told back once, and the repaired one is used", async () => {
    const seen: Array<{ follow?: { answer: string; problems: string[] } }> = [];
    const broken = { ...testTrip(), spec: { ...testTrip().spec, schemaVersion: 99 } };
    const t = assistHost(async (_k, _m, _t, follow) => { seen.push({ follow }); return { kind: "text", text: JSON.stringify(follow ? testTrip() : broken) }; });
    t.host.env.ASSIST!.generate = async (k, m, text, _s, follow) => { seen.push({ follow }); t.calls.push({ apiKey: k, model: m, text }); return { kind: "text", text: JSON.stringify(follow ? testTrip() : broken) }; };
    await register(t);
    const { id } = await (await start(t)).json() as { id: string };
    await t.host.runAssist(id);
    expect(seen).toHaveLength(2); expect(seen[0]!.follow).toBeUndefined(); expect(seen[1]!.follow!.problems.length).toBeGreaterThan(0);
    const done = await (await t.send("/v1/assist/" + id)).json() as { state: string; result: { ok: boolean } };
    expect(done.state).toBe("done"); expect(done.result.ok).toBe(true);
  });
  test("a repair that fails leaves the first answer, shown with what was wrong with it", async () => {
    const broken = { ...testTrip(), spec: { ...testTrip().spec, schemaVersion: 99 } };
    const t = assistHost(); await register(t);
    let n = 0;
    t.host.env.ASSIST!.generate = async () => { if (n++ === 0) return { kind: "text", text: JSON.stringify(broken) }; throw Object.assign(new Error("overloaded"), { status: 529 }); };
    const { id } = await (await start(t)).json() as { id: string };
    await t.host.runAssist(id);
    const done = await (await t.send("/v1/assist/" + id)).json() as { state: string; result: { ok: boolean; messages: string[] } };
    expect(n).toBe(2);  // the repair was tried
    expect(done.state).toBe("done"); expect(done.result.ok).toBe(false); expect(done.result.messages.length).toBeGreaterThan(0);
  });
  test("an empty first answer is not echoed back as an assistant turn", async () => {
    const t = assistHost(); await register(t);
    let n = 0;
    t.host.env.ASSIST!.generate = async () => { n++; return { kind: "text", text: "  " }; };
    const { id } = await (await start(t)).json() as { id: string };
    await t.host.runAssist(id);
    expect(n).toBe(1);
    expect(((await (await t.send("/v1/assist/" + id)).json()) as { result: { ok: boolean } }).result.ok).toBe(false);
  });
  test("an answer that is fine the first time is asked for once", async () => {
    const t = assistHost(); await register(t);
    const { id } = await (await start(t)).json() as { id: string };
    await t.host.runAssist(id);
    expect(t.calls).toHaveLength(1);
  });
  // The real generation: anthropicGenerate (the SDK with its retries off), the same one a deployed host runs. Only Anthropic's fetch is faked.
  function liveAssistHost() { const t = assistHost(); t.host.env.ASSIST = { generate: anthropicGenerate, dispatch: t.host.env.ASSIST!.dispatch }; return t; }
  // Anthropic's side only: the SDK reads the global fetch when a client is made, so this swaps it for the test's and puts the real one back.
  // Every call to api.anthropic.com is counted in `asked`; the Host's own requests never go through it.
  async function withAnthropic<T>(answer: () => Response, run: () => Promise<T>) {
    const real = globalThis.fetch, asked: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith("https://api.anthropic.com/")) return real(input, init);
      asked.push(url);
      return answer();
    }) as typeof fetch;
    try { return { result: await run(), asked }; } finally { globalThis.fetch = real; }
  }
  // Part of an answer, then the body drops: the TypeError fetch raises when the connection goes part-way through.
  const cutAnswer = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"type":"message","content":[{"type":"text","text":"旅程の')); }, pull(c) { c.error(new TypeError("terminated")); } }), { status: 200, headers: { "content-type": "application/json" } });
  const apiError = (status: number, type: string, message: string) => () => new Response(JSON.stringify({ type: "error", error: { type, message }, request_id: "req_test" }), { status, headers: { "content-type": "application/json" } });
  test("a generation whose connection drops mid-answer fails with the connection's reason, and is asked once", async () => {
    const t = liveAssistHost(); await register(t);
    const { id } = await (await start(t)).json() as { id: string };
    const { asked } = await withAnthropic(cutAnswer, () => t.host.runAssist(id));
    expect(await (await t.send("/v1/assist/" + id)).json()).toEqual({ state: "failed", message: "生成に失敗しました。もう一度試すか、作り方をコピーしてチャットで作ってください（原因: Anthropic に接続できないか、時間内に答えが返りませんでした）" });
    expect(asked).toHaveLength(1);  // the SDK does not send the cut request again: a second send is a second answer on the key's bill
  });
  test("what Anthropic said in a 400 reaches the key's owner whole, up to 150 characters", async () => {
    const said = "リクエストの形式が正しくありません。" + "0123456789".repeat(13) + "ab";  // 150 characters
    expect([...said].length).toBe(150);
    const t = liveAssistHost(); await register(t);
    const { id } = await (await start(t)).json() as { id: string };
    const { asked } = await withAnthropic(apiError(400, "invalid_request_error", said), () => t.host.runAssist(id));
    const failed = await (await t.send("/v1/assist/" + id)).json() as { state: string; message: string };
    expect(failed.state).toBe("failed"); expect(failed.message).toContain("（原因: 400 invalid_request_error。" + said + "）");
    expect(asked).toHaveLength(1);
  });
  test("a new trip is asked for with one answer and nobody to ask, and today's date first", async () => {
    const t = assistHost(); await register(t);
    let seen: { text: string; system?: string } = { text: "" };
    t.host.env.ASSIST!.generate = async (_k, _m, text, system) => { seen = { text, system }; return { kind: "text", text: JSON.stringify(testTrip()) }; };
    const { id } = await (await start(t, "福岡 1泊2日")).json() as { id: string };
    await t.host.runAssist(id);
    expect(seen.text.startsWith("今日は 2026-09-16 です。")).toBe(true); expect(seen.text).toContain("福岡 1泊2日");
    expect(seen.system).toContain(recipe.text); expect(seen.system).toContain("質問や確認はせず"); expect(seen.system).toContain("予定（document.items）を具体的に"); expect(seen.system).toContain("今日以降のもの（その月が過ぎていれば来年のその月）");
  });
  test("two a minute and one at a time per creator", async () => {
    const t = assistHost(); await register(t);
    const first = await (await start(t)).json() as { id: string };
    const second = await start(t); expect(second.status).toBe(429); expect((await second.json() as any).error).toContain("前の生成が終わるまで");
    await t.host.runAssist(first.id);
    const third = await (await start(t)).json() as { id: string };
    await t.host.runAssist(third.id);
    expect((await start(t)).status).toBe(429);  // the third in a minute
    now += 61000;
    expect((await start(t)).status).toBe(202);
  });
  test("only two run on the host at once; a slot frees when a job ends", async () => {
    const t = assistHost(); for (const who of ["a", "b", "c"]) await register(t, who);
    const a = await (await start(t, "x", "a")).json() as { id: string };
    const b = await (await start(t, "x", "b")).json() as { id: string };
    const third = await start(t, "x", "c"); expect(third.status).toBe(429); expect((await third.json() as any).error).toContain("混み合っています");
    await t.host.runAssist(a.id);
    expect((await start(t, "x", "c")).status).toBe(202);
    await t.host.runAssist(b.id);
  });
  test("another creator cannot read a job; a job past its deadline reads as failed and frees its place", async () => {
    const t = assistHost(); await register(t); await register(t, "creator-2");
    const { id } = await (await start(t)).json() as { id: string };
    expect((await t.as("creator-2")("/v1/assist/" + id)).status).toBe(404);
    expect((await t.send("/v1/assist/" + "0".repeat(32))).status).toBe(404);
    now += 361000;
    const late = await (await t.send("/v1/assist/" + id)).json() as any;
    expect(late.state).toBe("failed"); expect(late.message).toContain("生成に失敗しました");
    expect((await start(t)).status).toBe(202);
  });
  test("the wish, the key and the answer never reach the host log", async () => {
    const t = assistHost(async (k) => { throw Object.assign(new Error(`rejected ${k} 秘密の希望`), { status: 401 }); }); await register(t);
    const { id } = await (await start(t, "秘密の希望")).json() as { id: string };
    await t.host.runAssist(id);
    expect((await t.as(null)("/v1/assist", "POST", { text: "x" })).status).toBe(401);
    const failed = await t.send("/v1/assist/" + id), text = await failed.text();
    expect(JSON.parse(text).state).toBe("failed");
    for (const seen of [JSON.stringify(t.logs), text, JSON.stringify(t.db.db.query("SELECT payload FROM trip_capsules").all())]) {
      expect(seen).not.toContain("秘密の希望"); expect(seen).not.toContain("sk-ant"); expect(seen).not.toContain(apiKey);
    }
  });
  test("a generation does not appear in the operator's capsule list", async () => {
    const t = assistHost(); await register(t);
    await start(t);
    const list = await t.as("operator")("/v1/capsules/list", "POST", {});
    expect(list.status).toBe(200); expect(await list.json()).toEqual([]);
  });
});


// The names a seal brings with the trip (src/trip-keys.ts sealMove): every footprint, member and invite, read as the owner's
// browser reads them just before (docs/ephemeral-trip-capsule.md「5.4 平文の旅行を移す」).
async function moveNames(t: Awaited<ReturnType<typeof setup>>, trip: CryptoKey, owner: string) {
  const view = await (await t.request("", "GET", undefined, owner)).json(), grants = await (await t.request("/grants", "GET", undefined, owner)).json();
  const { footprints, members, grants: named } = await sealMove(trip, t.created.id, 1, { spec: view.spec, document: view.document, previous: null, footprints: view.footprints, grants });
  return { footprints, members, grants: named };
}
describe("sealed trip", () => {
  // As the owner's browser does it (src/trip-keys.ts): a trip key put on its seat (PATCH keys), the trip it reads sealed under
  // that key, then POST seal. Before sealing, the plan gets words of every kind, so a leak shows in the stored payload.
  const words = ["テスト旅行", "行き先未定", "集合", "夕食", "公園の散歩", "駅前の広場", "朝市に行きたい", "宿代", "98765", "集合場所を決める", "旅のしおり"];
  const fake = () => `v1.1.${b64(crypto.getRandomValues(new Uint8Array(40)))}`;
  // The words go in as the trip is published (a suggestion as one kept by a revise), since nothing is written to a trip before its seal.
  async function sealable() {
    const seed = testTrip();
    seed.document.items[0] = { ...seed.document.items[0]!, place: { label: "駅前の広場", publicUrl: "https://example.com/plaza" }, description: "旅のしおり" };
    seed.document.suggestions = [{ id: "s1", author: "A", body: "朝市に行きたい", createdAt: new Date(now).toISOString(), promoted: false }];
    seed.document.budget = [{ id: "b1", title: "宿代", amount: 98765, description: "" }];
    const t = await setup(undefined, {}, seed), owner = await stepUp(t.request, await t.login(t.created.url));
    const seat = await newSeatKeys(), pub = await seatPublic(seat), trip = await newTripKey(), wrap = await wrapTripKey(trip, pub.x25519, t.created.id, 1);
    expect((await t.request("/keys", "PATCH", { type: "seat", ...pub, ephemeral: wrap.ephemeral, generation: 1, wrapped: wrap.wrapped }, owner)).status).toBe(200);
    const view = await (await t.request("", "GET", undefined, owner)).json();
    const sealed = await sealTrip(trip, t.created.id, 1, { spec: view.spec, document: view.document });
    const seal = async (body: object = {}, cookie = owner, revision: number = view.document.revision) => t.request("/seal", "POST", { generation: 1, ...sealed, ...await moveNames(t, trip, owner), confirm: true, ...body }, cookie, revision);
    const stored = () => JSON.parse((t.db.db.query("SELECT payload FROM trip_capsules WHERE payload IS NOT NULL").get() as { payload: string }).payload);
    return { ...t, owner, trip, view, sealed, seal, stored };
  }
  // A sealed trip's invite is named by the host (招待リンク) and carries the id the browser chose (#693).
  const invite = async (t: Awaited<ReturnType<typeof setup>>, owner: string, role = "participant") => t.login((await (await t.request("/grants", "POST", { role, ...(await (await t.request("", "GET", undefined, owner)).json()).sealed ? { id: crypto.randomUUID().replaceAll("-", "") } : {}, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json()).url);

  test("the owner's seal leaves only ciphertext of the words in the stored payload, and no plain previous", async () => {
    const t = await sealable();
    // A step to go back to, as a revise leaves it: plain, so it must not stay beside the sealed words.
    const row = (await t.host.store.get(t.host.digest(t.created.id)))!, c = JSON.parse(row.payload!);
    c.previous = { spec: c.spec, document: { items: c.document.items, checklist: c.document.checklist, notes: c.document.notes, budget: c.document.budget } };
    expect(await t.host.store.save(row, JSON.stringify(c), row.purge_at, now)).toBe(true);
    const r = await t.seal(); expect(r.status).toBe(200); expect(await r.json()).toEqual({ revision: t.view.document.revision + 1 });
    const kept = t.stored(), text = JSON.stringify(kept);
    for (const w of words) expect(text).not.toContain(w);
    expect(kept.sealed).toEqual({ generation: 1 }); expect(kept.previous).toBeUndefined();
    for (const v of [kept.spec.title, kept.spec.trip.destinations, kept.spec.modules[0].label, kept.document.items[0].sealed, kept.document.notes, kept.document.budget[0].amount, kept.document.suggestions[0].body, kept.document.checklist[0].title]) expect(v).toMatch(/^v1\.1\.[A-Za-z0-9_-]+$/);
    // What the host works with stays plain, and opens back to what the owner read.
    expect(kept.document.items.map((i: { id: string; startsAt: string }) => [i.id, i.startsAt])).toEqual(t.view.document.items.map((i: { id: string; startsAt: string }) => [i.id, i.startsAt]));
    expect(await openField(t.trip, t.created.id, "spec", "spec", "title", kept.spec.title)).toBe("テスト旅行");
    const view = await (await t.request("", "GET", undefined, t.owner)).json();
    expect(view.sealed).toEqual({ generation: 1 }); expect(view.spec).toEqual(kept.spec); expect(view.document).toEqual(kept.document);
    // A sealed previous is kept as given.
    const again = await sealable(), previous = { spec: again.sealed.spec, document: { items: again.sealed.document.items, checklist: again.sealed.document.checklist, notes: again.sealed.document.notes, budget: again.sealed.document.budget } };
    expect((await again.seal({ previous })).status).toBe(200);
    expect(again.stored().previous).toEqual(previous);
    // A plain one is not.
    const plain = await sealable();
    expect((await plain.seal({ previous: { spec: plain.view.spec, document: { items: plain.view.document.items, checklist: plain.view.document.checklist, notes: plain.view.document.notes, budget: plain.view.document.budget } } })).status).toBe(400);
    expect(plain.stored().sealed).toBeUndefined();
  });
  test("only the owner holding the trip key seals, once; a malformed ciphertext is 400, a well-formed one passes unread", async () => {
    // Nobody else has a seat before the seal: nothing is shared before it.
    const t = await sealable();
    expect((await t.seal({ generation: 2 })).status).toBe(409);
    // A trip whose days of sharing are over is not sealed either.
    const frozen = await sealable(), at = now;
    while (stateOf(frozen.view.spec, null, now) !== "frozen") now += 86400000;
    await stepUp(frozen.request, frozen.owner);
    expect((await frozen.seal({}, frozen.owner, frozen.view.document.revision)).status).toBe(403);
    now = at;
    for (const title of ["テスト旅行", t.sealed.spec.title.replace(/^v1\.1\./, "v1.")]) expect((await t.seal({ spec: { ...t.sealed.spec, title } })).status).toBe(400);
    expect((await t.seal({ document: { ...t.sealed.document, notes: "メモ" } })).status).toBe(400);
    expect(t.stored().sealed).toBeUndefined();
    // The host cannot tell random bytes from words, and needs not: the plain parts and the form are what it checks.
    const r = await t.seal({ spec: { ...t.sealed.spec, title: fake() } }); expect(r.status).toBe(200);
    const twice = await t.seal({}, t.owner, t.view.document.revision + 1); expect(twice.status).toBe(409); expect((await twice.json()).error).toBe("旅程はもう暗号化してあります");
  });
  test("the hash is the SHA-256 of the sealed Spec as kept, and a new title changes it; past 1,900,000 bytes the seal is 413", async () => {
    const t = await sealable(); expect((await t.seal()).status).toBe(200);
    const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
    let view = await (await t.request("", "GET", undefined, t.owner)).json();
    expect(view.hash).toBe(sha(view.spec)); expect(t.stored().hash).toBe(sha(t.stored().spec));
    const retitled = { ...view.spec, title: await sealSpec(t.trip, t.created.id, 1, { ...t.view.spec, title: "新しい題" }).then(s => s.title) };
    expect((await t.request("/spec", "PATCH", { spec: retitled, confirm: true }, t.owner, view.document.revision)).status).toBe(200);
    const before = view.hash; view = await (await t.request("", "GET", undefined, t.owner)).json();
    expect(view.hash).not.toBe(before); expect(view.hash).toBe(sha(retitled));
    expect(await openField(t.trip, t.created.id, "spec", "spec", "title", view.spec.title)).toBe("新しい題");
    // A sealed Spec with a plain title, or one that drops a page, is refused as a plain one would be.
    expect((await t.request("/spec", "PATCH", { spec: { ...view.spec, title: "平文" }, confirm: true }, t.owner, view.document.revision)).status).toBe(400);
    expect((await t.request("/spec", "PATCH", { spec: { ...view.spec, modules: view.spec.modules.slice(1), navigation: view.spec.navigation.slice(1) }, confirm: true }, t.owner, view.document.revision)).status).toBe(400);
    // Within the 2 MiB of the trip's own rule, past what a capsule row holds.
    const big = await sealable(), items = Array.from({ length: 32 }, (_, n) => ({ id: `big${n}`, day: big.view.spec.trip.startsOn, revision: 1, sealed: `v1.1.${"A".repeat(60_000)}` }));
    const r = await big.seal({ document: { ...big.sealed.document, items } }); expect(r.status).toBe(413); expect((await r.json()).error).toBe("カプセルの容量上限です");
  });
  test("theme.css and the operator's list read the plain parts as before", async () => {
    const t = await sealable(), list = async () => (await (await t.host.fetch(new Request(origin + "/v1/capsules/list", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}" }))).json()) as Array<Record<string, unknown>>;
    const css = await (await t.request("/theme.css", "GET", undefined, t.owner)).text(), listed = await list();
    expect((await t.seal()).status).toBe(200);
    expect(await (await t.request("/theme.css", "GET", undefined, t.owner)).text()).toBe(css);
    // Only whether it is sealed changes (#694).
    // Whether it is sealed, and so whether it must still be, is what changes (mustSeal).
    const strip = (l: Array<Record<string, unknown>>) => l.map(({ updated: _updated, sealed: _sealed, mustSeal: _must, ...rest }) => rest);
    expect(strip(await list())).toEqual(strip(listed));
    expect([listed[0]!.sealed, (await list())[0]!.sealed]).toEqual([false, true]);
  });
  test("the host has no export, revise text, check or assist (404), nor takes plain words, with no plain word in what it says; purge does not compare the title", async () => {
    const t = await sealable(); expect((await t.seal()).status).toBe(200);
    const revision = t.view.document.revision + 1;
    for (const [path, method, body] of [["/export", "GET"], ["/export.md", "GET"], ["/export.html", "GET"], ["/revise", "GET"], ["/revise/check", "POST", { text: "{}" }], ["/revise/assist", "POST", { instruction: "" }], ["/revise", "POST", { text: "{}", confirm: true }], ["/undo", "POST", { confirm: true }], ["/document", "PATCH", { type: "suggest", author: "A", body: "朝市" }]] as Array<[string, string, object?]>) {
      const r = await t.request(path, method, body, t.owner, revision), text = await r.text();
      for (const w of words) expect(text).not.toContain(w);
      // A plain operation or a pasted text is not the sealed form these take (400), and there is no step to go back to (404); the
      // host's own exports and revising are gone, the browser's to make (404).
      if (path === "/undo") { expect([r.status, JSON.parse(text).error]).toEqual([404, "戻せる旅程がありません"]); continue; }
      if (["/document", "/revise"].includes(path) && method !== "GET") { expect(r.status).toBe(400); continue; }
      expect([r.status, JSON.parse(text).error]).toEqual([404, "操作が見つかりません"]);
    }
    expect((await t.request("/purge", "POST", { title: "どんな題でも" }, t.owner, revision)).status).toBe(200);
    expect((await t.request("", "GET", undefined, t.owner)).status).toBe(410);
  });
  // A sealed trip and a way to send what a member's screen sends: the operation made on the plain trip it opened, sealed.
  async function sealedTrip() {
    const t = await sealable(); expect((await t.seal()).status).toBe(200);
    const read = async (cookie = t.owner) => { const v = await (await t.request("", "GET", undefined, cookie)).json(); return { v, plain: (await openTrip(t.trip, t.created.id, v))! }; };
    const send = async (op: object, cookie = t.owner) => { const { v, plain } = await read(); return t.request("/document", "PATCH", await sealOperation(t.trip, t.created.id, 1, op, plain.document), cookie, v.document.revision); };
    const raw = async (body: object, cookie = t.owner) => t.request("/document", "PATCH", body, cookie, (await read()).v.document.revision);
    return { ...t, read, send, raw };
  }
  // What the screen sends to revise or go back (docs/ephemeral-trip-capsule.md「5.3 暗号化した旅行で Host にできないこと」): the next trip reviseTrip / undoTrip made from the
  // opened one, sealed, with the memories and the kept posts' seats as the host keeps them. `spec`: ciphertext kept as it is.
  type Sealed = Awaited<ReturnType<typeof sealedTrip>>;
  const sealedNext = async (t: Sealed, v: { spec: object; document: Record<string, Array<{ id: string; seat?: string }>> }, next: { spec: Parameters<typeof sealTrip>[3]["spec"]; document: Parameters<typeof sealTrip>[3]["document"] }, spec?: object, step?: Record<string, Array<{ id: string; seat?: string }>>) => {
    const s = await sealTrip(t.trip, t.created.id, 1, next);
    const seat = (list: string) => (p: { id: string }) => { const old = [...v.document[list]!, ...step?.[list] ?? []].find(o => o.id === p.id); return old?.seat !== undefined ? { ...p, seat: old.seat } : p; };
    return { spec: spec ?? s.spec, document: { ...s.document, reflections: v.document.reflections, suggestions: s.document.suggestions.map(seat("suggestions")), comments: s.document.comments.map(seat("comments")) }, confirm: true };
  };
  const revised = async (t: Sealed, edit: (trip: ReturnType<typeof revisable>) => void, keepSpec = false) => {
    const { v, plain } = await t.read(), trip = structuredClone(revisable(plain.spec, plain.document)); edit(trip);
    const r = reviseTrip(plain, JSON.stringify(trip), { author: "オーナー", at: new Date(now).toISOString(), created: t.stored().created, now, keepSpec });
    if (!r.ok) throw new Error(JSON.stringify(r));
    return { v, plain, next: r.next, body: await sealedNext(t, v, r.next, keepSpec ? v.spec : undefined) };
  };
  test("revise and undo: the browser's sealed next trip is kept; the host checks roles, plain parts and the ciphertext that must stay", async () => {
    const t = await sealedTrip(), editor = await invite(t, t.owner, "editor"), member = await invite(t, t.owner), viewer = await invite(t, t.owner, "viewer");
    expect((await t.send({ type: "reflect", author: "参加者", body: "楽しかった" }, member)).status).toBe(200);
    expect((await t.send({ type: "suggest", author: "参加者", body: "温泉" }, member)).status).toBe(200);
    expect((await t.request("/undo", "GET", undefined, t.owner)).status).toBe(404);
    // (a) The owner's revise: an item's title, a 準備 line and a 候補 change; nothing plain is kept, and the step back is the trip as it was.
    const a = await revised(t, trip => { trip.document.items[0]!.title = "新しい集合"; trip.document.checklist.push({ id: "c-new", title: "傘を持つ", done: false }); trip.document.suggestions.push({ id: "s-new", body: "夜市に寄る", promoted: false }); });
    for (const cookie of [member, viewer]) expect((await t.request("/revise", "POST", a.body, cookie, a.v.document.revision)).status).toBe(403);
    expect((await t.request("/revise", "POST", a.body, t.owner, a.v.document.revision - 1)).status).toBe(409);
    // A new post's time is the host's, whatever the browser wrote.
    a.body.document.suggestions = a.body.document.suggestions.map(p => p.id === "s-new" ? { ...p, createdAt: "2020-01-01T00:00:00Z" } : p);
    const r = await t.request("/revise", "POST", a.body, t.owner, a.v.document.revision); expect(r.status).toBe(200); expect(await r.json()).toEqual({ revision: a.v.document.revision + 1 });
    const kept = t.stored(), text = JSON.stringify(kept);
    for (const w of [...words, "新しい集合", "傘を持つ", "夜市に寄る", "温泉", "楽しかった"]) expect(text).not.toContain(w);
    const { items, checklist, notes, budget, suggestions, comments } = a.v.document;
    expect(kept.previous).toEqual({ spec: a.v.spec, document: { items, checklist, notes, budget, suggestions, comments }, revisedIds: { suggestions: a.next.document.suggestions.map(p => p.id), comments: a.next.document.comments.map(p => p.id) } });
    const after = (await t.read()).plain;
    expect(after.document.items[0]!.title).toBe("新しい集合"); expect(after.document.checklist.map(c => c.title)).toContain("傘を持つ");
    const self = kept.sessions.find((s: { grantId: string }) => kept.grants.find((g: { id: string; role: string }) => g.id === s.grantId)?.role === "owner").id;
    expect(kept.document.suggestions.find((p: { id: string }) => p.id === "s-new").seat).toBe(self);
    expect(kept.document.suggestions.find((p: { seat?: string }) => p.seat && p.seat !== self)).toBeDefined();
    // (b) An editor's revise keeps the Spec as it is kept, ciphertext and plain parts both.
    const b = await revised(t, trip => { trip.document.items[1]!.title = "編集者の夕食"; }, true);
    const retitled = { ...b.body.spec as object, title: (await sealSpec(t.trip, t.created.id, 1, { ...b.plain.spec, title: "別の題" })).title };
    const later = { ...b.v.spec, trip: { ...(b.v.spec as { trip: object }).trip, endsOn: "2026-09-27" } };
    for (const spec of [retitled, later]) { const refused = await t.request("/revise", "POST", { ...b.body, spec }, editor, b.v.document.revision); expect(refused.status).toBe(403); expect((await refused.json()).error).toBe("設定はオーナーだけが変えられます"); }
    expect((await t.request("/revise", "POST", b.body, editor, b.v.document.revision)).status).toBe(200);
    // A revise that moves the deadline is an important action: past the passkey check's five minutes it is 428.
    now += 6 * 60_000;
    const moves = await revised(t, trip => { trip.spec.lifecycle.purgeAt = "2026-10-20T00:00:00+09:00"; });
    expect((await t.request("/revise", "POST", moves.body, t.owner, moves.v.document.revision)).status).toBe(428);
    // (d) Memories are not revised; a post kept keeps its seat and time.
    const d = await revised(t, () => {});
    expect((await t.request("/revise", "POST", { ...d.body, document: { ...d.body.document, reflections: [] } }, t.owner, d.v.document.revision)).status).toBe(400);
    const moved = (d.body.document.suggestions as Array<{ id: string; seat?: string }>).map(p => p.seat ? { ...p, seat: "someone-else" } : p);
    expect((await t.request("/revise", "POST", { ...d.body, document: { ...d.body.document, suggestions: moved } }, t.owner, d.v.document.revision)).status).toBe(400);
    const plainTitle = { ...d.body.document, notes: "平文のメモ" };
    expect((await t.request("/revise", "POST", { ...d.body, document: plainTitle }, t.owner, d.v.document.revision)).status).toBe(400);
    // (e) The step back is handed out sealed; going back sends the step's own Spec.
    const shown = await (await t.request("/undo", "GET", undefined, editor)).json(), view = (await t.read()).v;
    expect(shown).toEqual({ previous: t.stored().previous, revision: view.document.revision });
    for (const cookie of [member, viewer]) expect((await t.request("/undo", "GET", undefined, cookie)).status).toBe(403);
    const back = async () => {
      const { v, plain } = await t.read(), p = (await t.request("/undo", "GET", undefined, t.owner).then(r => r.json())).previous;
      const opened = (await openTrip(t.trip, t.created.id, { spec: p.spec, document: { ...v.document, ...p.document } }))!;
      const { items, checklist, notes, budget, suggestions, comments } = opened.document;
      const u = undoTrip(plain, { spec: opened.spec, document: { items, checklist, notes, budget, suggestions, comments }, revisedIds: p.revisedIds }, { created: t.stored().created, keepSpec: false });
      if (!u.ok) throw new Error(u.reason);
      return { v, p, body: await sealedNext(t, v, u.next, p.spec, p.document) };
    };
    let u = await back();
    for (const cookie of [member, viewer]) expect((await t.request("/undo", "POST", u.body, cookie, u.v.document.revision)).status).toBe(403);
    const wrong = await t.request("/undo", "POST", { ...u.body, spec: retitled }, t.owner, u.v.document.revision); expect(wrong.status).toBe(400); expect((await wrong.json()).error).toBe("1 つ前の旅程に戻せません");
    // The owner changes the settings after the revise: the step back would change them again, which an editor may not.
    const respec = { ...u.v.spec, theme: { ...(u.v.spec as { theme: object }).theme, accent: "#123456" } };
    await stepUp(t.request, t.owner);
    expect((await t.request("/spec", "PATCH", { spec: respec, confirm: true }, t.owner, u.v.document.revision)).status).toBe(200);
    u = await back();
    const refused = await t.request("/undo", "POST", u.body, editor, u.v.document.revision); expect(refused.status).toBe(403); expect((await refused.json()).error).toBe("設定も戻るため、オーナーだけが戻せます");
    expect((await t.request("/undo", "POST", u.body, t.owner, u.v.document.revision)).status).toBe(200);
    expect(t.stored().previous).toBeUndefined();
    expect((await t.read()).plain.document.items[1]!.title).toBe("夕食");
    expect((await t.request("/undo", "GET", undefined, t.owner)).status).toBe(404);
    // A participant's post the revise dropped comes back with its seat and time; the new one got the time of the revise.
    const own = t.stored().document.suggestions.find((p: { seat?: string }) => p.seat && p.seat !== self);
    expect(t.stored().document.suggestions.find((p: { id: string }) => p.id === "s-new").createdAt).toBe("2026-09-16T00:00:00.000Z");
    const g = await revised(t, trip => { trip.document.suggestions = trip.document.suggestions.filter(p => p.id !== own.id); });
    expect((await t.request("/revise", "POST", g.body, t.owner, g.v.document.revision)).status).toBe(200);
    expect(t.stored().document.suggestions.some((p: { id: string }) => p.id === own.id)).toBe(false);
    u = await back();
    expect((await t.request("/undo", "POST", u.body, t.owner, u.v.document.revision)).status).toBe(200);
    expect(t.stored().document.suggestions.find((p: { id: string }) => p.id === own.id)).toMatchObject({ id: own.id, seat: own.seat, createdAt: own.createdAt });
    // (c) Once sharing has ended, nothing is revised or undone.
    const f = await revised(t, trip => { trip.document.notes = "終わった後"; });
    expect((await t.request("/revise", "POST", f.body, t.owner, f.v.document.revision)).status).toBe(200);
    u = await back();
    expect((await t.request("/freeze", "POST", { confirm: true }, t.owner, u.v.document.revision)).status).toBe(200);
    expect((await t.request("/revise", "POST", f.body, t.owner, u.v.document.revision + 1)).status).toBe(403);
    expect((await t.request("/undo", "POST", u.body, t.owner, u.v.document.revision + 1)).status).toBe(403);
  });
  test("役割: a participant may post, and check when allowed, but not touch the plan; a viewer and a frozen trip read only", async () => {
    const t = await sealedTrip(), member = await invite(t, t.owner), viewer = await invite(t, t.owner, "viewer");
    const { plain } = await t.read(), day = plain.document.items[0]!.day;
    for (const op of [{ type: "item", item: { id: "x1", kind: "meal", status: "proposed", title: "昼食", day, revision: 1 } }, { type: "checklist", checklist: [{ id: "c1", title: "傘" }] }, { type: "notes", body: "メモ" },
      { type: "budget", budget: [] }, { type: "rewrite", list: "suggestions", id: plain.document.suggestions[0]!.id, body: "夜市" }, { type: "remove", list: "suggestions", id: plain.document.suggestions[0]!.id },
      { type: "move", id: "walk", before: null }, { type: "promote", id: plain.document.suggestions[0]!.id, day }])
      expect((await t.send(op, member)).status).toBe(403);
    for (const op of [{ type: "suggest", author: "参加者", body: "温泉" }, { type: "comment", author: "参加者", body: "賛成" }, { type: "reflect", author: "参加者", body: "楽しかった" }, { type: "check", id: "c1", done: true }])
      expect((await t.send(op, member)).status).toBe(200);
    const kept = t.stored(), self = kept.sessions.find((s: { grantId: string; id: string }) => kept.grants.find((g: { id: string; role: string }) => g.id === s.grantId)?.role === "participant").id;
    expect(kept.document.suggestions.at(-1).seat).toBe(self); expect(kept.document.comments.at(-1).seat).toBe(self); expect(kept.document.reflections.at(-1).seat).toBe(self);
    expect(kept.document.checklist[0].done).toBe(true);
    expect((await t.read()).plain.document.suggestions.at(-1)).toMatchObject({ author: "参加者", body: "温泉", promoted: false });
    expect((await t.send({ type: "suggest", author: "閲覧者", body: "x" }, viewer)).status).toBe(403);
    // Turning a participant's posts off is the owner's plain setting, in a sealed trip too.
    const v = (await t.read()).v;
    expect((await t.request("/spec", "PATCH", { spec: { ...v.spec, collaboration: { ...v.spec.collaboration, participantSuggestions: false, participantChecklist: false } }, confirm: true }, t.owner, v.document.revision)).status).toBe(200);
    expect((await t.send({ type: "suggest", author: "参加者", body: "温泉" }, member)).status).toBe(403);
    expect((await t.send({ type: "check", id: "c1", done: false }, member)).status).toBe(403);
    expect((await t.request("/freeze", "POST", { confirm: true }, t.owner, (await t.read()).v.document.revision)).status).toBe(200);
    expect((await t.send({ type: "notes", body: "メモ" })).status).toBe(403);
  });
  // No trip is used plain ("plain trips are refused"), so an item is dropped here, as the screen sends it: the operation has no words to seal.
  test("drop: owner and editor remove an item; participant and viewer get 403 with the reason; an unknown id is 404 and changes nothing", async () => {
    const t = await sealedTrip(), editor = await invite(t, t.owner, "editor"), member = await invite(t, t.owner), viewer = await invite(t, t.owner, "viewer");
    const error = async (r: Response) => [r.status, (await r.json()).error], ids = async () => (await t.read()).plain.document.items.map(i => i.id);
    const before = t.stored().document; expect(await ids()).toEqual(["arrival", "dinner", "walk"]);
    expect(await error(await t.send({ type: "drop", id: "dinner" }, member))).toEqual([403, "確定旅程の編集はオーナー・編集者のみです"]);
    // A viewer is refused every write to the document before the kind of it is looked at.
    expect(await error(await t.send({ type: "drop", id: "dinner" }, viewer))).toEqual([403, "読み取り専用です"]);
    expect(await error(await t.send({ type: "drop", id: "nowhere" }))).toEqual([404, "予定が見つかりません"]);
    // Against a version the trip has left: refused as any write is.
    expect((await t.request("/document", "PATCH", { type: "drop", id: "dinner" }, t.owner, before.revision - 1)).status).toBe(409);
    expect(t.stored().document).toEqual(before); expect((await t.request("", "GET", undefined, t.owner)).headers.get("ETag")).toBe(`"${before.revision}"`);
    // The owner's: that item alone goes. The others are what they were, order, time and version.
    const r = await t.send({ type: "drop", id: "dinner" }); expect(r.status).toBe(200); expect(await r.json()).toEqual({ revision: before.revision + 1 });
    expect(t.stored().document.items).toEqual(before.items.filter((i: { id: string }) => i.id !== "dinner")); expect(await ids()).toEqual(["arrival", "walk"]);
    expect((await t.send({ type: "drop", id: "walk" }, editor)).status).toBe(200); expect(await ids()).toEqual(["arrival"]);
    // What is gone cannot be dropped again.
    expect(await error(await t.send({ type: "drop", id: "walk" }, editor))).toEqual([404, "予定が見つかりません"]);
    // Once sharing has ended the plan stays as it is, for the owner too.
    expect((await t.request("/freeze", "POST", { confirm: true }, t.owner, (await t.read()).v.document.revision)).status).toBe(200);
    expect(await error(await t.send({ type: "drop", id: "arrival" }))).toEqual([403, "読み取り専用です"]); expect(await ids()).toEqual(["arrival"]);
  });
  test("drop: a suggestion added to the plan can be added again once its item is dropped", async () => {
    const t = await sealedTrip(), { plain } = await t.read(), day = plain.document.items[0]!.day, sid = plain.document.suggestions[0]!.id;
    const kept = () => t.stored().document.suggestions.find((s: { id: string }) => s.id === sid) as { promoted: boolean; itemId?: string };
    expect((await t.send({ type: "promote", id: sid, day })).status).toBe(200);
    const made = kept().itemId!; expect(kept().promoted).toBe(true); expect(t.stored().document.items.some((i: { id: string }) => i.id === made)).toBe(true);
    // Another item dropped leaves it added: only the item it made gives it back.
    expect((await t.send({ type: "drop", id: "walk" })).status).toBe(200); expect(kept().promoted).toBe(true);
    expect((await t.send({ type: "drop", id: made })).status).toBe(200); expect(kept().promoted).toBe(false);
    expect((await t.read()).plain.document.suggestions.find(s => s.id === sid)).toMatchObject({ body: "朝市に行きたい", promoted: false });
    // Added again: a new item of its own.
    expect((await t.send({ type: "promote", id: sid, day })).status).toBe(200);
    expect(kept().promoted).toBe(true); expect(kept().itemId).not.toBe(made); expect(t.stored().document.items.some((i: { id: string }) => i.id === kept().itemId)).toBe(true);
  });
  test("drop: a sealed item is removed by its id alone", async () => {
    const t = await sealedTrip(), before = t.stored().document, gone = before.items.find((i: { id: string }) => i.id === "dinner") as { id: string; sealed: string };
    // The operation is the id and nothing else: one that brings the item's words, plain or sealed, is refused and changes nothing.
    for (const extra of [{ title: "夕食" }, { sealed: gone.sealed }, { item: gone }]) expect((await t.raw({ type: "drop", id: "dinner", ...extra })).status).toBe(400);
    expect(t.stored().document).toEqual(before);
    // Sent with no key at hand, as it is: the host takes the ciphertext out unread and leaves the others' as they were.
    expect((await t.raw({ type: "drop", id: "dinner" })).status).toBe(200);
    expect(t.stored().document.items).toEqual(before.items.filter((i: { id: string }) => i.id !== "dinner"));
    expect(JSON.stringify(t.stored())).not.toContain(gone.sealed);
    expect((await t.read()).plain.document.items.map(i => i.title)).toEqual(["集合", "公園の散歩"]);
  });
  test("形: ciphertext without a generation, plain words and dates outside the trip are 400; well-formed ciphertext passes unread", async () => {
    const t = await sealedTrip(), { plain } = await t.read(), day = plain.document.items[0]!.day;
    const item = (over: object) => ({ type: "item", item: { id: "x1", day, revision: 1, sealed: fake(), ...over } });
    expect((await t.raw(item({ sealed: fake().replace(/^v1\.1\./, "v1.") }))).status).toBe(400);
    expect((await t.raw(item({ sealed: "昼食" }))).status).toBe(400);
    expect((await t.raw(item({ day: "2027-01-01" }))).status).toBe(400);
    expect((await t.raw({ type: "notes", body: "メモ" })).status).toBe(400);
    expect((await t.raw({ type: "suggest", author: "A", body: "朝市" })).status).toBe(400);
    expect((await t.raw(item({}))).status).toBe(200);
    // A post's id is the screen's; one already in the list is refused.
    const id = plain.document.suggestions[0]!.id;
    expect((await t.raw({ type: "suggest", id, author: fake(), body: fake() })).status).toBe(400);
    expect((await t.raw({ type: "suggest", id: "fresh1", author: fake(), body: fake() })).status).toBe(200);
    expect((await t.raw({ type: "promote", id: "fresh1", day, item: { id: "x1", sealed: fake() } })).status).toBe(400);
    // What is stored is still the sealed form.
    expect(t.stored().document.items.find((i: { id: string }) => i.id === "x1").sealed).toMatch(/^v1\.1\./);
  });
});

describe("sealed footprints and names", () => {
  // A trip sealed by its owner's browser (as in "sealed trip"), whose points, names and history lines are then written as the
  // browser does with the trip's key (src/trip-keys.ts). Names and the point are chosen to be found in the stored payload.
  type Setup = Awaited<ReturnType<typeof setup>>;
  const during = +new Date("2026-09-25T01:00:00Z"), here = { lat: 35.6812, lng: 139.7671, accuracy: 20 };
  const gid = () => crypto.randomUUID().replaceAll("-", "");
  async function sealedTrip(env: { MEDIA?: MediaStore; CAPSULE_PHOTOS?: string } = {}) {
    const t = await setup(undefined, env), owner = await stepUp(t.request, await t.login(t.created.url));
    const seat = await newSeatKeys(), pub = await seatPublic(seat), trip = await newTripKey(), wrap = await wrapTripKey(trip, pub.x25519, t.created.id, 1);
    expect((await t.request("/keys", "PATCH", { type: "seat", ...pub, ephemeral: wrap.ephemeral, generation: 1, wrapped: wrap.wrapped }, owner)).status).toBe(200);
    const view = await (await t.request("", "GET", undefined, owner)).json();
    expect((await t.request("/seal", "POST", { generation: 1, ...await sealTrip(trip, t.created.id, 1, { spec: view.spec, document: view.document }), ...await moveNames(t, trip, owner), confirm: true }, owner, view.document.revision)).status).toBe(200);
    const name = (kind: "member" | "grant" | "footprint", id: string, n: string) => sealName(trip, t.created.id, 1, kind, id, n);
    const issue = async (role: string, label?: string, body: object = {}) => {
      const id = gid(), r = await t.request("/grants", "POST", { role, id, ...(label ? { label: await name("grant", id, label) } : {}), expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true, ...body }, owner);
      expect(r.status).toBe(201); return { id, ...await r.json() as { url: string; grantId: string } };
    };
    const join = async (role: string, label: string) => { const g = await issue(role, label); return { grant: g.id, cookie: await t.login(g.url) }; };
    const m = { editor: await join("editor", "編集の招待"), participant: await join("participant", "参加の招待"), other: await join("participant", "別の招待"), viewer: await join("viewer", "閲覧の招待") };
    const stored = () => JSON.parse((t.db.db.query("SELECT payload FROM trip_capsules WHERE payload IS NOT NULL").get() as { payload: string }).payload);
    const self = async (cookie: string) => (await (await t.request("", "GET", undefined, cookie)).json()).self as { id: string; label: string };
    const add = async (cookie: string, point: object = here, extra: object = {}) => {
      const id = gid(), me = await self(cookie);
      return t.request("/footprints", "PATCH", { type: "add", id, point: await sealPoint(trip, t.created.id, 1, id, point as typeof here), by: await name("footprint", id, `名前-${me.id.slice(0, 6)}`), ...extra }, cookie);
    };
    return { ...t, owner, trip, name, issue, m, stored, self, add };
  }
  const error = async (r: Response) => [r.status, (await r.json()).error];

  test("足あと: a sealed point and name are kept as ciphertext and open back; the roles, dates and removal hold", async () => {
    const t = await sealedTrip(), { m } = t;
    now = during;
    const r = await t.add(m.participant.cookie); expect(r.status).toBe(200);
    const list = (await r.json()).footprints;
    expect(list).toHaveLength(1); expect(list[0]).not.toHaveProperty("lat"); expect(list[0]).not.toHaveProperty("seat");
    expect(await openPoint(t.trip, t.created.id, list[0].id, list[0].point)).toEqual(here);
    const me = await t.self(m.participant.cookie);
    expect(await openName(t.trip, t.created.id, "footprint", list[0].id, list[0].by)).toBe(`名前-${me.id.slice(0, 6)}`);
    const text = JSON.stringify(t.stored());
    expect(text).not.toContain("35.6812"); expect(text).not.toContain("139.7671"); expect(text).not.toContain(`名前-${me.id.slice(0, 6)}`);
    // Every role reads it; whose it is, only as whether it is one's own.
    for (const cookie of [t.owner, m.viewer.cookie]) expect((await (await t.request("", "GET", undefined, cookie)).json()).footprints.map((p: { mine: boolean }) => p.mine)).toEqual([false]);
    expect(await error(await t.add(m.viewer.cookie))).toEqual([403, "閲覧者は足あとを残せません"]);
    // The plain form, a ciphertext without its generation and an id already taken are refused.
    expect((await t.request("/footprints", "PATCH", { type: "add", ...here }, m.other.cookie)).status).toBe(400);
    const id = gid(), point = await sealPoint(t.trip, t.created.id, 1, id, here), by = await t.name("footprint", id, "x");
    expect((await t.request("/footprints", "PATCH", { type: "add", id, point: point.replace(/^v1\.1\./, "v1."), by }, m.other.cookie)).status).toBe(400);
    expect(await error(await t.request("/footprints", "PATCH", { type: "add", id: list[0].id, point, by }, m.other.cookie))).toEqual([400, "足あとを確認してください"]);
    // Removal: the seat itself, the owner and an editor; another participant cannot.
    now += 60000; const own = (await (await t.add(m.other.cookie)).json()).footprints.at(-1).id;
    expect(await error(await t.request("/footprints", "PATCH", { type: "remove", id: own }, m.participant.cookie))).toEqual([403, "自分の足あとだけ消せます"]);
    expect((await t.request("/footprints", "PATCH", { type: "remove", id: own }, m.other.cookie)).status).toBe(200);
    expect((await t.request("/footprints", "PATCH", { type: "remove", id: list[0].id }, m.editor.cookie)).status).toBe(200);
    // Outside the trip, and once sharing has ended.
    now = +new Date("2026-09-23T14:00:00Z"); expect(await error(await t.add(m.other.cookie))).toEqual([403, "足あとは旅行期間中だけ残せます"]);
    now = during + 3600000; expect((await t.request("/freeze", "POST", { confirm: true }, await stepUp(t.request, t.owner), t.stored().document.revision)).status).toBe(200);
    expect(await error(await t.add(t.owner))).toEqual([403, "足あとは旅行期間中だけ残せます"]);
  });
  test("件数と時刻: once a minute per seat and a thousand per trip, by the plain seat and time alone", async () => {
    const t = await sealedTrip(), { m } = t;
    now = during;
    expect((await t.add(m.participant.cookie, here, { auto: true })).status).toBe(200);
    now += 59999; expect(await error(await t.add(m.participant.cookie))).toEqual([429, "足あとは1分に1回までです"]);
    expect((await t.add(m.other.cookie)).status).toBe(200);
    now += 1; expect((await t.add(m.participant.cookie)).status).toBe(200);
    const kept = t.stored().footprints;
    expect(kept.map((p: { auto?: true }) => Boolean(p.auto))).toEqual([true, false, false]);
    for (const p of kept) { expect(Object.keys(p).sort()).toEqual(["at", "by", "id", "point", "seat", ...p.auto ? ["auto"] : []].sort()); expect(p.point).toMatch(/^v1\.1\./); }
    // The thousandth is taken, the next refused, whatever the stored points hold.
    const row = (await t.host.store.get(t.host.digest(t.created.id)))!, c = JSON.parse(row.payload!);
    c.footprints = [...c.footprints, ...Array.from({ length: 996 }, (_, i) => ({ id: `f${i}`, seat: "gone", by: "v1.1.x", at: "2026-09-25T00:00:00.000Z", point: "v1.1.x" }))];
    expect(await t.host.store.save(row, JSON.stringify(c), row.purge_at, now)).toBe(true);
    now += 60000; expect((await t.add(m.editor.cookie)).status).toBe(200);
    now += 60000; expect(await error(await t.add(t.owner))).toEqual([400, "足あとは1旅行1000件までです"]);
  });
  test("名前: members and invites are named in ciphertext or with the host's own names; GET gives the seat itself", async () => {
    const t = await sealedTrip(), { m } = t;
    const grants = async () => await (await t.request("/grants", "GET", undefined, t.owner)).json() as Array<{ id: string; label: string; members: Array<{ id: string; label: string }> }>;
    const seat = (await grants()).find(g => g.id === m.participant.grant)!.members[0]!;
    expect(seat.label).toMatch(/^メンバー\d+$/);  // the host's default name, until the owner's browser seals it
    expect(await t.self(m.participant.cookie)).toEqual({ id: seat.id, label: seat.label });
    expect((await t.request("/members", "PATCH", { id: seat.id, label: "花子" }, t.owner)).status).toBe(400);
    expect((await t.request("/members", "PATCH", { id: seat.id, label: await t.name("member", seat.id, "花子") }, t.owner)).status).toBe(200);
    const renamed = (await grants()).find(g => g.id === m.participant.grant)!.members[0]!;
    expect(await openName(t.trip, t.created.id, "member", seat.id, renamed.label)).toBe("花子");
    expect(await openName(t.trip, t.created.id, "member", seat.id, (await t.self(m.participant.cookie)).label)).toBe("花子");
    // An invite: a plain name, no id, or an id taken are refused; a sealed name or none (招待リンク) is kept.
    const body = { role: "viewer", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true };
    const id = gid();
    expect((await t.request("/grants", "POST", { ...body, id, label: "家族" }, t.owner)).status).toBe(400);
    expect((await t.request("/grants", "POST", { ...body, label: await t.name("grant", id, "家族") }, t.owner)).status).toBe(400);
    expect((await t.request("/grants", "POST", { ...body, id: "short" }, t.owner)).status).toBe(400);
    expect(await error(await t.request("/grants", "POST", { ...body, id: m.viewer.grant }, t.owner))).toEqual([400, "招待を確認してください"]);
    const named = await t.issue("viewer", "家族"), plain = await t.issue("viewer"), own = await t.issue("viewer", undefined, { label: "自分用" });
    expect(named.grantId).toBe(named.id);
    const list = await grants();
    expect(await openName(t.trip, t.created.id, "grant", named.id, list.find(g => g.id === named.id)!.label)).toBe("家族");
    expect(list.find(g => g.id === plain.id)!.label).toBe("招待リンク"); expect(list.find(g => g.id === own.id)!.label).toBe("自分用");
    const text = JSON.stringify(t.stored());
    for (const w of ["花子", "家族", "編集の招待", "参加の招待"]) expect(text).not.toContain(w);
  });
  test("履歴: lines hold the invite's and the seats' ids, not their names; the publisher's stays", async () => {
    const t = await sealedTrip(), { m } = t, owner = await stepUp(t.request, t.owner), ownerSeat = await t.self(owner);
    const g = await t.issue("participant", "履歴の招待"), joined = await t.login(g.url), seat = await t.self(joined);
    const rotated = gid();
    expect((await t.request("/grants", "POST", { role: "participant", id: rotated, label: await t.name("grant", rotated, "交換の招待"), rotate: m.other.grant, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).status).toBe(201);
    const viewerSeat = await t.self(m.viewer.cookie);
    expect((await t.request("/revoke", "POST", { member: viewerSeat.id, confirm: true }, owner)).status).toBe(200);
    expect((await t.request("/revoke", "POST", { id: g.id, confirm: true }, owner)).status).toBe(200);
    expect((await t.request("/freeze", "POST", { confirm: true }, owner, t.stored().document.revision)).status).toBe(200);
    const history = await (await t.request("/history", "GET", undefined, owner)).json() as Array<Record<string, string>>;
    const of = (event: string) => history.find(h => h.event === event)!;
    expect(of("freeze")).toMatchObject({ seat: ownerSeat.id }); expect(of("freeze")).not.toHaveProperty("by");
    expect(of("revoke")).toMatchObject({ grant: g.id, seat: ownerSeat.id, role: "participant" });
    expect(of("revoke-member")).toMatchObject({ grant: m.viewer.grant, member: viewerSeat.id, seat: ownerSeat.id, role: "viewer" });
    expect(of("rotate")).toMatchObject({ grant: rotated, seat: ownerSeat.id });
    expect(history.find(h => h.event === "sessions" && h.grant === g.id)).toMatchObject({ seat: seat.id, role: "participant" });
    expect(history.find(h => h.event === "grants" && h.grant === g.id)).toMatchObject({ seat: ownerSeat.id });
    const after = history.filter(h => h.grant !== undefined || h.seat !== undefined);
    expect(after.length).toBeGreaterThanOrEqual(10);
    for (const h of after) { expect(h).not.toHaveProperty("label"); expect(h).not.toHaveProperty("by"); }
    const audit = JSON.stringify(t.stored().audit);
    for (const w of ["履歴の招待", "交換の招待", "編集の招待", "参加の招待", "閲覧の招待", "メンバー"]) expect(audit).not.toContain(w);
    // The publisher's line is not a member's, and keeps 発行者.
    expect((await t.host.fetch(new Request(origin + `/v1/c/${t.created.id}/recover`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ confirm: true }) }))).status).toBe(201);
    expect(t.stored().audit.at(-1)).toMatchObject({ event: "recover", by: "発行者" });
  });
  test("履歴: an approval and a refusal are kept with the ids too", async () => {
    const t = await sealedTrip(), owner = await stepUp(t.request, t.owner), ownerSeat = await t.self(owner);
    const g = await t.issue("participant", "承認の招待", { seats: 2, approval: "owner" });
    for (let n = 0; n < 2; n++) expect((await t.request("/sessions", "POST", { secret: new URLSearchParams(new URL(g.url).hash.slice(1)).get("k") })).status).toBe(200);
    const waiting = (await (await t.request("/grants", "GET", undefined, owner)).json()).find((x: { id: string }) => x.id === g.id).members as Array<{ id: string }>;
    expect((await t.request("/approve", "POST", { member: waiting[0]!.id, approve: true, confirm: true }, owner)).status).toBe(200);
    expect((await t.request("/approve", "POST", { member: waiting[1]!.id, approve: false, confirm: true }, owner)).status).toBe(200);
    const lines = t.stored().audit.filter((a: { event: string }) => a.event === "approve" || a.event === "reject");
    expect(lines).toEqual([
      expect.objectContaining({ event: "approve", grant: g.id, member: waiting[0]!.id, seat: ownerSeat.id }),
      expect.objectContaining({ event: "reject", grant: g.id, member: waiting[1]!.id, seat: ownerSeat.id }),
    ]);
    for (const a of lines) { expect(a).not.toHaveProperty("label"); expect(a).not.toHaveProperty("by"); }
    expect(JSON.stringify(t.stored().audit)).not.toContain("メンバー");
  });

  describe("photo", () => {
    // A photo as the browser sends it: each image sealed under a key of its own, which the trip key seals (src/media.ts PhotoAsset).
    // The host opens none of it, so the images here are bytes the test can look for in the store and in what comes back.
    const dirs: string[] = [];
    afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
    const withMedia = async (wrap: (real: MediaStore) => MediaStore = real => real) => {
      const dir = mkdtempSync(join(tmpdir(), "capsule-host.media.")); dirs.push(dir);
      const t = await sealedTrip({ MEDIA: wrap(new LocalMediaStore(dir)), CAPSULE_PHOTOS: "1" });
      const upload = async (cookie: string, over: Record<string, unknown> = {}, sizes = { display: 5000, thumb: 900 }) => {
        const id = gid(), fill = (n: number, v: number) => Buffer.alloc(n, v).toString("base64");
        const body = { id, images: { display: fill(sizes.display, 1), thumb: fill(sizes.thumb, 2) }, width: 1536, height: 2048, thumb: { width: 300, height: 400 }, capturedAt: "2026-09-25T10:15:00+09:00", key: await sealField(t.trip, t.created.id, 1, "photo", id, "key", "photo-key"), location: await sealField(t.trip, t.created.id, 1, "photo", id, "location", '{"lat":35.6812,"lng":139.7671}'), ...over };
        return { id, body, res: await t.request("/media", "POST", body, cookie) };
      };
      const list = async (cookie: string) => (await (await t.request("", "GET", undefined, cookie)).json()).media as Array<{ id: string; mine: boolean; capturedAt?: string; location?: string; contributor?: string }>;
      const image = (cookie: string, id: string, size = "display") => t.request(`/media/${id}/${size}`, "GET", undefined, cookie);
      return { ...t, dir, upload, list, image };
    };
    const error = async (r: Response) => [r.status, (await r.json()).error];

    test("photo: members upload, every member sees them, viewer and frozen cannot upload", async () => {
      const t = await withMedia(), { m } = t;
      now = during;
      const a = await t.upload(m.participant.cookie), b = await t.upload(t.owner, { capturedAt: "2026-09-25T09:00:00+09:00" });
      expect(a.res.status).toBe(201); expect(b.res.status).toBe(201);
      expect((await a.res.json()).photo).toMatchObject({ id: a.id, mine: true });
      expect(await error((await t.upload(m.viewer.cookie)).res)).toEqual([403, "閲覧者は写真を上げられません"]);
      for (const cookie of [t.owner, m.editor.cookie, m.other.cookie, m.viewer.cookie]) {
        const seen = await t.list(cookie);
        expect(seen.map(p => p.id)).toEqual([a.id, b.id]);
        expect(seen.map(p => p.mine)).toEqual([false, cookie === t.owner]);
        for (const p of seen) expect(p).not.toHaveProperty("contributor");
      }
      expect((await t.list(m.participant.cookie)).map(p => p.mine)).toEqual([true, false]);
      // After the trip it is still open; a trip whose sharing has ended takes no more, and shows what it has.
      now = +new Date("2026-09-27T01:00:00Z");
      expect((await (await t.request("", "GET", undefined, t.owner)).json()).state).toBe("reflection");
      expect((await t.upload(m.participant.cookie)).res.status).toBe(201);
      expect((await t.request("/freeze", "POST", { confirm: true }, await stepUp(t.request, t.owner), t.stored().document.revision)).status).toBe(200);
      expect(await error((await t.upload(t.owner)).res)).toEqual([403, "共有終了後は変更できません"]);
      expect(await t.list(t.owner)).toHaveLength(3);
      expect((await t.image(t.owner, a.id)).status).toBe(200);
    });
    // The photo ZIP (#442) is made by the page from the display images: after sharing ends the owner still gets them as they were
    // put up, the other members' seats having gone with their links; after a purge nobody does, and the images are gone from the store.
    test("photo: after sharing ends the owner still gets the display image, and after a purge nobody does", async () => {
      const t = await withMedia(), { m } = t;
      const a = await t.upload(m.participant.cookie); expect(a.res.status).toBe(201);
      expect((await t.request("/freeze", "POST", { confirm: true }, await stepUp(t.request, t.owner), t.stored().document.revision)).status).toBe(200);
      const kept = await t.image(t.owner, a.id);
      expect(kept.status).toBe(200); expect(new Uint8Array(await kept.arrayBuffer())).toEqual(new Uint8Array(5000).fill(1));
      expect(await error(await t.image(m.participant.cookie, a.id))).toEqual([401, "この端末の登録は失効したか、期限が切れました"]);
      expect(readdirSync(t.dir, { recursive: true }).length).toBeGreaterThan(0);
      expect((await t.request("/purge", "POST", { title: t.seed.spec.title }, await stepUp(t.request, t.owner))).status).toBe(200);
      expect(await error(await t.image(t.owner, a.id))).toEqual([410, "この旅のカプセルは削除されました"]);
      expect(readdirSync(t.dir, { recursive: true }).filter(f => statSync(join(t.dir, String(f))).isFile())).toEqual([]);
    });
    test("photo: the host keeps the ciphertext as given and the record keeps capturedAt in plain and location only as ciphertext", async () => {
      const t = await withMedia(), { m } = t;
      const revision = t.stored().document.revision, a = await t.upload(m.participant.cookie);
      expect(a.res.status).toBe(201);
      for (const [size, fill, length] of [["display", 1, 5000], ["thumb", 2, 900]] as const) {
        const r = await t.image(m.viewer.cookie, a.id, size);
        expect(r.status).toBe(200); expect(r.headers.get("Content-Type")).toBe("application/octet-stream"); expect(r.headers.get("Cache-Control")).toBe("private, max-age=3600");
        expect(new Uint8Array(await r.arrayBuffer())).toEqual(new Uint8Array(length).fill(fill));
      }
      const [shown] = await t.list(m.viewer.cookie);
      expect(shown).toMatchObject({ id: a.id, capturedAt: "2026-09-25T10:15:00+09:00", width: 1536, height: 2048, thumb: { width: 300, height: 400 } });
      expect(shown!.location).toMatch(/^v1\.1\./);
      expect(await openField(t.trip, t.created.id, "photo", a.id, "location", shown!.location!)).toBe('{"lat":35.6812,"lng":139.7671}');
      expect(JSON.stringify(t.stored())).not.toContain("35.6812");
      // The record holds no image; a plain location, caption or key is refused.
      expect(JSON.stringify(t.stored().media)).not.toContain(a.body.images.thumb);
      for (const plain of [{ location: '{"lat":35.6812,"lng":139.7671}' }, { caption: "朝の市場" }, { key: "photo-key" }]) expect((await t.upload(m.participant.cookie, plain)).res.status).toBe(400);
      // Nor did it put a line in the capsule's history: five hundred photos would push the invites' history out.
      expect(t.stored().audit.some((l: { event: string }) => l.event === "media")).toBe(false);
      // Nothing about the photo moved the trip's revision, so nobody else is told of an update.
      expect((await (await t.request("", "GET", undefined, t.owner)).json()).document.revision).toBe(revision);
    });
    test("photo: the uploader, owner and editor remove; others 403; removed is 404", async () => {
      const t = await withMedia(), { m } = t;
      const remove = (cookie: string, id: string) => t.request("/media", "PATCH", { type: "remove", id }, cookie);
      const [a, b, c, d] = [await t.upload(m.participant.cookie), await t.upload(m.participant.cookie), await t.upload(m.participant.cookie), await t.upload(m.other.cookie)];
      expect(await error(await remove(m.other.cookie, a.id))).toEqual([403, "自分の写真だけ消せます"]);
      expect((await remove(m.viewer.cookie, a.id)).status).toBe(403);
      expect((await remove(m.participant.cookie, a.id)).status).toBe(200);
      expect((await remove(m.editor.cookie, b.id)).status).toBe(200);
      expect((await remove(t.owner, c.id)).status).toBe(200);
      for (const gone of [a, b, c]) { expect((await t.image(t.owner, gone.id)).status).toBe(404); expect((await t.image(t.owner, gone.id, "thumb")).status).toBe(404); }
      expect(await error(await remove(t.owner, a.id))).toEqual([404, "写真が見つかりません"]);
      expect((await t.list(m.viewer.cookie)).map(p => p.id)).toEqual([d.id]);
      // The images are kept under a name the host gave the upload, not the photo's id; what is left is the one photo's two.
      const [kept] = t.stored().media as Array<{ id: string; blob: string }>;
      expect(kept!.id).toBe(d.id); expect(kept!.blob).not.toBe(d.id);
      expect(readdirSync(join(t.dir, t.host.digest(t.created.id))).sort()).toEqual([`${kept!.blob}.display`, `${kept!.blob}.thumb`]);
      // A seat that is gone leaves its photos with the trip.
      const seat = await t.self(m.other.cookie);
      expect((await t.request("/revoke", "POST", { member: seat.id, confirm: true }, await stepUp(t.request, t.owner))).status).toBe(200);
      expect((await t.list(t.owner)).map(p => p.id)).toEqual([d.id]); expect((await t.image(t.owner, d.id)).status).toBe(200);
    });
    test("photo link: the uploader, owner and editor choose the item; another participant and a viewer get 403", async () => {
      const t = await withMedia(), { m } = t;
      const link = (cookie: string, id: string, itemId: string | null) => t.request("/media", "PATCH", { type: "link", id, itemId }, cookie);
      const a = await t.upload(m.participant.cookie), revision = t.stored().document.revision;
      expect(await error(await link(m.other.cookie, a.id, "dinner"))).toEqual([403, "自分の写真だけ直せます"]);
      expect((await link(m.viewer.cookie, a.id, "dinner")).status).toBe(403);
      const r = await link(m.participant.cookie, a.id, "dinner");
      expect(r.status).toBe(200); expect((await r.json()).photo).toMatchObject({ id: a.id, itineraryItemId: "dinner", mine: true });
      expect((await t.list(m.viewer.cookie))[0]).toMatchObject({ id: a.id, itineraryItemId: "dinner" });
      for (const cookie of [t.owner, m.editor.cookie]) expect((await link(cookie, a.id, "walk")).status).toBe(200);
      expect((await t.list(m.viewer.cookie))[0]).toMatchObject({ itineraryItemId: "walk" });
      expect(await error(await link(t.owner, a.id, "nowhere"))).toEqual([400, "予定が見つかりません"]);
      expect(await error(await link(t.owner, "0".repeat(32), "walk"))).toEqual([404, "写真が見つかりません"]);
      // `null` gives it back to its time.
      const back = await link(m.participant.cookie, a.id, null);
      expect(back.status).toBe(200); expect((await back.json()).photo).not.toHaveProperty("itineraryItemId");
      expect(t.stored().media[0]).not.toHaveProperty("itineraryItemId");
      // Nothing of it moves the trip's revision, nor goes into the capsule's history.
      expect((await t.request("", "GET", undefined, t.owner)).headers.get("ETag")).toBe(`"${revision}"`);
      expect(t.stored().audit.some((l: { event: string }) => l.event === "media")).toBe(false);
      // Once sharing has ended it stays as it is.
      expect((await t.request("/freeze", "POST", { confirm: true }, await stepUp(t.request, t.owner), t.stored().document.revision)).status).toBe(200);
      expect(await error(await link(t.owner, a.id, "dinner"))).toEqual([403, "共有終了後は変更できません"]);
    });
    test("photo link: a chosen item keeps the photo when its time changes and lets it go when the item is removed", async () => {
      const t = await withMedia(), { m } = t, a = await t.upload(m.participant.cookie);
      expect((await t.request("/media", "PATCH", { type: "link", id: a.id, itemId: "dinner" }, m.participant.cookie)).status).toBe(200);
      const read = async () => { const v = await (await t.request("", "GET", undefined, t.owner)).json(); return { v, plain: (await openTrip(t.trip, t.created.id, v))! }; };
      // The item moves to another time: the photo stays with it.
      let { v, plain } = await read();
      const dinner = plain.document.items.find(i => i.id === "dinner")!;
      const op = await sealOperation(t.trip, t.created.id, 1, { type: "item", item: { ...dinner, startsAt: dinner.startsAt!.replace("T19:00", "T20:30") } }, plain.document);
      expect((await t.request("/document", "PATCH", op, t.owner, v.document.revision)).status).toBe(200);
      expect((await t.list(t.owner))[0]).toMatchObject({ itineraryItemId: "dinner" });
      // The chat's revise takes the item out: the photo goes back to its time.
      ({ v, plain } = await read());
      const next = structuredClone(revisable(plain.spec, plain.document)); next.document.items = next.document.items.filter(i => i.id !== "dinner");
      const r = reviseTrip(plain, JSON.stringify(next), { author: "オーナー", at: new Date(now).toISOString(), created: t.stored().created, now, keepSpec: true });
      if (!r.ok) throw new Error(JSON.stringify(r));
      const s = await sealTrip(t.trip, t.created.id, 1, r.next);
      expect((await t.request("/revise", "POST", { spec: v.spec, document: { ...s.document, reflections: v.document.reflections }, confirm: true }, t.owner, v.document.revision)).status).toBe(200);
      expect((await t.list(t.owner))[0]).not.toHaveProperty("itineraryItemId");
      expect(t.stored().media[0]).not.toHaveProperty("itineraryItemId");
    });
    test("photo link: a chosen item that is dropped lets the photo go", async () => {
      const t = await withMedia(), { m } = t, a = await t.upload(m.participant.cookie), b = await t.upload(m.other.cookie);
      const link = (id: string, itemId: string, cookie: string) => t.request("/media", "PATCH", { type: "link", id, itemId }, cookie);
      expect((await link(a.id, "dinner", m.participant.cookie)).status).toBe(200); expect((await link(b.id, "walk", m.other.cookie)).status).toBe(200);
      const chosen = async () => Object.fromEntries((await t.list(t.owner) as Array<{ id: string; itineraryItemId?: string }>).map(p => [p.id, p.itineraryItemId]));
      expect(await chosen()).toEqual({ [a.id]: "dinner", [b.id]: "walk" });
      // The editor drops the item (PATCH document): its photo goes back to its time, and the one under another item stays there.
      expect((await t.request("/document", "PATCH", { type: "drop", id: "dinner" }, m.editor.cookie, t.stored().document.revision)).status).toBe(200);
      expect(await chosen()).toEqual({ [a.id]: undefined, [b.id]: "walk" });
      const kept = t.stored().media as Array<{ id: string; itineraryItemId?: string }>;
      expect(kept.find(p => p.id === a.id)).not.toHaveProperty("itineraryItemId"); expect(kept.find(p => p.id === b.id)).toHaveProperty("itineraryItemId", "walk");
    });
    test("photo caption: a sealed caption by the uploader, owner and editor; a plain one is 400; null removes it", async () => {
      const t = await withMedia(), { m } = t, a = await t.upload(m.participant.cookie);
      const caption = (cookie: string, value: string | null) => t.request("/media", "PATCH", { type: "caption", id: a.id, caption: value }, cookie);
      const sealed = (text: string, generation = 1) => sealField(t.trip, t.created.id, generation, "photo", a.id, "caption", text);
      expect(await error(await caption(m.other.cookie, await sealed("イカ")))).toEqual([403, "自分の写真だけ直せます"]);
      expect((await caption(m.viewer.cookie, await sealed("イカ"))).status).toBe(403);
      expect((await caption(m.participant.cookie, "イカ")).status).toBe(400);
      expect((await caption(m.participant.cookie, await sealed("イカ", 2))).status).toBe(409);
      const r = await caption(m.participant.cookie, await sealed("イカ"));
      expect(r.status).toBe(200);
      expect(await openField(t.trip, t.created.id, "photo", a.id, "caption", (await r.json()).photo.caption)).toBe("イカ");
      expect(JSON.stringify(t.stored())).not.toContain("イカ");
      for (const cookie of [t.owner, m.editor.cookie]) expect((await caption(cookie, await sealed("朝市"))).status).toBe(200);
      const [seen] = await t.list(m.viewer.cookie) as Array<{ caption?: string }>;
      expect(await openField(t.trip, t.created.id, "photo", a.id, "caption", seen!.caption!)).toBe("朝市");
      const gone = await caption(m.participant.cookie, null);
      expect(gone.status).toBe(200); expect((await gone.json()).photo).not.toHaveProperty("caption");
      expect(t.stored().media[0]).not.toHaveProperty("caption");
    });
    test("photo: no seat, a revoked seat or another trip's cookie gets no image", async () => {
      const t = await withMedia(), { m } = t, a = await t.upload(m.participant.cookie);
      expect((await t.image("", a.id)).status).toBe(401);
      const other = await withMedia();
      expect((await t.image(other.owner, a.id)).status).toBe(401);
      const seat = await t.self(m.viewer.cookie);
      expect((await t.request("/revoke", "POST", { member: seat.id, confirm: true }, await stepUp(t.request, t.owner))).status).toBe(200);
      expect((await t.image(m.viewer.cookie, a.id)).status).toBe(401);
      expect((await t.request("/media", "POST", {}, m.viewer.cookie)).status).toBe(401);
      expect((await t.request("/media", "PATCH", { type: "remove", id: a.id }, m.viewer.cookie)).status).toBe(401);
      // A name that is not a photo of the trip, or not an image of it, is not found.
      expect((await t.image(t.owner, gid())).status).toBe(404);
      expect((await t.request(`/media/${a.id}/original`, "GET", undefined, t.owner)).status).toBe(404);
    });
    test("photo limits: 500 photos, size, a time without an offset, a location that is not ciphertext", async () => {
      const t = await withMedia(), { m } = t, post = (over: Record<string, unknown>, sizes?: { display: number; thumb: number }) => t.upload(m.participant.cookie, over, sizes);
      // Sizes are the sealed bytes' lengths: the limit and the 28 bytes of IV and tag.
      expect((await post({}, { display: 1024 * 1024 + 28, thumb: 150 * 1024 + 28 })).res.status).toBe(201);
      expect(await error((await post({}, { display: 1024 * 1024 + 29, thumb: 900 })).res)).toEqual([413, "写真が大きすぎます（長辺 2048px・1 MiB まで）"]);
      expect(await error((await post({}, { display: 5000, thumb: 150 * 1024 + 29 })).res)).toEqual([413, "写真が大きすぎます（長辺 400px・150 KiB まで）"]);
      expect((await post({}, { display: 28, thumb: 900 })).res.status).toBe(400);
      expect((await post({ images: { display: "not base64!", thumb: "AAAA" } })).res.status).toBe(400);
      // Dimensions past the limit, a time without an offset, a plain or wrong-form ciphertext and an id that is taken.
      expect((await post({ width: 2049 })).res.status).toBe(400); expect((await post({ height: 0 })).res.status).toBe(400); expect((await post({ thumb: { width: 401, height: 300 } })).res.status).toBe(400);
      expect((await post({ capturedAt: "2026-09-25T10:15:00" })).res.status).toBe(400); expect((await post({ capturedAt: "昼" })).res.status).toBe(400);
      expect((await post({ location: "v1.x" })).res.status).toBe(400);
      const first = (await t.list(m.participant.cookie))[0]!;
      expect(await error((await post({ id: first.id })).res)).toEqual([409, "同じ写真がもう上がっています"]);
      expect((await post({ unknown: 1 })).res.status).toBe(400);
      // The 500th is taken, the next refused, whatever the record holds.
      const row = (await t.host.store.get(t.host.digest(t.created.id)))!, c = JSON.parse(row.payload!);
      c.media = [...c.media, ...Array.from({ length: 498 }, (_, i) => ({ id: i.toString(16).padStart(32, "0"), contributor: "gone", uploadedAt: "2026-09-25T00:00:00.000Z", width: 1, height: 1, thumb: { width: 1, height: 1 }, key: "v1.1.x" }))];
      expect(await t.host.store.save(row, JSON.stringify(c), row.purge_at, now)).toBe(true);
      expect((await post({})).res.status).toBe(201);
      expect(await error((await post({})).res)).toEqual([413, "この旅行の写真は 500 枚までです"]);
    });
    test("photo: off unless the operator turns it on — nothing is put up, the trip says so, and what is there is still read and taken out", async () => {
      const dir = mkdtempSync(join(tmpdir(), "capsule-host.media.")); dirs.push(dir);
      const t = await withMedia(), off = await sealedTrip({ MEDIA: new LocalMediaStore(dir) }), id = gid();
      expect((await (await off.request("", "GET", undefined, off.owner)).json()).photos).toBe(false);
      expect((await t.request("", "GET", undefined, t.owner)).status).toBe(200); expect((await (await t.request("", "GET", undefined, t.owner)).json()).photos).toBe(true);
      const body = { id, images: { display: Buffer.alloc(40).toString("base64"), thumb: Buffer.alloc(40).toString("base64") }, width: 1, height: 1, thumb: { width: 1, height: 1 }, key: await sealField(off.trip, off.created.id, 1, "photo", id, "key", "k") };
      expect(await error(await off.request("/media", "POST", body, off.owner))).toEqual([403, "写真は今は使えません"]);
      expect(readdirSync(dir)).toEqual([]);
      // Turned off after photos were put up: they are still read and removed.
      const a = await t.upload(t.m.participant.cookie); expect(a.res.status).toBe(201);
      t.host.env.CAPSULE_PHOTOS = "0";
      expect((await t.image(t.owner, a.id)).status).toBe(200); expect(await error((await t.upload(t.m.participant.cookie)).res)).toEqual([403, "写真は今は使えません"]);
      expect((await t.request("/media", "PATCH", { type: "remove", id: a.id }, t.m.participant.cookie)).status).toBe(200);
    });
    test("photo limits: a host with no place for photos refuses them, and the screen's csp lets a blob: image show", async () => {
      const t = await sealedTrip({ CAPSULE_PHOTOS: "1" }), id = gid();
      expect((await t.request("/media", "POST", { id, images: { display: Buffer.alloc(40).toString("base64"), thumb: Buffer.alloc(40).toString("base64") }, width: 1, height: 1, thumb: { width: 1, height: 1 }, key: await sealField(t.trip, t.created.id, 1, "photo", id, "key", "k") }, t.owner)).status).toBe(503);
      const read = await t.request("", "GET", undefined, t.owner);
      expect(read.headers.get("Content-Security-Policy")).toContain("img-src 'self' data: blob:;"); expect(read.headers.get("Cache-Control")).toBe("no-store");
    });
    test("photo: an upload that fails, loses the race for the capsule or meets a purge leaves no image; one that is not its own never writes over a photo", async () => {
      // A capsule that cannot hold the record: the images were put, and are taken out again.
      const full = await withMedia();
      const row = (await full.host.store.get(full.host.digest(full.created.id)))!, c = JSON.parse(row.payload!);
      c.audit = Array.from({ length: 5 }, () => ({ event: "x", at: 1, pad: "x".repeat(400_000) }));
      expect(await full.host.store.save(row, JSON.stringify(c), row.purge_at, now)).toBe(true);
      expect(await error((await full.upload(full.m.participant.cookie)).res)).toEqual([413, "カプセルの容量上限です"]);
      expect(readdirSync(full.dir)).toEqual([]);
      // Losing the race for the capsule once: the images are put once, kept by the one record, and the upload goes through.
      let puts = 0, race: () => Promise<void> = async () => {};
      const t = await withMedia(real => ({ put: async (p, n, b) => { puts++; await real.put(p, n, b); const hook = race; race = async () => {}; await hook(); }, get: (p, n) => real.get(p, n), remove: (p, n) => real.remove(p, n), removeAll: p => real.removeAll(p) }));
      race = async () => { expect((await t.request("/footprints", "PATCH", { type: "remove", id: "none" }, t.owner)).status).toBe(404); const r = (await t.host.store.get(t.host.digest(t.created.id)))!; expect(await t.host.store.save(r, r.payload, r.purge_at, now)).toBe(true); };
      const a = await t.upload(t.m.participant.cookie); expect(a.res.status).toBe(201);
      expect(puts).toBe(2); expect(readdirSync(join(t.dir, t.host.digest(t.created.id)))).toHaveLength(2);
      // The same id again: refused, and the first photo's bytes are as they were.
      const again = await t.upload(t.m.other.cookie, { id: a.id });
      expect(await error(again.res)).toEqual([409, "同じ写真がもう上がっています"]);
      expect(new Uint8Array(await (await t.image(t.owner, a.id)).arrayBuffer())).toEqual(new Uint8Array(5000).fill(1));
      expect(readdirSync(join(t.dir, t.host.digest(t.created.id)))).toHaveLength(2);
      // A purge that lands between the two images: the upload meets a deleted trip, and what it put is taken out.
      const raced = await withMedia(real => ({ put: async (p, n, b) => { await real.put(p, n, b); const hook = race; race = async () => {}; await hook(); }, get: (p, n) => real.get(p, n), remove: (p, n) => real.remove(p, n), removeAll: p => real.removeAll(p) }));
      race = async () => { expect((await raced.request("/purge", "POST", { title: "" }, await stepUp(raced.request, raced.owner))).status).toBe(200); };
      expect((await raced.upload(raced.m.participant.cookie)).res.status).toBe(410);
      expect(readdirSync(raced.dir)).toEqual([]);
    });
    test("photo limits: a page reading hundreds of images is counted by seat and apart from the address's count, which the rest of the API keeps", async () => {
      const t = await withMedia(), a = await t.upload(t.m.participant.cookie), ip = "198.51.100.7";
      const get = (path: string) => t.host.fetch(new Request(`${origin}/v1/c/${t.created.id}${path}?ui=2`, { headers: { Origin: origin, Cookie: t.m.participant.cookie, "cf-connecting-ip": ip } }));
      for (let i = 0; i < 600; i++) expect((await get(`/media/${a.id}/thumb`)).status).toBe(200);
      expect((await get(`/media/${a.id}/thumb`)).status).toBe(429);
      // The same address still reads the trip: the images did not use up its 300 a minute.
      expect((await get("")).status).toBe(200);
    });
    test("photo purge: owner purge, terminate and the sweep empty the media directory", async () => {
      for (const how of ["purge", "terminate", "sweep"] as const) {
        const t = await withMedia(), { m } = t, prefix = t.host.digest(t.created.id);
        const a = await t.upload(m.participant.cookie); expect(a.res.status).toBe(201); expect((await t.upload(t.owner)).res.status).toBe(201);
        expect(readdirSync(join(t.dir, prefix))).toHaveLength(4);
        if (how === "purge") expect((await t.request("/purge", "POST", { title: "" }, await stepUp(t.request, t.owner))).status).toBe(200);
        else if (how === "terminate") expect((await t.host.fetch(new Request(origin + `/v1/c/${t.created.id}/terminate`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ id: t.created.id, confirm: true }) }))).status).toBe(200);
        else { now = +new Date(t.seed.spec.lifecycle.purgeAt) + 1000; await t.host.sweep(now); }
        expect(readdirSync(t.dir)).toEqual([]);
        expect((await t.host.store.get(prefix))!.payload).toBeNull();
        if (how !== "sweep") expect((await t.image(t.owner, a.id)).status).toBe(410);
      }
    });
    test("photo purge: a sweep whose media removal fails leaves the trip for the next sweep", async () => {
      let failing = true;
      const t = await withMedia(real => ({ put: (p, n, b) => real.put(p, n, b), get: (p, n) => real.get(p, n), remove: (p, n) => real.remove(p, n), removeAll: p => failing ? Promise.reject(new Error("down")) : real.removeAll(p) }));
      const prefix = t.host.digest(t.created.id), lines: string[] = []; t.host.log = l => lines.push(l.reason);
      expect((await t.upload(t.m.participant.cookie)).res.status).toBe(201);
      now = +new Date(t.seed.spec.lifecycle.purgeAt) + 1000; await t.host.sweep(now);
      expect((await t.host.store.get(prefix))!.payload).not.toBeNull(); expect(readdirSync(join(t.dir, prefix))).toHaveLength(2); expect(lines).toContain("sweep:media");
      failing = false; await t.host.sweep(now);
      expect((await t.host.store.get(prefix))!.payload).toBeNull(); expect(readdirSync(t.dir)).toEqual([]);
    });
  });
});



// A sealed trip whose owner seat holds the trip key, and members given it by an invite link (#1072), with the
// browsers' own functions. The seat keys stay in the test, as in the browsers.
type Keyed = { cookie: string; id: string; grant: string; seat: SeatKeys; pub: { x25519: string; ed25519: string } };
async function keyedTrip(env: { MEDIA?: MediaStore; CAPSULE_PHOTOS?: string } = {}) {
  const t = await setup(undefined, env), cookie = await stepUp(t.request, await t.login(t.created.url));
  const seat = await newSeatKeys(), pub = await seatPublic(seat), trip = await newTripKey(), wrap = await wrapTripKey(trip, pub.x25519, t.created.id, 1);
  expect((await t.request("/keys", "PATCH", { type: "seat", ...pub, ephemeral: wrap.ephemeral, generation: 1, wrapped: wrap.wrapped }, cookie)).status).toBe(200);
  const read = async (c: string) => (await (await t.request("", "GET", undefined, c)).json()) as any;
  const view = await read(cookie);
  expect((await t.request("/seal", "POST", { generation: 1, ...await sealTrip(trip, t.created.id, 1, { spec: view.spec, document: view.document }), ...await moveNames(t, trip, cookie), confirm: true }, cookie, view.document.revision)).status).toBe(200);
  const owner: Keyed = { cookie, id: view.self.id, grant: t.created.grantId, seat, pub };
  // A member's seat, with no key yet. A sealed trip's invite carries the id the browser chose.
  const join = async (body: object = {}) => {
    const r = await t.request("/grants", "POST", { role: "participant", id: crypto.randomUUID().replaceAll("-", ""), expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true, ...body }, owner.cookie);
    expect(r.status).toBe(201); const g = await r.json(), c = await t.login(g.url);
    return { cookie: c, id: ((await read(c)).self?.id ?? "") as string, grant: g.grantId as string };  // no id for a seat awaiting approval
  };
  // The key taken by a seat waiting, by an invite link the owner issued (`key` of `generation`), and the two edges between it and `giver`.
  const hand = async (giver: Keyed, to: { cookie: string; id: string; grant: string }, key = trip, generation = 1): Promise<Keyed> => {
    const o = (await read(owner.cookie)).seatKey, who = { seat: owner.id, x25519: o.x25519, ed25519: o.ed25519 }, linkSecret = newLinkSecret();
    const g = await (await t.request("/grants", "POST", { role: "participant", id: crypto.randomUUID().replaceAll("-", ""), expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true, linkKey: { generation, wrapped: await sealLinkKey(key, linkSecret, t.created.id, generation, who), owner: who } }, owner.cookie)).json();
    const ms = await newSeatKeys(), mp = await seatPublic(ms), secret = new URLSearchParams(new URL(g.url).hash.slice(1)).get("k")!;
    expect((await t.request("/keys", "PATCH", { type: "seat-link", secret, ...mp, ...await wrapTripKey(key, mp.x25519, t.created.id, generation), generation }, to.cookie)).status).toBe(200);
    expect((await t.request("/keys", "PATCH", { type: "edge", seat: to.id, signature: await signEdge(giver.seat.ed25519.privateKey, { seat: to.id, ...mp }, t.created.id) }, giver.cookie)).status).toBe(200);
    expect((await t.request("/keys", "PATCH", { type: "edge", seat: giver.id, signature: await signEdge(ms.ed25519.privateKey, { seat: giver.id, ...giver.pub }, t.created.id) }, to.cookie)).status).toBe(200);
    return { ...to, seat: ms, pub: mp };
  };
  const stored = () => JSON.parse((t.db.db.query("SELECT payload FROM trip_capsules WHERE payload IS NOT NULL").get() as { payload: string }).payload);
  return { ...t, trip, owner, read, join, hand, stored };
}

describe("rekey marks", () => {
  const mark = async (t: Awaited<ReturnType<typeof keyedTrip>>, cookie: string) => (await t.read(cookie)).rekey;
  test("替える: after a key holder's revocation, its invite's rotation or revocation, the owner is told to replace the key; others are not", async () => {
    for (const how of ["member", "rotate", "revoke"] as const) {
      const t = await keyedTrip(), a = await t.hand(t.owner, await t.join()), b = await t.hand(t.owner, await t.join());
      expect(await mark(t, t.owner.cookie)).toBeNull();
      const r = how === "member" ? await t.request("/revoke", "POST", { member: b.id, confirm: true }, t.owner.cookie)
        : how === "revoke" ? await t.request("/revoke", "POST", { id: b.grant, confirm: true }, t.owner.cookie)
        : await t.request("/grants", "POST", { role: "participant", id: crypto.randomUUID().replaceAll("-", ""), expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true, rotate: b.grant }, t.owner.cookie);
      expect(r.status).toBe(how === "rotate" ? 201 : 200);
      expect(await mark(t, t.owner.cookie)).toBe("auto");
      expect(await mark(t, a.cookie)).toBeNull();
      expect(t.stored().departed).toEqual([{ seat: b.id, at: now, why: how === "member" ? "revoke" : "rotate" }]);
    }
  });
  test("替えない: an unredeemed invite revoked, sharing ended, a seat without the key revoked: nothing is recorded", async () => {
    const t = await keyedTrip(), keyless = await t.join(), pending = await t.join({ approval: "owner" });
    await t.hand(t.owner, await t.join());
    const unredeemed = await (await t.request("/grants", "POST", { role: "participant", id: crypto.randomUUID().replaceAll("-", ""), expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, t.owner.cookie)).json();
    expect((await t.request("/revoke", "POST", { id: unredeemed.grantId, confirm: true }, t.owner.cookie)).status).toBe(200);
    expect((await t.request("/revoke", "POST", { member: keyless.id, confirm: true }, t.owner.cookie)).status).toBe(200);
    expect((await t.request("/revoke", "POST", { id: pending.grant, confirm: true }, t.owner.cookie)).status).toBe(200);
    expect(await mark(t, t.owner.cookie)).toBeNull();
    const view = await t.read(t.owner.cookie);
    expect((await t.request("/freeze", "POST", { confirm: true }, t.owner.cookie, view.document.revision)).status).toBe(200);
    expect(await mark(t, t.owner.cookie)).toBeNull(); expect(t.stored().departed).toBeUndefined();
  });
  test("期限: a key holder whose invite ends before the trip's deletion is recorded when the owner next opens it; one lasting to the deletion is not", async () => {
    const t = await keyedTrip(), purge = +new Date(t.seed.spec.lifecycle.purgeAt), ends = now + 10 * 86400000;
    const short = await t.hand(t.owner, await t.join({ expiresAt: new Date(ends).toISOString() })), long = await t.hand(t.owner, await t.join());
    now = ends - 1; expect(await mark(t, t.owner.cookie)).toBeNull();
    now = ends + 1; expect(await mark(t, t.owner.cookie)).toBe("auto");
    expect(t.stored().departed).toEqual([{ seat: short.id, at: ends + 1, why: "expired" }]);
    expect(t.stored().sessions.some((s: { id: string }) => s.id === short.id)).toBe(false);
    // The seat lasting to the deletion is still there just before it; the owner reads at least once a month to stay in.
    const t2 = await keyedTrip(), kept = await t2.hand(t2.owner, await t2.join());
    for (now += 20 * 86400000; now < purge - 1; now = Math.min(now + 20 * 86400000, purge - 1)) expect(await mark(t2, t2.owner.cookie)).toBeNull();
    expect(await mark(t2, t2.owner.cookie)).toBeNull(); expect(t2.stored().departed).toBeUndefined();
    expect(t2.stored().sessions.some((s: { id: string }) => s.id === kept.id)).toBe(true);
    expect(long.id).toBeString();
  });
  test("owner: after the owner invite's rotation or /recover the new owner is asked, even before it holds the key; keep clears it", async () => {
    for (const how of ["rotate", "recover"] as const) {
      const t = await keyedTrip(), a = await t.hand(t.owner, await t.join());
      const r = how === "rotate"
        ? await t.request("/grants", "POST", { role: "owner", id: crypto.randomUUID().replaceAll("-", ""), expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true, rotate: t.owner.grant }, t.owner.cookie)
        : await t.request("/recover", "POST", { confirm: true });
      expect(r.status).toBe(201);
      const next = await t.login((await r.json()).url);
      expect(await mark(t, next)).toBe("ask");
      expect(t.stored().departed).toEqual([{ seat: t.owner.id, at: now, why: "owner" }]);
      expect((await t.request("/keys", "PATCH", { type: "keep" }, a.cookie)).status).toBe(403);
      expect((await t.request("/keys", "PATCH", { type: "keep" }, next)).status).toBe(428);
      expect((await t.request("/keys", "PATCH", { type: "keep" }, await stepUp(t.request, next))).status).toBe(200);
      expect(await mark(t, next)).toBeNull(); expect(t.stored().departed).toBeUndefined();
    }
    // Keeping leaves a member's departure to be replaced.
    const t = await keyedTrip(), b = await t.hand(t.owner, await t.join()); await t.hand(t.owner, await t.join());
    expect((await t.request("/revoke", "POST", { member: b.id, confirm: true }, t.owner.cookie)).status).toBe(200);
    const r = await t.request("/grants", "POST", { role: "owner", id: crypto.randomUUID().replaceAll("-", ""), expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true, rotate: t.owner.grant }, t.owner.cookie);
    const next = await stepUp(t.request, await t.login((await r.json()).url));
    expect(await mark(t, next)).toBe("auto");
    expect((await t.request("/keys", "PATCH", { type: "keep" }, next)).status).toBe(200);
    expect(await mark(t, next)).toBe("auto"); expect(t.stored().departed.map((d: { why: string }) => d.why)).toEqual(["revoke"]);
  });
  test("最後の鍵: the owner invite is not rotated while no other seat holds the key", async () => {
    const t = await keyedTrip(), a = await t.join(); await t.join();
    const rotate = () => t.request("/grants", "POST", { role: "owner", id: crypto.randomUUID().replaceAll("-", ""), expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true, rotate: t.owner.grant }, t.owner.cookie);
    const refused = await rotate();
    expect(refused.status).toBe(409); expect((await refused.json()).error).toBe("鍵を持つメンバーが他にいないため、交換すると旅程をだれも読めなくなります。先に別の端末かメンバーに鍵を渡してください");
    expect(t.stored().grants.find((g: { id: string }) => g.id === t.owner.grant).revoked).toBeNull();
    await t.hand(t.owner, a);
    expect((await rotate()).status).toBe(201);
  });
});

describe("rekey", () => {
  type K = Awaited<ReturnType<typeof keyedTrip>>;
  const during = +new Date("2026-09-25T01:00:00Z");
  const generations = (v: unknown) => new Set([...JSON.stringify(v).matchAll(/v1\.(\d+)\./g)].map(m => Number(m[1])));
  // The body the owner's browser sends (src/client.ts rekeyTrip): the trip read as it stands, sealed again under a new key, wrapped
  // to `to` with the owner seat's signature.
  async function rekey(t: K, by: Keyed, to: Keyed[], generation?: number) {
    const view = await t.read(by.cookie), grants = await (await t.request("/grants", "GET", undefined, by.cookie)).json();
    const old = await unwrapTripKey(view.seatKey.wrapped, view.seatKey.ephemeral, by.seat.x25519.privateKey, t.created.id, view.sealed.generation, true);
    const key = await newTripKey(), gen = generation ?? view.sealed.generation + 1;
    const sealed = await resealAll(old, key, t.created.id, gen, { spec: view.spec, document: view.document, footprints: view.footprints.map((p: any) => ({ id: p.id, point: p.point, by: p.by })), media: view.media, members: grants.flatMap((g: any) => g.members).map((m: any) => ({ id: m.id, label: m.label })), grants: grants.map((g: any) => ({ id: g.id, label: g.label })) });
    const seats = await Promise.all(to.map(async s => { const w = await wrapTripKey(key, s.pub.x25519, t.created.id, gen); return { seat: s.id, ...w, signature: await signRekey(by.seat.ed25519.privateKey, { capsuleId: t.created.id, generation: gen, seat: s.id, x25519: s.pub.x25519, ...w }) }; }));
    const body = { generation: gen, ...sealed, seats, confirm: true };
    return { key, old, gen, body, send: (over: object = {}, cookie = by.cookie) => t.request("/rekey", "POST", { ...body, ...over }, cookie, view.document.revision) };
  }
  const opens = async (t: K, m: Keyed, generation: number) => {
    const v = await t.read(m.cookie), key = await unwrapTripKey(v.seatKey.wrapped, v.seatKey.ephemeral, m.seat.x25519.privateKey, t.created.id, generation);
    return { key, trip: await openTrip(key, t.created.id, v), view: v };
  };
  describe("key-only links", () => {
    // A key-only link made by `by` (a seat holding the key), as the screen makes it.
    const drop = async (t: Awaited<ReturnType<typeof keyedTrip>>, by: Keyed, key = t.trip, generation = 1) => {
      const linkSecret = newLinkSecret(), self = { seat: by.id, ...by.pub };
      const r = await t.request("/keys", "PATCH", { type: "drop", linkKey: { generation, wrapped: await sealLinkKey(key, linkSecret, t.created.id, generation, self), owner: self } }, by.cookie);
      return { r, linkSecret, secret: r.status === 200 ? (await r.json()).secret as string : "" };
    };
    const takeBy = async (t: Awaited<ReturnType<typeof keyedTrip>>, cookie: string, d: { secret: string; linkSecret: string }) => {
      const got = await t.request("/keys", "PATCH", { type: "link", secret: d.secret }, cookie); if (got.status !== 200) return got.status;
      const l = (await got.json()).linkKey, trip = await openLinkKey(l.wrapped, d.linkSecret, t.created.id, l.generation, l.owner), seat = await newSeatKeys(), pub = await seatPublic(seat);
      return (await t.request("/keys", "PATCH", { type: "seat-link", secret: d.secret, ...pub, ...await wrapTripKey(trip, pub.x25519, t.created.id, l.generation), generation: l.generation }, cookie)).status;
    };
    test("a participant holding the key makes one, and a seat without the key takes the key by it", async () => {
      const t = await keyedTrip(), a = await t.hand(t.owner, await t.join()), b = await t.join(), d = await drop(t, a);
      expect(d.r.status).toBe(200); expect(t.stored().drops).toHaveLength(1); expect(JSON.stringify(t.stored().drops)).not.toContain(d.secret);
      expect(await takeBy(t, b.cookie, d)).toBe(200);
      expect((await t.read(b.cookie)).seatKey.linked).toBe(true);
    });
    test("a seat without the key makes none, and one naming another seat is refused", async () => {
      const t = await keyedTrip(), a = await t.hand(t.owner, await t.join()), b = await t.join();
      expect((await drop(t, { ...b, seat: a.seat, pub: a.pub })).r.status).toBe(403);
      const linkSecret = newLinkSecret(), other = { seat: t.owner.id, ...t.owner.pub };
      expect((await t.request("/keys", "PATCH", { type: "drop", linkKey: { generation: 1, wrapped: await sealLinkKey(t.trip, linkSecret, t.created.id, 1, other), owner: other } }, a.cookie)).status).toBe(400);
    });
    test("a browser without a seat is not seated by one", async () => {
      const t = await keyedTrip(), d = await drop(t, t.owner), before = t.stored().sessions.length;
      expect((await t.request("/sessions", "POST", { secret: d.secret })).status).toBe(409);
      expect(t.stored().sessions.length).toBe(before);
    });
    test("replacing the key drops them", async () => {
      const t = await keyedTrip(), a = await t.hand(t.owner, await t.join()), b = await t.hand(t.owner, await t.join()), c = await t.join(), d = await drop(t, t.owner);
      expect((await t.request("/revoke", "POST", { member: b.id, confirm: true }, t.owner.cookie)).status).toBe(200);
      expect((await (await rekey(t, t.owner, [t.owner, a])).send()).status).toBe(200);
      expect(t.stored().drops).toBeUndefined(); expect(await takeBy(t, c.cookie, d)).toBe(409);
    });
    test("an owner seat left out of a replaced key takes it again by one, with its passkey checked", async () => {
      const t = await keyedTrip(), a = await t.hand(t.owner, await t.join());
      // As another owner seat would leave this one out: the trip is of generation 2 and only A's wrap is of it.
      const c = t.stored(); c.sealed = { generation: 2 }; c.sessions.find((x: any) => x.id === a.id).seatKey.generation = 2;
      t.db.db.run("UPDATE trip_capsules SET payload = ? WHERE payload IS NOT NULL", [JSON.stringify(c)]);
      const key = await newTripKey(), linkSecret = newLinkSecret(), named = { seat: a.id, ...a.pub };
      const made = await t.request("/keys", "PATCH", { type: "drop", linkKey: { generation: 2, wrapped: await sealLinkKey(key, linkSecret, t.created.id, 2, named), owner: named } }, a.cookie);
      expect(made.status).toBe(200); const secret = (await made.json()).secret as string;
      const seat = await newSeatKeys(), pub = await seatPublic(seat), body = { type: "seat-link", secret, ...pub, ...await wrapTripKey(key, pub.x25519, t.created.id, 2), generation: 2 };
      now += 6 * 60000;
      expect((await t.request("/keys", "PATCH", body, t.owner.cookie)).status).toBe(428);
      await stepUp(t.request, t.owner.cookie);
      expect((await t.request("/keys", "PATCH", body, t.owner.cookie)).status).toBe(200);
      expect((await t.read(t.owner.cookie)).seatKey.generation).toBe(2); now -= 6 * 60000;
    });
    test("an owner seat given again by /recover reads, by one made by an editor holding the key", async () => {
      const t = await keyedTrip(), editor = await t.hand(t.owner, await t.join({ role: "editor" }));
      const recovered = await (await t.request("/recover", "POST", { confirm: true })).json(), next = await t.login(recovered.url);
      const d = await drop(t, editor); expect(d.r.status).toBe(200);
      expect(await takeBy(t, next, d)).toBe(200);
      expect((await t.read(next)).seatKey.generation).toBe(1);
    });
  });
  test("a seat holding what the code handoff left is read as before, and the leftover is never sent", async () => {
    const t = await keyedTrip(), a = await t.join(), c = t.stored();
    c.sessions.find((x: any) => x.id === a.id).handoff = { attempt: "a".repeat(32), commitment: "A".repeat(43) };
    t.db.db.run("UPDATE trip_capsules SET payload = ? WHERE payload IS NOT NULL", [JSON.stringify(c)]);
    for (const cookie of [a.cookie, t.owner.cookie]) { const r = await t.request("", "GET", undefined, cookie); expect(r.status).toBe(200); expect(await r.text()).not.toContain("A".repeat(43)); }
    expect(JSON.stringify(await (await t.request("/grants", "GET", undefined, t.owner.cookie)).json())).not.toContain("A".repeat(43));
    for (const op of [{ type: "wait", commitment: "A".repeat(43) }, { type: "abandon", attempt: "a".repeat(32) }]) expect((await t.request("/keys", "PATCH", op, a.cookie)).status).toBe(400);
  });
  test("替える drops the invites' link keys: a link left unused holds the old key", async () => {
    const t = await keyedTrip(), a = await t.hand(t.owner, await t.join()), b = await t.hand(t.owner, await t.join()), link = newLinkSecret(), who = { seat: t.owner.id, ...t.owner.pub };
    const old = await unwrapTripKey((await t.read(t.owner.cookie)).seatKey.wrapped, (await t.read(t.owner.cookie)).seatKey.ephemeral, t.owner.seat.x25519.privateKey, t.created.id, 1, true);
    const issued = await (await t.request("/grants", "POST", { role: "participant", id: crypto.randomUUID().replaceAll("-", ""), expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true, linkKey: { generation: 1, wrapped: await sealLinkKey(old, link, t.created.id, 1, who), owner: who } }, t.owner.cookie)).json();
    const secret = new URLSearchParams(new URL(issued.url).hash.slice(1)).get("k")!;
    expect((await t.request("/keys", "PATCH", { type: "link", secret }, b.cookie)).status).toBe(200);
    expect((await t.request("/revoke", "POST", { member: b.id, confirm: true }, t.owner.cookie)).status).toBe(200);
    expect((await (await rekey(t, t.owner, [t.owner, a])).send()).status).toBe(200);
    expect(t.stored().grants.some((g: any) => g.linkKey)).toBe(false);
    expect((await t.request("/keys", "PATCH", { type: "link", secret }, a.cookie)).status).toBe(409);
  });
  test("grants list keyed: 替える takes the key off a link left out, and a seat left out waits", async () => {
    const t = await keyedTrip(), a = await t.hand(t.owner, await t.join()), b = await t.hand(t.owner, await t.join()), who = { seat: t.owner.id, ...t.owner.pub };
    const issued = await (await t.request("/grants", "POST", { role: "participant", id: crypto.randomUUID().replaceAll("-", ""), expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true, linkKey: { generation: 1, wrapped: await sealLinkKey(t.trip, newLinkSecret(), t.created.id, 1, who), owner: who } }, t.owner.cookie)).json();
    expect((await (await rekey(t, t.owner, [t.owner, a])).send()).status).toBe(200);
    const list = await (await t.request("/grants", "GET", undefined, t.owner.cookie)).json() as any[], seat = (id: string) => list.flatMap(g => g.members).find((m: any) => m.id === id);
    expect(list.find(g => g.id === issued.grantId).carriesKey).toBe(false);
    expect([seat(t.owner.id).keyed, seat(a.id).keyed, seat(b.id).keyed]).toEqual([true, true, false]);
  });
  test("替える: a seat that took its key by a link is wrapped to and told apart, and a link issued just now is wrapped anew", async () => {
    const t = await keyedTrip(), left = await t.hand(t.owner, await t.join()), who = { seat: t.owner.id, ...t.owner.pub }, m = await t.join(), first = newLinkSecret(), next = newLinkSecret();
    const v = await t.read(t.owner.cookie), old = await unwrapTripKey(v.seatKey.wrapped, v.seatKey.ephemeral, t.owner.seat.x25519.privateKey, t.created.id, 1, true);
    const issued = await (await t.request("/grants", "POST", { role: "participant", id: crypto.randomUUID().replaceAll("-", ""), expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true, linkKey: { generation: 1, wrapped: await sealLinkKey(old, first, t.created.id, 1, who), owner: who } }, t.owner.cookie)).json();
    const secret = new URLSearchParams(new URL(issued.url).hash.slice(1)).get("k")!, seat = await newSeatKeys(), pub = await seatPublic(seat);
    expect((await t.request("/keys", "PATCH", { type: "seat-link", secret, ...pub, ...await wrapTripKey(old, pub.x25519, t.created.id, 1), generation: 1 }, m.cookie)).status).toBe(200);
    const member: Keyed = { ...m, seat, pub };
    expect((await t.request("/revoke", "POST", { member: left.id, confirm: true }, t.owner.cookie)).status).toBe(200);
    const r = await rekey(t, t.owner, [t.owner, member]);
    expect((await r.send({ links: [{ grant: issued.grantId, key: { generation: 2, wrapped: "v1." + "A".repeat(100), owner: { ...who, seat: member.id } } }] })).status).toBe(400);
    expect((await r.send({ links: [{ grant: "nope", key: { generation: 2, wrapped: await sealLinkKey(r.key, next, t.created.id, 2, who), owner: who } }] })).status).toBe(400);
    expect((await r.send({ links: [{ grant: issued.grantId, key: { generation: 2, wrapped: await sealLinkKey(r.key, next, t.created.id, 2, who), owner: who } }] })).status).toBe(200);
    expect(t.stored().grants.find((g: any) => g.id === issued.grantId).linkKey.generation).toBe(2);
    expect((await opens(t, member, 2)).trip!.spec.title).toBe("テスト旅行");
    expect((await t.read(t.owner.cookie)).seats.find((s: any) => s.id === member.id).linked).toBe(true);
    // A new pair (a passkey registered later) keeps the mark: the next replacing still wraps to the seat.
    const again = await newSeatKeys(), againPub = await seatPublic(again);
    await stepUp(t.request, member.cookie);
    expect((await t.request("/keys", "PATCH", { type: "seat", ...againPub, ...await wrapTripKey(await unwrapTripKey((await t.read(member.cookie)).seatKey.wrapped, (await t.read(member.cookie)).seatKey.ephemeral, seat.x25519.privateKey, t.created.id, 2, true), againPub.x25519, t.created.id, 2), generation: 2, secret: await wrapSeatSecret(again, crypto.getRandomValues(new Uint8Array(32)), t.created.id) }, member.cookie)).status).toBe(200);
    expect(t.stored().sessions.find((s: any) => s.id === member.id).seatKey.linked).toBe(true);
  });
  test("替える: the owner seals the trip again under the next generation and wraps it to the seats that remain", async () => {
    const t = await keyedTrip(), a = await t.hand(t.owner, await t.join()), b = await t.hand(t.owner, await t.join());
    expect((await t.request("/revoke", "POST", { member: b.id, confirm: true }, t.owner.cookie)).status).toBe(200);
    const r = await rekey(t, t.owner, [t.owner, a]), sent = await r.send();
    expect(sent.status).toBe(200);
    const kept = t.stored();
    expect(kept.sealed).toEqual({ generation: 2 }); expect(kept.departed).toBeUndefined(); expect(kept.previous).toBeUndefined();
    expect(generations({ spec: kept.spec, document: kept.document, labels: [kept.sessions.map((s: any) => s.label), kept.grants.map((g: any) => g.label)] })).toEqual(new Set([2]));
    expect(kept.sessions.find((s: any) => s.id === a.id).seatKey).toMatchObject({ generation: 2, rekey: { seat: t.owner.id } });
    // A reads it with the new wrap, takes the generation as the owner's, and B's key opens none of it.
    const opened = await opens(t, a, 2);
    expect(opened.trip!.spec.title).toBe("テスト旅行");
    expect(await acceptRekey({ self: { id: a.id, ed25519: a.pub.ed25519 }, known: 1, capsuleId: t.created.id, seats: opened.view.seats, seatKey: opened.view.seatKey })).toBe(true);
    expect(await openTrip(r.old, t.created.id, opened.view)).toBeNull();
    expect((await t.read(t.owner.cookie)).rekey).toBeNull();
  });
  test("断る: only the owner holding the present generation replaces it, with the next generation, the records as they are, to seats of this trip", async () => {
    now = during;
    const t = await keyedTrip(), a = await t.hand(t.owner, await t.join());
    const id = crypto.randomUUID().replaceAll("-", "");
    expect((await t.request("/footprints", "PATCH", { type: "add", id, point: await sealPoint(t.trip, t.created.id, 1, id, { lat: 35, lng: 139, accuracy: 10 }), by: await sealName(t.trip, t.created.id, 1, "footprint", id, "足あとの人") }, a.cookie)).status).toBe(200);
    const r = await rekey(t, t.owner, [t.owner, a]), error = async (res: Response) => [res.status, (await res.json()).error];
    expect((await r.send({}, await stepUp(t.request, a.cookie))).status).toBe(403);
    expect(await error(await r.send({ generation: 3 }))).toEqual([400, "鍵の世代を確認してください"]);
    const mixed = structuredClone(r.body.document); mixed.notes = await sealField(r.old, t.created.id, 1, "notes", "notes", "body", "古い世代");
    expect(await error(await r.send({ document: mixed }))).toEqual([400, "鍵の世代を確認してください"]);
    expect(await error(await r.send({ footprints: [] }))).toEqual([409, "旅行が変わりました。開き直してください"]);
    expect(await error(await r.send({ members: r.body.members.slice(1) }))).toEqual([409, "旅行が変わりました。開き直してください"]);
    // A footprint's name goes as ciphertext only: the host gives none of its own.
    expect((await r.send({ footprints: r.body.footprints.map(p => ({ ...p, by: "足あとの人" })) })).status).toBe(400);
    const stranger = await seatPublic(await newSeatKeys()), w = await wrapTripKey(r.key, stranger.x25519, t.created.id, 2);
    expect(await error(await r.send({ seats: [...r.body.seats, { seat: "no-such-seat", ...w, signature: r.body.seats[0]!.signature }] }))).toEqual([400, "包む席を確認してください"]);
    expect(await error(await r.send({ seats: r.body.seats.filter(x => x.seat !== t.owner.id) }))).toEqual([400, "包む席を確認してください"]);
    expect(t.stored().sealed).toEqual({ generation: 1 });
    // An owner seat without the key (the new owner after the owner invite's rotation) cannot replace it.
    const g = await (await t.request("/grants", "POST", { role: "owner", id: crypto.randomUUID().replaceAll("-", ""), expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true, rotate: t.owner.grant }, t.owner.cookie)).json();
    const next = await stepUp(t.request, await t.login(g.url));
    expect(await error(await t.request("/rekey", "POST", r.body, next, (await t.read(next)).document.revision))).toEqual([409, "旅行の鍵がありません"]);
  });
  test("写真: a photo's key, location and caption are sealed again with the trip; its images stay as they are and open under the new key", async () => {
    now = during;
    const dir = mkdtempSync(join(tmpdir(), "capsule-host.media.")); const media = new LocalMediaStore(dir);
    try {
      const t = await keyedTrip({ MEDIA: media, CAPSULE_PHOTOS: "1" }), a = await t.hand(t.owner, await t.join());
      const id = crypto.randomUUID().replaceAll("-", ""), seal = (key: CryptoKey, gen: number, field: string, plain: string) => sealField(key, t.created.id, gen, "photo", id, field, plain);
      const shown = Buffer.alloc(300, 9).toString("base64");
      expect((await t.request("/media", "POST", { id, images: { display: shown, thumb: shown }, width: 10, height: 10, thumb: { width: 10, height: 10 }, key: await seal(t.trip, 1, "key", "photo-key"), location: await seal(t.trip, 1, "location", "here"), caption: await seal(t.trip, 1, "caption", "朝") }, a.cookie)).status).toBe(201);
      const r = await rekey(t, t.owner, [t.owner, a]);
      expect(r.body.media).toEqual([{ id, key: expect.stringMatching(/^v1\.2\./), location: expect.stringMatching(/^v1\.2\./), caption: expect.stringMatching(/^v1\.2\./) }]);
      // A photo the host holds that the body leaves out, or a caption it drops, is not the trip as it stands.
      const refused = async (over: object) => (await r.send(over)).status;
      expect(await refused({ media: [] })).toBe(409); expect(await refused({ media: [{ ...r.body.media[0]!, caption: undefined }] })).toBe(409);
      // A key still of the old generation is refused as every ciphertext of one is.
      expect(await refused({ media: [{ ...r.body.media[0]!, key: await seal(t.trip, 1, "key", "photo-key") }] })).toBe(400);
      expect((await r.send()).status).toBe(200);
      const [kept] = t.stored().media;
      expect(kept).toMatchObject({ id, contributor: a.id, width: 10 }); expect(generations(kept)).toEqual(new Set([2]));
      const opened = await opens(t, a, 2);
      for (const [field, plain] of [["key", "photo-key"], ["location", "here"], ["caption", "朝"]] as const) expect(await openField(opened.key, t.created.id, "photo", id, field, kept[field])).toBe(plain);
      expect(Buffer.from((await media.get(t.host.digest(t.created.id), `${kept.blob}.display`))!).toString("base64")).toBe(shown);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("古い世代の書き込み: once replaced, ciphertext of the previous generation is refused; the next generation's passes", async () => {
    now = during;
    const t = await keyedTrip(), a = await t.hand(t.owner, await t.join()), r = await rekey(t, t.owner, [t.owner, a]);
    expect((await r.send()).status).toBe(200);
    const doc = (await t.read(t.owner.cookie)).document, error = async (res: Response) => [res.status, (await res.json()).error];
    const item = (key: CryptoKey, gen: number) => sealOperation(key, t.created.id, gen, { type: "item", item: { id: "new1", kind: "meal", status: "proposed", title: "昼食", day: doc.items[0].day, revision: 1 }, after: doc.items[0].id }, doc as never);
    expect(await error(await t.request("/document", "PATCH", await item(r.old, 1), t.owner.cookie, doc.revision))).toEqual([409, "旅行の鍵が替わりました。開き直してください"]);
    expect((await t.request("/document", "PATCH", await item(r.key, 2), t.owner.cookie, doc.revision)).status).toBe(200);
    const fp = async (key: CryptoKey, gen: number) => { const id = crypto.randomUUID().replaceAll("-", ""); return { type: "add", id, point: await sealPoint(key, t.created.id, gen, id, { lat: 35, lng: 139, accuracy: 10 }), by: await sealName(key, t.created.id, gen, "footprint", id, "A") }; };
    expect((await t.request("/footprints", "PATCH", await fp(r.old, 1), a.cookie)).status).toBe(409);
    expect((await t.request("/footprints", "PATCH", await fp(r.key, 2), a.cookie)).status).toBe(200);
    expect((await t.request("/members", "PATCH", { id: a.id, label: await sealName(r.old, t.created.id, 1, "member", a.id, "古い名前") }, t.owner.cookie)).status).toBe(409);
    expect((await t.request("/members", "PATCH", { id: a.id, label: await sealName(r.key, t.created.id, 2, "member", a.id, "新しい名前") }, t.owner.cookie)).status).toBe(200);
    const gid = crypto.randomUUID().replaceAll("-", ""), grant = async (key: CryptoKey, gen: number) => t.request("/grants", "POST", { role: "participant", id: gid, label: await sealName(key, t.created.id, gen, "grant", gid, "招待"), expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, t.owner.cookie);
    expect((await grant(r.old, 1)).status).toBe(409);
    expect((await grant(r.key, 2)).status).toBe(201);
    const v = await t.read(t.owner.cookie), spec = { ...v.spec, title: await sealField(r.old, t.created.id, 1, "spec", "spec", "title", "古い題") };
    expect((await t.request("/spec", "PATCH", { spec, confirm: true }, t.owner.cookie, v.document.revision)).status).toBe(409);
  });
  test("lines: an older key: once replaced, the previous generation's ciphertext is refused in put and in was", async () => {
    now = during;
    const t = await keyedTrip(), a = await t.hand(t.owner, await t.join());
    const seal = (key: CryptoKey, gen: number, op: object) => sealOperation(key, t.created.id, gen, op, { suggestions: [] } as never) as Promise<any>;
    const doc = async () => (await t.read(t.owner.cookie)).document as any;
    const send = async (op: object) => t.request("/document", "PATCH", op, t.owner.cookie, (await doc()).revision);
    expect((await send(await seal(t.trip, 1, { type: "budget-lines", put: [{ id: "b1", title: "宿", amount: 1000, description: "" }], remove: [] }))).status).toBe(200);
    const old = await doc(), r = await rekey(t, t.owner, [t.owner, a]);
    expect((await r.send()).status).toBe(200);
    const now2 = await doc(), replaced = [409, { error: "旅行の鍵が替わりました。開き直してください" }];
    for (const [list, id, words] of [["checklist", "c1", { title: "新しい題" }], ["budget", "b1", { title: "新しい宿", amount: 2000, description: "" }]] as const) {
      const row = (v: any) => lineOf(list, v[list].find((x: { id: string }) => x.id === id));
      const older = await seal(r.old, 1, { type: `${list}-lines`, put: [{ id, ...words }, { id: "added", ...words }], remove: [] });
      const newer = await seal(r.key, 2, { type: `${list}-lines`, put: [{ id, ...words }], remove: [] });
      for (const op of [
        { ...older, put: [older.put[1]] },                           // a new line in the older generation
        { ...older, put: [{ ...older.put[0], was: row(now2) }] },    // only `put` is older
        { ...newer, put: [{ ...newer.put[0], was: row(old) }] },     // only `was` is older
        { type: `${list}-lines`, put: [], remove: [{ id, was: row(old) }] },
      ]) {
        const res = await send(op);
        expect([res.status, await res.json()]).toEqual(replaced);
      }
      expect(await doc()).toEqual(now2);
    }
    const title = (await seal(r.key, 2, { type: "checklist-lines", put: [{ id: "c1", title: "今の鍵の題" }], remove: [] })).put[0];
    expect((await send({ type: "checklist-lines", put: [{ ...title, was: lineOf("checklist", now2.checklist[0]) }], remove: [] })).status).toBe(200);
  });
  test("待っている席: a seat the owner could not reach waits again, and takes the present generation by a link", async () => {
    const t = await keyedTrip(), a = await t.hand(t.owner, await t.join()), c = await t.hand(a, await t.join());
    expect((await t.request("/revoke", "POST", { member: a.id, confirm: true }, t.owner.cookie)).status).toBe(200);
    const view = await t.read(t.owner.cookie);
    expect([...await reachableSeats({ id: t.owner.id, ed25519: t.owner.pub.ed25519 }, view.seats, t.created.id)]).toEqual([t.owner.id]);
    const r = await rekey(t, t.owner, [t.owner]);
    expect((await r.send()).status).toBe(200);
    expect((await t.read(t.owner.cookie)).waiting.map((w: any) => w.id)).toEqual([c.id]);
    expect((await t.read(c.cookie)).seatKey.generation).toBe(1);
    const d = await t.join();
    const again = await t.hand(t.owner, c, r.key, 2);
    expect((await opens(t, again, 2)).trip!.spec.title).toBe("テスト旅行");
    expect((await t.read(t.owner.cookie)).waiting.map((x: any) => x.id)).toEqual([d.id]);
  });
  test("作り直し: a pair made again brings `since` and its edges, listed in seats, and the owner still reaches it", async () => {
    const t = await keyedTrip(), a = await t.hand(t.owner, await t.join()), cookie = await stepUp(t.request, a.cookie);
    const v = await t.read(cookie), trip = await unwrapTripKey(v.seatKey.wrapped, v.seatKey.ephemeral, a.seat.x25519.privateKey, t.created.id, 1, true);
    const seat = await newSeatKeys(), pub = await seatPublic(seat), w = await wrapTripKey(trip, pub.x25519, t.created.id, 1);
    const since = await signSuccession(a.seat.ed25519.privateKey, a.pub, { capsuleId: t.created.id, seat: a.id, ...pub });
    const edges = [{ seat: t.owner.id, signature: await signEdge(seat.ed25519.privateKey, { seat: t.owner.id, ...t.owner.pub }, t.created.id) }];
    const body = { type: "seat", ...pub, ephemeral: w.ephemeral, generation: 1, wrapped: w.wrapped, secret: await wrapSeatSecret(seat, crypto.getRandomValues(new Uint8Array(32)), t.created.id), since, edges };
    expect((await t.request("/keys", "PATCH", { ...body, generation: 2 }, cookie)).status).toBe(400);
    expect((await t.request("/keys", "PATCH", body, cookie)).status).toBe(200);
    const seats = (await t.read(t.owner.cookie)).seats;
    expect(seats.find((s: any) => s.id === a.id)).toEqual({ id: a.id, role: "participant", ...pub, edges, since, linked: true });
    expect(JSON.stringify(seats)).not.toContain(w.wrapped);
    // A seat that holds no key is told none of them.
    expect((await t.read((await t.join()).cookie)).seats).toEqual([]);
    expect([...await reachableSeats({ id: t.owner.id, ed25519: t.owner.pub.ed25519 }, seats, t.created.id)].sort()).toEqual([t.owner.id, a.id].sort());
  });
});


// A second kind of capsule, made here and not in src/ (#211): a note one text long, with nothing but a title and a deadline.
// It goes through the host as it is, so the invites, roles, deadline and deletion are the host's, the same as a trip's.
type NoteSpec = { schemaVersion: 1; kind: "test-note"; title: string; lifecycle: { purgeAt: string } };
type NoteDocument = { revision: number; text: string };
const noteSpec = z.object({ schemaVersion: z.literal(1), kind: z.literal("test-note"), title: z.string().min(1).max(160), lifecycle: z.object({ purgeAt: z.string().datetime({ offset: true }) }).strict() }).strict();
const noteDocument = z.object({ revision: z.number().int().min(1), text: z.string().max(4000) }).strict();
const noteKit: DomainKit<NoteSpec, NoteDocument> = {
  kind: "test-note",
  publish(spec, document, now) { try { return noteKit.validate(spec, document, now, false); } catch { return refuse(400, "メモと期限を確認してください"); } },
  validate(spec, document, createdAt, sealed) {
    if (sealed) throw new Error("a note is never sealed");
    const v = { spec: noteSpec.parse(spec), document: noteDocument.parse(document) };
    if (+new Date(v.spec.lifecycle.purgeAt) > createdAt + 180 * 86400000) throw new Error("too far");
    return v;
  },
  stateOf: (spec, forced, now) => now >= +new Date(spec.lifecycle.purgeAt) ? "purged" : forced === "frozen" ? "frozen" : "active",
  accent: () => "#336699",
  refusal: (_, after, now) => +new Date(after.lifecycle.purgeAt) <= now ? "削除期限は今より後にしてください" : undefined,
  exports: { zip: async (_, __, document) => zip({ "note.txt": document.text }), name: () => "note.zip", markdown: (_, d) => d.text, html: (_, d) => `<p>${d.text}</p>` },
  recipe: { text: "メモを書いてください", generate: "メモを書いてください" },
  itemwise: () => false,
  judge: () => ({ ok: false, reason: "not-json" }),
  apply({ document, role }, input) {
    const op = z.object({ type: z.literal("write"), text: z.string().max(4000) }).strict().parse(input);
    if (role === "participant") refuse(403, "書けるのはオーナー・編集者だけです");
    document.text = op.text; document.revision++;
    return {};
  },
};
describe("a second domain kit", () => {
  const purgeAt = "2026-10-16T00:00:00+09:00";
  // A host that has the trip and this kind with no sealed form.
  const make = () => {
    const db = new LocalD1(); dbs.push(db);
    const host = new CloudHost({ KITS: { trip: tripKit, "test-note": noteKit }, DB: db, CAPSULE_HMAC_KEY: key, CAPSULE_ORIGIN: origin }, () => now, async () => "test");
    return { publish: (spec: unknown, document: unknown) => host.fetch(new Request(origin + "/v1/publish", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ spec, document, confirm: true }) })) };
  };
  const note = { spec: { schemaVersion: 1, kind: "test-note", title: "架空のメモ", lifecycle: { purgeAt } }, document: { revision: 1, text: "" } };
  test("a kind with no sealed form is not published, as nothing is used plain; a trip still is", async () => {
    const t = make();
    const refused = await t.publish(note.spec, note.document);
    expect([refused.status, await refused.json()]).toEqual([400, { error: "この種類は、この Host では発行できません" }]);
    expect((await t.publish(testTrip().spec, testTrip().document)).status).toBe(201);
  });
});
describe("plain trips are refused", () => {
  // No trip is used plain (docs/design/trip-e2e.md §5, the third step of handing out): one that is not sealed is its owner's to
  // seal, and nothing else. (The creators' list and /v1/check are as before: "creators" and "what a creator may do".)
  const unsealed = "オーナーがこの旅行を暗号化するまで開けません";
  const error = async (r: Response) => [r.status, (await r.json()).error];
  test("平文の旅行: a trip whose payload is plain after its seat was taken is refused to a member and to the owner's writes", async () => {
    // A trip left plain with members (as one published before the new screen and never sealed): its stored payload put back plain.
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url));
    await t.sealByOwner(owner);
    const participant = await t.login((await (await t.request("/grants", "POST", { role: "participant", label: "p", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json()).url);
    const row = (await t.host.store.get(t.host.digest(t.created.id)))!, c = JSON.parse(row.payload!);
    delete c.sealed; Object.assign(c, { spec: t.seed.spec, document: { ...t.seed.document, revision: c.document.revision } });
    expect(await t.host.store.save(row, JSON.stringify(c), row.purge_at, now)).toBe(true);
    const raw = capsuleAt(t.host, t.created.id), rev = c.document.revision;
    expect(await error(await raw("", "GET", undefined, participant))).toEqual([409, unsealed]);
    for (const [path, method, body] of [["/document", "PATCH", { type: "notes", body: "メモ" }], ["/spec", "PATCH", { spec: t.seed.spec, confirm: true }], ["/footprints", "PATCH", { type: "add", lat: 35.68, lng: 139.76, accuracy: 20 }],
      ["/grants", "POST", { role: "viewer", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }], ["/export", "GET", undefined]] as const)
      expect(await error(await raw(path, method, body, owner, rev))).toEqual([409, unsealed]);
    const view = await (await raw("", "GET", undefined, owner)).json();
    expect([view.sealed, view.mustSeal]).toEqual([null, true]);
    expect(JSON.parse((await t.host.store.get(t.host.digest(t.created.id)))!.payload!).document.notes).toBe(t.seed.document.notes);
  });
  test("初めの暗号化: publish, the owner's seat, the keys, a passkey check and one POST seal; then the trip is written", async () => {
    const t = await setup(), owner = await t.login(t.created.url), raw = capsuleAt(t.host, t.created.id);
    // Before the seal the owner may read the trip and seal it, and not write.
    expect((await (await raw("", "GET", undefined, owner)).json()).mustSeal).toBe(true);
    expect(await error(await raw("/document", "PATCH", { type: "notes", body: "メモ" }, owner))).toEqual([409, unsealed]);
    await t.sealByOwner(owner);
    expect((await t.request("/document", "PATCH", { type: "notes", body: "暗号化した旅行のメモ" }, owner)).status).toBe(200);
    const view = await (await t.request("", "GET", undefined, owner)).json();
    expect([view.sealed, view.mustSeal, view.document.notes]).toEqual([{ generation: 1 }, false, "暗号化した旅行のメモ"]);
  });
  test("作成者と発行: a trip is published as before, plain, for its owner to seal", async () => {
    const t = await setup(), again = await t.publish();
    expect(again.id).not.toBe(t.created.id);
    const stored = JSON.parse((await t.host.store.get(t.host.digest(again.id)))!.payload!);
    expect([stored.sealed, stored.spec.title]).toEqual([undefined, t.seed.spec.title]);
  });
});
test("the host itself knows no domain: it imports none of the trip's modules", () => {
  const source = readFileSync(join(import.meta.dir, "cloud-host.ts"), "utf8");
  for (const module of ["./schema", "./export", "./revise", "./recipe", "./paste", "./validate", "./timing", "./trip-kit"]) expect(source).not.toContain(`from "${module}"`);
});

// A board (src/board-kit.ts): a capsule without dates or places, kept by the same host code as a trip, sealed by its owner's browser.
describe("a board capsule", () => {
  const words = ["テストの出欠", "来られるかどうか", "候補", "出欠", "メモ", "ふりかえり", "会費", "Aさん", "土曜の夜", "日曜", "集合は駅", "楽しかった"];
  const payload = (t: { db: LocalD1 }) => JSON.stringify(t.db.db.query("SELECT payload FROM trip_capsules").all());
  async function board() {
    const t = await setup(undefined, {}, testBoard()), owner = await stepUp(t.request, await t.login(t.created.url)), sealed = await t.sealByOwner(owner);
    // As the host answers, unopened: a request a browser holding the key never sends, and what the host keeps.
    const raw = capsuleAt(t.host, t.created.id);
    const invite = async (role: string) => t.login((await (await t.request("/grants", "POST", { role, label: role, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json()).url);
    return { ...t, owner, sealed, raw, invite };
  }
  test("is published, sealed by its owner's browser and written by role as a trip, the host keeping no plain word", async () => {
    const t = await board(), participant = await t.invite("participant"), viewer = await t.invite("viewer");
    const view = await (await t.request("", "GET", undefined, t.owner)).json();
    expect([view.sealed, view.state, view.spec]).toEqual([{ generation: 1 }, "active", t.seed.spec]);
    const write = (op: object, cookie: string, revision: number) => t.request("/document", "PATCH", op, cookie, revision).then(r => r.status);
    expect(await write({ type: "suggest", author: "B", body: "土曜の夜" }, participant, 1)).toBe(200);
    expect(await write({ type: "check", id: "a", done: true }, participant, 2)).toBe(200);
    expect(await write({ type: "reflect", author: "B", body: "楽しかった" }, participant, 3)).toBe(200);
    expect(await write({ type: "notes", body: "集合は駅" }, participant, 4)).toBe(403);
    expect(await write({ type: "notes", body: "集合は駅" }, t.owner, 4)).toBe(200);
    expect(await write({ type: "suggest", author: "V", body: "日曜" }, viewer, 5)).toBe(403);
    const after = await (await t.request("", "GET", undefined, participant)).json();
    expect(after.document).toMatchObject({ revision: 5, checklist: [{ id: "a", done: true }], notes: "集合は駅", suggestions: [{ author: "B", body: "土曜の夜" }], reflections: [{ body: "楽しかった" }] });
    expect(after.document.suggestions[0]).not.toHaveProperty("promoted");
    const kept = payload(t);
    for (const w of words) expect(kept).not.toContain(w);
    // No items: adding, moving or promoting one is not a board's request, even sealed as a trip's; there is no revise or step back.
    const sid = after.document.suggestions[0].id, cipher = (await (await t.raw("", "GET", undefined, t.owner)).json()).document.notes;
    for (const op of [{ type: "promote", id: sid, day: "2026-09-24", item: { id: "i".repeat(32), sealed: cipher } }, { type: "move", id: "x", before: null }, { type: "item", item: { id: "x", day: "2026-09-24", revision: 1, sealed: cipher } }])
      expect((await t.raw("/document", "PATCH", op, t.owner, 6)).status).toBe(400);
    expect((await t.raw("/undo", "GET", undefined, t.owner)).status).toBe(404);
    expect((await t.raw("/revise", "GET", undefined, t.owner)).status).toBe(404);
    expect((await t.raw("/revise", "POST", { spec: {}, document: {}, confirm: true }, t.owner, 6)).status).toBe(404);
    expect((await t.raw("/seal", "GET", undefined, t.owner)).status).toBe(409);
  });
  test("the owner replaces its key: the board opens with the new key only; ended, it is read-only; at its deadline it is gone (410)", async () => {
    const t = await board(), participant = await t.invite("participant"), id = t.created.id;
    expect((await t.request("/document", "PATCH", { type: "suggest", author: "B", body: "土曜の夜" }, participant)).status).toBe(200);
    const v = await (await t.raw("", "GET", undefined, t.owner)).json(), grants = await (await t.raw("/grants", "GET", undefined, t.owner)).json() as any[], key = await newTripKey();
    const body = await resealAll(t.sealed.trip, key, id, 2, { spec: v.spec, document: v.document, footprints: [], media: v.media, members: grants.flatMap(g => g.members).map((m: any) => ({ id: m.id, label: m.label })), grants: grants.map(g => ({ id: g.id, label: g.label })) });
    const w = await wrapTripKey(key, t.sealed.owner.pub.x25519, id, 2);
    const seats = [{ seat: v.self.id, ...w, signature: await signRekey(t.sealed.owner.seat.ed25519.privateKey, { capsuleId: id, generation: 2, seat: v.self.id, x25519: t.sealed.owner.pub.x25519, ...w }) }];
    // A post's seat or time changed in the new form is refused, as in a trip.
    const moved = structuredClone(body); moved.document.suggestions[0]!.seat = "someone";
    expect((await t.raw("/rekey", "POST", { generation: 2, ...moved, seats, confirm: true }, t.owner, v.document.revision)).status).toBe(400);
    expect((await t.raw("/rekey", "POST", { generation: 2, ...body, seats, confirm: true }, t.owner, v.document.revision)).status).toBe(200);
    const v2 = await (await t.raw("", "GET", undefined, t.owner)).json();
    expect(v2.sealed).toEqual({ generation: 2 });
    expect(await openCapsule(key, id, v2)).toMatchObject({ spec: t.seed.spec, document: { suggestions: [{ body: "土曜の夜" }] }, unreadable: [] });
    expect(await openCapsule(t.sealed.trip, id, v2)).toBeNull();
    for (const w of words) expect(payload(t)).not.toContain(w);
    // Writing goes on under the new generation; the old one is refused.
    const next = sealedRequests(t.raw, id, { trip: key, revisions: 1 }, 2), old = sealedRequests(t.raw, id, t.sealed);
    expect((await old("/document", "PATCH", { type: "suggest", author: "B", body: "日曜" }, participant, v2.document.revision - 1)).status).toBe(409);
    expect((await next("/document", "PATCH", { type: "suggest", author: "B", body: "日曜" }, participant, v2.document.revision - 1)).status).toBe(200);
    // The owner ends the sharing: the other seats go and the board is read-only, then gone at its deadline.
    const r = (await (await t.raw("", "GET", undefined, t.owner)).json()).document.revision;
    expect((await t.raw("/freeze", "POST", { confirm: true }, t.owner, r)).status).toBe(200);
    expect((await t.raw("", "GET", undefined, participant)).status).toBe(401);
    expect((await (await t.raw("", "GET", undefined, t.owner)).json()).state).toBe("frozen");
    expect((await next("/document", "PATCH", { type: "notes", body: "集合は駅" }, t.owner, r - 1)).status).toBe(403);
    now = +new Date(t.seed.spec.lifecycle.purgeAt);
    expect((await t.raw("", "GET", undefined, t.owner)).status).toBe(410);
  });
  test("an invite seats as many as it says; the owner deletes it, after a passkey check, as a trip; a revoked member is shut out", async () => {
    const t = await board(), participant = await t.invite("participant");
    // One seat: the first browser takes it, the next is refused.
    const one = await (await t.request("/grants", "POST", { role: "participant", label: "ひとり", seats: 1, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, t.owner)).json();
    const secret = new URLSearchParams(new URL(one.url).hash.slice(1)).get("k");
    expect((await t.raw("/sessions", "POST", { secret })).status).toBe(200);
    expect((await t.raw("/sessions", "POST", { secret })).status).not.toBe(200);
    const member = (await (await t.raw("/grants", "GET", undefined, t.owner)).json() as any[]).flatMap(g => g.members).find((m: any) => !m.self);
    expect((await t.request("/revoke", "POST", { member: member.id, confirm: true }, t.owner)).status).toBe(200);
    expect((await t.raw("", "GET", undefined, participant)).status).toBe(401);
    // The deletion is an important action: past the passkey check's five minutes it is refused until the owner checks again.
    now += 6 * 60000;
    expect((await t.raw("/purge", "POST", { title: "画面が確かめた題" }, t.owner)).status).toBe(428);
    expect((await t.raw("", "GET", undefined, t.owner)).status).toBe(200);
    await stepUp(t.request, t.owner);
    expect((await t.raw("/purge", "POST", { title: "画面が確かめた題" }, t.owner)).status).toBe(200);
    expect((await t.raw("", "GET", undefined, t.owner)).status).not.toBe(200);
    expect((t.db.db.query("SELECT payload FROM trip_capsules").get() as any).payload).toBeNull();
  });
});

// The owner changes one member's role where it sits: no new invite, no new seat, the same cookie (spec「2.3 Grant（招待）と Session（メンバー）」).
describe("member role", () => {
  const setRole = (t: Awaited<ReturnType<typeof setup>>, by: string, id: string, role: string) => t.request("/members", "PATCH", { id, role, confirm: true }, by);
  const view = async (t: Awaited<ReturnType<typeof setup>>, cookie: string) => (await (await t.request("", "GET", undefined, cookie)).json()) as any;
  // Against the revision as it stands, so that a refusal is the role's and not a stale revision's.
  const patch = async (t: Awaited<ReturnType<typeof setup>>, cookie: string, op: object) => (await t.request("/document", "PATCH", op, cookie, (await view(t, cookie)).document.revision)).status;
  const edit = (t: Awaited<ReturnType<typeof setup>>, cookie: string) => patch(t, cookie, { type: "item", item: testTrip().document.items[0] });
  const grants = async (t: Awaited<ReturnType<typeof setup>>, owner: string) => (await (await t.request("/grants", "GET", undefined, owner)).json()) as any[];
  const start = async () => {
    const t = await setup(), owner = await stepUp(t.request, await t.login(t.created.url)); await t.sealByOwner(owner);
    const invite = await (await t.request("/grants", "POST", { role: "participant", label: "旅行メンバー用", seats: 3, expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json();
    const a = await t.login(invite.url), b = await t.login(invite.url);
    return { t, owner, invite, a, b, aSeat: (await view(t, a)).self.id as string, bSeat: (await view(t, b)).self.id as string };
  };
  test("a participant made an editor edits with the same cookie; the invite, its other member and its free seat stay as they were", async () => {
    const { t, owner, invite, a, b, aSeat } = await start(), before = await grants(t, owner);
    expect([await edit(t, a), await edit(t, b)]).toEqual([403, 403]);
    expect((await setRole(t, owner, aSeat, "editor")).status).toBe(200);
    const after = await grants(t, owner), listed = after.find(g => g.id === invite.grantId);
    expect(after.map(g => [g.id, g.role, g.seats, g.claimed])).toEqual(before.map(g => [g.id, g.role, g.seats, g.claimed]));
    expect(listed.members.map((m: any) => m.role)).toEqual(["editor", "participant"]);
    expect([(await view(t, a)).role, await edit(t, a)]).toEqual(["editor", 200]);
    expect([(await view(t, b)).role, await edit(t, b)]).toEqual(["participant", 403]);
    // The seat still free is the invite's own.
    const c = await t.login(invite.url); expect([(await view(t, c)).role, await edit(t, c)]).toEqual(["participant", 403]);
    // Re-opening the invite in the changed member's browser answers with the role it has now, and takes no seat.
    const again = await t.request("/sessions", "POST", { secret: secretOf(invite.url) }, a);
    expect([again.status, (await again.json()).role]).toEqual([200, "editor"]);
    expect((await grants(t, owner)).find(g => g.id === invite.grantId).claimed).toBe(3);
  });
  test("an editor made a participant, then a viewer, loses what the role had; the viewer invite it handed out stays the owner's to revoke", async () => {
    const { t, owner, a, aSeat } = await start();
    expect((await setRole(t, owner, aSeat, "editor")).status).toBe(200); await stepUp(t.request, a);
    const handed = await t.request("/grants", "POST", { role: "viewer", label: "家族用", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, a); expect(handed.status).toBe(201);
    const viewerInvite = await handed.json();
    expect((await setRole(t, owner, aSeat, "participant")).status).toBe(200);
    // Back at the invite's own role, the member holds none of its own.
    expect(JSON.parse((t.db.db.query("SELECT payload FROM trip_capsules").get() as { payload: string }).payload).sessions.find((s: any) => s.id === aSeat).role).toBeUndefined();
    expect(await edit(t, a)).toBe(403);
    expect((await t.request("/grants", "POST", { role: "viewer", label: "もう 1 本", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, a)).status).toBe(403);
    expect((await t.request("/grants", "GET", undefined, a)).status).toBe(403);
    expect(await patch(t, a, { type: "suggest", author: "参加者", body: "海を見たい" })).toBe(200);
    expect((await grants(t, owner)).find(g => g.id === viewerInvite.grantId)).toMatchObject({ role: "viewer", revoked: null, issuedBy: { id: aSeat } });
    expect((await setRole(t, owner, aSeat, "viewer")).status).toBe(200);
    expect((await view(t, a)).role).toBe("viewer");
    expect(await patch(t, a, { type: "suggest", author: "参加者", body: "山も見たい" })).toBe(403);
    expect((await t.request("/revoke", "POST", { id: viewerInvite.grantId, confirm: true }, owner)).status).toBe(200);
  });
  test("the seat is the same one: its id, name, passkey and own entries stay", async () => {
    const { t, owner, a, aSeat } = await start();
    await withKey(t.request, a);
    expect((await t.request("/private", "PATCH", { type: "put", entry: { id: "p1", kind: "item", day: "2026-09-25", startsAt: "2026-09-25T10:00:00+09:00", title: seal("題"), body: seal("本文") } }, a)).status).toBe(200);
    const pick = async () => { const v = await view(t, a); return { self: v.self, passkey: v.passkey, private: v.private, privateKey: v.privateKey }; }, before = await pick();
    expect(before).toMatchObject({ self: { id: aSeat }, passkey: true, private: [{ id: "p1" }] });
    expect((await setRole(t, owner, aSeat, "editor")).status).toBe(200);
    expect(await pick()).toEqual(before);
  });
  test("a sealed trip's seat keeps its key and reads on; the seats it is told of name its role as it stands", async () => {
    const t = await keyedTrip(), a = await t.hand(t.owner, await t.join()), before = (await t.read(a.cookie)).seatKey;
    expect(before).toBeTruthy();
    expect((await setRole(t, t.owner.cookie, a.id, "editor")).status).toBe(200);
    const after = await t.read(a.cookie);
    expect([after.role, after.seatKey]).toEqual(["editor", before]);
    expect(after.seats.find((s: any) => s.id === a.id).role).toBe("editor");
    expect(await mark(t, t.owner.cookie)).toBeNull();
  });
  const mark = async (t: Awaited<ReturnType<typeof keyedTrip>>, cookie: string) => (await t.read(cookie)).rekey;
  test("only the owner, after a passkey check; never an owner's seat, a seat awaiting approval, or to owner", async () => {
    const { t, owner, a, b, aSeat, bSeat } = await start(), ownerSeat = (await view(t, owner)).self.id;
    expect((await setRole(t, a, bSeat, "editor")).status).toBe(403);
    expect((await setRole(t, a, aSeat, "editor")).status).toBe(403);
    expect((await setRole(t, owner, bSeat, "editor")).status).toBe(200);
    await stepUp(t.request, b);
    expect((await setRole(t, b, aSeat, "editor")).status).toBe(403);
    expect((await setRole(t, b, bSeat, "viewer")).status).toBe(403);
    const v = await (await t.request("/grants", "POST", { role: "viewer", label: "閲覧用", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json(), viewer = await t.login(v.url);
    expect((await setRole(t, viewer, aSeat, "editor")).status).toBe(403);
    expect((await setRole(t, owner, ownerSeat, "editor")).status).toBe(400);
    expect((await setRole(t, owner, aSeat, "owner")).status).toBe(400);
    expect((await setRole(t, owner, aSeat, "participant")).status).toBe(400);  // already that
    expect((await setRole(t, owner, "none", "editor")).status).toBe(404);
    const p = await (await t.request("/grants", "POST", { role: "participant", label: "承認つき", approval: "owner", expiresAt: t.seed.spec.lifecycle.purgeAt, confirm: true }, owner)).json(); await t.login(p.url);
    const waiting = (await grants(t, owner)).find(g => g.id === p.grantId).members[0];
    expect(waiting.pending).toBe(true);
    expect((await setRole(t, owner, waiting.id, "editor")).status).toBe(400);
    // The passkey check lasts five minutes; a name is still the owner's to change without one, a role is not.
    const then = now;
    try {
      now += 6 * 60_000;
      expect((await setRole(t, owner, aSeat, "editor")).status).toBe(428);
      expect((await view(t, a)).role).toBe("participant");
      await stepUp(t.request, owner);
      expect((await setRole(t, owner, aSeat, "editor")).status).toBe(200);
    } finally { now = then; }
  });
  test("the history names who was changed from which role to which, by id in a sealed trip", async () => {
    const { t, owner, invite, aSeat } = await start(), ownerSeat = (await view(t, owner)).self.id;
    expect((await setRole(t, owner, aSeat, "editor")).status).toBe(200);
    const lines = await (await t.request("/history", "GET", undefined, owner)).json() as any[];
    const { at: _at, ...line } = lines[0];
    expect(line).toEqual({ event: "role", role: "editor", from: "participant", grant: invite.grantId, member: aSeat, seat: ownerSeat, device: "不明な端末" });
    // Revoked after, the line names the role the member had, not the invite's.
    expect((await t.request("/revoke", "POST", { member: aSeat, confirm: true }, owner)).status).toBe(200);
    expect((await (await t.request("/history", "GET", undefined, owner)).json())[0]).toMatchObject({ event: "revoke-member", role: "editor", member: aSeat });
  });
  test("a trip stored before members had roles of their own reads as it did, and the screen before this one still renames", async () => {
    const { t, owner, a, b, aSeat } = await start();
    // What is stored is put back as it was kept before this change, whatever is written now: no session holds a role.
    expect((await setRole(t, owner, aSeat, "editor")).status).toBe(200);
    const row = t.db.db.query("SELECT payload FROM trip_capsules").get() as { payload: string }, stored = JSON.parse(row.payload);
    expect(stored.sessions.find((s: any) => s.id === aSeat).role).toBe("editor");
    for (const s of stored.sessions) delete s.role;
    t.db.db.query("UPDATE trip_capsules SET payload = ?").run(JSON.stringify(stored));
    expect([(await view(t, owner)).role, (await view(t, a)).role, await edit(t, a), await edit(t, b)]).toEqual(["owner", "participant", 403, 403]);
    const listed = (await grants(t, owner)).flatMap(g => g.members);
    expect(listed.map((m: any) => m.role).sort()).toEqual(["owner", "participant", "participant"]);
    expect((await t.request("/members", "PATCH", { id: aSeat, label: listed.find((m: any) => m.id === aSeat).label }, owner)).status).toBe(200);
  });
});
