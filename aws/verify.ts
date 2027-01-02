import assert from "node:assert/strict";
import { randomBytes, randomInt } from "node:crypto";
import { invoke } from "./invoke";
import type { DayStats } from "../src/log-stats";
import { latestPerDay } from "../src/stats-report";
import { challengeOf, fakeAuthenticator, handKey, linesScene, refusals, sealedRequests, testTrip, type CapsuleRequest } from "../src/test-fixture";
import { regionsOf } from "../src/mapdata";
import { newLinkSecret, openLinkKey, sealLinkKey, openName, openPoint, sealName, sealPoint, openTrip, openCapsule, resealTrip, sealOperation, sealMove, newSeatKeys, newTripKey, seatPublic, signEdge, unwrapSeatSecret, unwrapTripKey, wrapSeatSecret, wrapTripKey, acceptRekey, openField, sealField, sealPhoto, openPhotoImage, reachableSeats, resealAll, signRekey, type SeatKeys } from "../src/trip-keys";
import { assistSealingKey, newMemoKey, open as openEntryText, openEntry, seal as sealText, sealEntry, unwrapMemoKey, wrapMemoKey, wrappingKey, type SealedEntry } from "../src/private-entries";

// Publishes a disposable fictional capsule through IAM Lambda Invoke, verifies it through CloudFront, then purges it.
// Never prints capability links/cookies. Run from a country listed in the stack's ClaimCountries.
const [origin, functionName, profile, region = "ap-northeast-1"] = process.argv.slice(2);
if (!origin || !functionName || !profile) throw new Error("Usage: bun aws/verify.ts https://DISTRIBUTION.cloudfront.net function profile [region]");
let capsuleId = "", owner = "";
// When this run began, and every secret it handled (an invite's secret, a session cookie's value): the logs are read for
// the requests since, and none of these may be in them (#608). Values are only compared, never printed.
const started = Date.now() - 60000, secrets: string[] = [];
// The second disposable capsule, published to be terminated: if a check fails before that, `finally` terminates it.
let spare = "";
// The third, sealed under its trip key (#691), then the fourth, the plain one moved (#694), and its owner's cookie (for the scene): if a check fails before its purge, `finally` terminates it by id.
let sealedId = "", sealedOwner = "";
// The third's id kept past its purge: after the line, the log check looks for its 403 and 429 (#893).
let sealedTripId = "";
// Owner links not yet redeemed, newest last: if a check fails before the owner seat is taken, `finally` takes it to purge.
const unredeemed: string[] = [];
const title = "AWS動作確認用（自動削除）";
// If-Match is API-only: S3 would evaluate it against the asset's own ETag.
type Request = (path: string, method?: string, body?: unknown, cookie?: string, revision?: number, source?: string) => Promise<Response>;
// The requests the Host refused, printed when the run fails (#1154): an assert names only the status of the request it checks.
const refusedByHost = refusals();
// The new screen marks what it sends to a trip (ui=2, src/client.ts api()); the host asks a request without it to reload.
let request: Request = (path: string, method = "GET", body?: unknown, cookie = owner, revision = 1, source = origin) => refusedByHost.fetch(origin + path + (path.startsWith("/v1/c/") && !path.includes("?") ? "?ui=2" : ""), { method, headers: { Origin: source, "Content-Type": "application/json", ...(path.startsWith("/v1/") ? { "If-Match": `"${revision}"` } : {}), ...(cookie ? { Cookie: cookie } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const api = (action: string) => `/v1/c/${capsuleId}${action}`;
const redeem = (url: string, cookie = "") => { const secret = new URLSearchParams(new URL(url).hash.slice(1)).get("k"); if (secret) secrets.push(secret); return request(api("/sessions"), "POST", { secret }, cookie); };
async function join(url: string) {
  assert.equal(new URL(url).origin, origin);
  const r = await redeem(url); assert.equal(r.status, 200);
  assert.match(r.headers.get("Set-Cookie")!, /HttpOnly; Secure; SameSite=Strict/);
  const cookie = r.headers.get("Set-Cookie")!.split(";")[0]!; secrets.push(cookie.slice(cookie.indexOf("=") + 1)); return cookie;
}
// The owner's important actions need a passkey check in the last five minutes. The ceremony itself is covered by the unit tests
// and verify:ui; here a software authenticator for this origin registers the owner browser's first passkey (which counts as the
// check) or checks with it.
const devices = new Map<string, ReturnType<typeof fakeAuthenticator>>();
async function stepUp() {
  const challenge = await challengeOf(request(api("/passkey/challenge"), "POST", {}, "")), device = devices.get(owner), fresh = fakeAuthenticator({ origin });
  const r = device ? await request(api("/passkey/verify"), "POST", { challenge, id: device.id, ...device.assert(challenge) }) : await request(api("/passkey"), "POST", { challenge, ...fresh.register(challenge) });
  assert.equal(r.status, 200); if (!device) devices.set(owner, fresh);
}
const cliIn = async (where: string, ...args: string[]) => {
  const proc = Bun.spawn(["aws", ...args, "--profile", profile, "--region", where, "--no-cli-pager", "--output", "json"], { stdout: "pipe", stderr: "pipe" });
  const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  // The CLI's stderr names ARNs, so it carries the account id, and this output gets pasted into issues.
  if (code !== 0) throw new Error(`aws ${args.slice(0, 2).join(" ")} に失敗しました（終了コード ${code}。詳細はこのコマンドを手で実行して確認してください）`);
  return JSON.parse(out);
};
const cli = (...args: string[]) => cliIn(region, ...args);
// Every capsule's payload as stored in DynamoDB, joined from its chunks: what an operator with the table's read permission reads.
async function storedRows() {
  const table = await cli("lambda", "get-function-configuration", "--function-name", functionName!, "--query", "Environment.Variables.CAPSULE_TABLE") as string;
  const { Items } = await cli("dynamodb", "scan", "--table-name", table, "--consistent-read", "--filter-expression", "begins_with(sk, :c)", "--expression-attribute-values", '{":c":{"S":"chunk:"}}') as { Items: Array<{ pk: { S: string }; sk: { S: string }; bytes: { B: string } }> };
  const payloads = new Map<string, Array<[number, Buffer]>>();
  for (const i of Items) payloads.set(i.pk.S, [...payloads.get(i.pk.S) ?? [], [Number(i.sk.S.slice("chunk:".length)), Buffer.from(i.bytes.B, "base64")]]);
  return [...payloads].map(([pk, parts]) => [pk, Buffer.concat(parts.sort((x, y) => x[0] - y[0]).map(([, b]) => b)).toString()] as const);
}
const storedPayloads = async () => (await storedRows()).map(([, payload]) => payload);
// What is in the photos' bucket under one trip's prefix (the row's key, which names the trip and so is not printed): the bucket is the
// Lambda's own setting, and only the names are counted. The prefix is read while the trip's row holds its payload.
const photoPrefix = async (capsule: string) => {
  const prefix = (await storedRows()).find(([, payload]) => payload.includes(`"id":"${capsule}"`))?.[0];
  assert.ok(prefix, "the trip's row was not found");
  return prefix!;
};
async function photoObjects(prefix: string) {
  const bucket = await cli("lambda", "get-function-configuration", "--function-name", functionName!, "--query", "Environment.Variables.CAPSULE_MEDIA_BUCKET") as string | null;
  assert.ok(bucket, "the function has no CAPSULE_MEDIA_BUCKET: aws/template.yaml is not deployed");
  return await cli("s3api", "list-objects-v2", "--bucket", bucket!, "--prefix", prefix + "/", "--query", "length(Contents || `[]`)") as number;
}
// The Web Function's own address is read from the stack's output, never passed in: a run that was handed nothing would skip the check
// that the function refuses a caller who bypasses CloudFront (#610). Not printed.
const stackName = await cli("lambda", "get-function", "--function-name", functionName, "--query", 'Tags."aws:cloudformation:stack-name"') as string | null;
if (!stackName) throw new Error("この関数は CloudFormation のスタックに属していません");
const webEndpoint = await cli("cloudformation", "describe-stacks", "--stack-name", stackName, "--query", "Stacks[0].Outputs[?OutputKey=='WebEndpoint'].OutputValue | [0]") as string | null;
if (!webEndpoint) throw new Error("スタック出力 WebEndpoint がありません。aws/template.yaml を配置してください");
const statsFunction = await cli("cloudformation", "describe-stacks", "--stack-name", stackName, "--query", "Stacks[0].Outputs[?OutputKey=='StatsFunctionName'].OutputValue | [0]") as string | null;
if (!statsFunction) throw new Error("スタック出力 StatsFunctionName がありません。aws/template.yaml（集計の関数 Stats）を配置してください");
// Photos are off unless the stack's Photos parameter is 1: then the host says so and refuses; with it on, the photo scenes run.
const photosOn = await cli("lambda", "get-function-configuration", "--function-name", functionName, "--query", "Environment.Variables.CAPSULE_PHOTOS") === "1";
console.log(photosOn ? "Photos: on" : "Photos: off (the default; the photo scenes check only that the host refuses)");
try {
  const page = await request("/"); assert.equal(page.status, 200); assert.match(await page.text(), /app.js/);
  assert.match(page.headers.get("Content-Security-Policy")!, /frame-ancestors 'none'/);
  // The only outside origin the page may reach: Anthropic, for a sealed trip's 「ここで直す」 sent by the browser (#692).
  assert.match(page.headers.get("Content-Security-Policy")!, /(^|; )connect-src 'self' https:\/\/api\.anthropic\.com(;|$)/);
  // A photo is drawn from a blob: URL the page makes from what it opened (#437), and from nowhere else outside the host.
  assert.match(page.headers.get("Content-Security-Policy")!, /(^|; )img-src 'self' data: blob:(;|$)/);
  // CloudFront's page lets the trip use the position (足あと) and keeps the camera and microphone closed, as the host does.
  assert.equal(page.headers.get("Permissions-Policy"), "camera=(), microphone=(), geolocation=(self)");
  for (const path of ["/app.js", "/app.css"]) { const r = await request(path); assert.equal(r.status, 200); assert.ok((await r.text()).length > 1000); }
  // The page script carries its packages' licence notices, as aws/build.ts puts them (#841).
  assert.ok((await (await request("/app.js")).text()).startsWith("/*! app.js carries:\n"), "app.js does not start with its notices");
  // The footprint map's parts and map data come from this origin only; the browser reads the PMTiles a range at a time.
  for (const path of ["/map.js", "/maplibre-worker.mjs", "/map.css"]) { const r = await request(path); assert.equal(r.status, 200, path); assert.ok((await r.text()).length > 1000, path); }
  assert.match((await request("/maplibre-worker.mjs")).headers.get("Content-Type")!, /javascript/);
  // CloudFront compresses the page files (Compress, #569); Bun's fetch would undo it, so read the encoding as sent. index.html
  // is left out: CloudFront compresses only files of 1,000 B or more.
  for (const path of ["/app.js", "/app.css", "/map.js", "/maplibre-worker.mjs", "/map.css"]) {
    const r: Response = await fetch(origin + path, { headers: { "Accept-Encoding": "br, gzip" }, decompress: false }); await r.arrayBuffer();
    assert.equal(r.status, 200, path); assert.match(r.headers.get("Content-Encoding") ?? "", /^(br|gzip)$/, path);
  }
  // The map files are the ones the record lists (bun aws/mapdata.ts, #564): the world first, each the size it was made.
  const record = await request("/map/regions.json"); assert.equal(record.status, 200, "/map/regions.json");
  const regions = regionsOf(await record.json()); assert.match(regions.build, /^\d{8}$/); assert.equal(regions.files[0]!.name, "world");
  for (const { name, bytes } of regions.files) {
    const path = `/map/${name}.pmtiles`;
    // A host that ignored the range would send the whole file (gigabytes): judge the status and range before reading, and stop
    // reading once more than the range has come.
    const r: Response = await fetch(origin + path, { headers: { Range: "bytes=0-1023" } }), reader = r.body!.getReader(), parts: Uint8Array[] = [];
    if (r.status !== 206 || !/^bytes 0-1023\/\d+$/.test(r.headers.get("Content-Range") ?? "")) void reader.cancel().catch(() => undefined);
    assert.equal(r.status, 206, path); assert.equal(r.headers.get("Content-Range"), `bytes 0-1023/${bytes}`, path);
    for (let n = 0; n <= 1024;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); n += value.length; }
    await reader.cancel(); const head = Buffer.concat(parts);
    assert.equal(head.length, 1024, path); assert.equal(head.subarray(0, 7).toString(), "PMTiles", path);
  }
  // The browser revalidates the page files on every open, so a deploy is not hidden behind a previous app.js; the API is never stored.
  assert.equal(page.headers.get("Cache-Control"), "no-cache");
  for (const path of ["/c/00000000000000000000000000000000", "/app.js", "/app.css"]) { const r = await request(path); assert.equal(r.status, 200, path); assert.equal(r.headers.get("Cache-Control"), "no-cache", path); }
  // The service worker is revalidated like them, so a new one reaches a browser on its next open, and runs under the page's CSP.
  const worker = await request("/sw.js"); assert.equal(worker.status, 200, "/sw.js"); assert.match(worker.headers.get("Content-Type")!, /javascript/);
  assert.equal(worker.headers.get("Cache-Control"), "no-cache", "/sw.js"); assert.equal(worker.headers.get("Content-Security-Policy"), page.headers.get("Content-Security-Policy"), "/sw.js");
  assert.equal((await request("/v1/account", "GET", undefined, "")).headers.get("Cache-Control"), "no-store");
  // An answer CloudFront writes itself on /v1/* (plain http is refused) carries the API policy's headers (ApiSecurityHeaders).
  const plain = await refusedByHost.fetch(origin.replace(/^https:/, "http:") + "/v1/account", { redirect: "manual" });
  assert.equal(plain.status, 403);
  for (const [name, value] of [["Cache-Control", "no-store"], ["X-Frame-Options", "DENY"], ["X-Content-Type-Options", "nosniff"], ["Referrer-Policy", "no-referrer"]] as const) assert.equal(plain.headers.get(name), value, name);
  const seed = testTrip(); seed.spec.title = title;
  // Keep this fictional trip active when the fixed item dates are in the past, so participant checks remain permitted.
  const end = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  if (end > seed.spec.trip.endsOn) seed.spec.trip.endsOn = end;
  const purge = new Date(+new Date(seed.spec.trip.endsOn) + 30 * 86400000).toISOString();
  if (+new Date(purge) > +new Date(seed.spec.lifecycle.purgeAt)) seed.spec.lifecycle.purgeAt = purge;
  // A second item on the first day, so that day has an order to change. It has an end, which a move carries along.
  seed.document.items.push({ id: "checkin", title: "チェックイン", day: "2026-09-24", startsAt: "2026-09-24T15:00:00+09:00", endsAt: "2026-09-24T16:00:00+09:00", kind: "stay", status: "confirmed", revision: 1 });
  // Public HTTP must never publish without a creator's passkey sign-in; the IAM-authorized invoke can.
  assert.equal((await request("/v1/publish", "POST", { ...seed, confirm: true }, "")).status, 401);
  // Bypassing CloudFront would let a caller forge the viewer country, so the function refuses a call without CloudFront's signature.
  // With the headers a caller would forge, so a function that stopped asking for CloudFront's signature would not pass on a missing header alone.
  assert.equal((await fetch(webEndpoint + "/v1/account", { headers: { "CloudFront-Viewer-Address": "203.0.113.9:1", "CloudFront-Viewer-Country": "JP" } })).status, 403);
  const operationId = randomBytes(16).toString("hex");
  const created = await invoke(functionName, profile, region, { payload: { ...seed, confirm: true, operationId } }); assert.equal(created.statusCode, 201);
  capsuleId = created.body.id; unredeemed.push(created.body.url);
  // No other site may read the API: no response through CloudFront names an allowed origin, and a preflight is not answered
  // with a 2xx.
  const evil = "https://evil.example", cors = [await request("/v1/account", "GET", undefined, ""), await request(api("/document"), "POST", { type: "notes", body: "x" }, "", 1, evil)];
  for (const r of cors) assert.equal(r.headers.get("Access-Control-Allow-Origin"), null);
  const preflight = await refusedByHost.fetch(origin + api(""), { method: "OPTIONS", headers: { Origin: evil, "Access-Control-Request-Method": "PATCH" } });
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), null); assert.ok(preflight.status < 200 || preflight.status >= 300, `OPTIONS ${preflight.status}`);
  // A publisher that lost the response retries the identical call: the same trip, not a second one. While nobody holds the
  // owner seat, the retry carries a fresh owner link and the lost one stops working; once the seat is held, no link.
  const retried = await invoke(functionName, profile, region, { payload: { ...seed, confirm: true, operationId } });
  assert.equal(retried.statusCode, 200); assert.equal(retried.body.replayed, true); assert.equal(retried.body.id, capsuleId); assert.ok(retried.body.url); unredeemed.push(retried.body.url);
  assert.equal((await redeem(created.body.url)).status, 401);
  owner = await join(retried.body.url);
  const replayed = await invoke(functionName, profile, region, { payload: { ...seed, confirm: true, operationId } });
  assert.equal(replayed.statusCode, 200); assert.equal(replayed.body.replayed, true);
  assert.equal(replayed.body.id, capsuleId); assert.equal(replayed.body.url, undefined);
  // The owner seat is bound to the first browser; the same link is dead for anyone else.
  assert.equal((await redeem(retried.body.url)).status, 401);
  assert.equal((await redeem(retried.body.url, owner)).status, 200);
  const invite = { role: "participant", label: "AWS確認用", seats: 2, expiresAt: seed.spec.lifecycle.purgeAt, confirm: true };
  const here = { type: "add", lat: 35.6812, lng: 139.7671, accuracy: 20 };
  // The trip's first scenes, on the trip its owner seals right after claiming the seat (#696, docs/design/trip-e2e.md §5): until
  // then an older screen is asked to reload, the owner reads it marked mustSeal, and nobody may invite, edit or leave a point.
  let participant = "", second = "", editor = "", viewerLink = "", g: any, listed: any;
  const beforeSeal = async (path: string, method = "GET", body?: unknown) => { const r = await request(path, method, body); return [r.status, (await r.json()).error]; };
  const older = await refusedByHost.fetch(origin + api(""), { headers: { Cookie: owner } }); assert.deepEqual([older.status, (await older.json()).error], [409, "画面を更新してください"]);
  const get = await request(api("")); assert.equal(get.status, 200); assert.equal(get.headers.get("ETag"), '"1"'); assert.equal((await get.json()).mustSeal, true);
  for (const [action, method, body] of [["/grants", "POST", invite], ["/document", "PATCH", { type: "check", id: "c3", done: true }], ["/footprints", "PATCH", here]] as const) assert.deepEqual(await beforeSeal(api(action), method, body), [409, "オーナーがこの旅行を暗号化するまで開けません"], action);
  assert.equal((await invoke(functionName, profile, region, { path: "/v1/capsules/list", payload: {} })).body.find((c: { id: string }) => c.id === capsuleId).mustSeal, true);
  // Sealing is the owner's first important action: the cookie alone does not seal; after the passkey check it does.
  const unchecked = await request(api("/seal"), "POST", { confirm: true }); assert.equal(unchecked.status, 428); assert.equal((await unchecked.json()).error, "パスキーで本人確認してください");
  await stepUp();
  // The trip's key (#689, docs/ephemeral-trip-capsule.md「5.1 旅行の鍵と受け渡し」): the owner's browser makes it and the seat's key pair, and hands in the
  // public keys, the trip key wrapped to the seat's X25519 key, and the private keys wrapped by a PRF output (random bytes
  // stand in), after the passkey check. The seat reads them back and opens them. Their plain bytes are looked for in the table below (dev).
  const seatKeys = await newSeatKeys(), seatPub = await seatPublic(seatKeys), tripKey = await newTripKey(), keyPrf = randomBytes(32);
  const tripWrap = await wrapTripKey(tripKey, seatPub.x25519, capsuleId, 1), seatWrap = await wrapSeatSecret(seatKeys, keyPrf, capsuleId);
  const keyBody = { type: "seat", ...seatPub, ephemeral: tripWrap.ephemeral, generation: 1, wrapped: tripWrap.wrapped, secret: seatWrap };
  assert.equal((await request(api("/keys"), "PATCH", keyBody)).status, 200);
  assert.equal((await request(api("/keys"), "PATCH", { ...keyBody, wrapped: "plain" })).status, 400);
  const keyed = await (await request(api(""))).json();
  assert.equal(keyed.keyed, true); assert.deepEqual({ ...keyed.seatKey, secret: undefined }, { ...seatPub, generation: 1, wrapped: tripWrap.wrapped, ephemeral: tripWrap.ephemeral, secret: undefined });
  const keyBack = await unwrapSeatSecret(keyed.seatKey.secret, keyPrf, capsuleId);
  const tripBack = await unwrapTripKey(keyed.seatKey.wrapped, keyed.seatKey.ephemeral, keyBack.x25519, capsuleId, 1);
  assert.equal(await openEntryText(tripBack, await sealText(tripKey, "trip key check", "aws/keys"), "aws/keys"), "trip key check");
  // The seal: the trip as the host has it, its step back, points and names sealed under the trip key in one POST seal (src/trip-keys.ts
  // sealMove, as the owner's page's 暗号化する does). From here what goes to the trip is sealed and what comes back opened, as a
  // browser holding the trip key does (src/test-fixture.ts sealedRequests), and the revision counts from the trip as published.
  const before = await (await request(api(""))).json(), { previous: before0 } = await (await request(api("/seal"))).json(), named = await (await request(api("/grants"))).json();
  assert.equal((await request(api("/seal"), "POST", await sealMove(tripKey, capsuleId, 1, { spec: before.spec, document: before.document, previous: before0, footprints: before.footprints, grants: named }), owner, before.document.revision)).status, 200);
  const plainRequest = request, base = api(""), under: CapsuleRequest = (path = "", method = "GET", body?, cookie = owner, revision = 1, source = origin) => plainRequest(base + path, method, body, cookie, revision, source);
  const sealedTrip = sealedRequests(under, capsuleId, { trip: tripKey, revisions: 1 });
  let asParticipant: CapsuleRequest | undefined;  // the participant's own, made below once its seat has opened the key the key-only link carried
  request = (path, method = "GET", body?, cookie = owner, revision = 1, source = origin) => path === base || path.startsWith(base + "/") ? (asParticipant && cookie === participant ? asParticipant : sealedTrip)(path.slice(base.length), method, body, cookie, revision, source) : plainRequest(path, method, body, cookie, revision, source);
  const receive = async (cookie: string) => { await handKey(under, capsuleId, { cookie: owner, pub: seatPub }, tripKey, cookie, stepUp); return cookie; };
  assert.equal((await (await request(api(""))).json()).sealed.generation, 1);
  const issued = await request(api("/grants"), "POST", invite);
  assert.equal(issued.status, 201); g = await issued.json(); participant = await join(g.url); second = await join(g.url);  // second holds no key: the key-only link below checks that such a seat cannot make one give
  // A viewer's invite for the footprint check, taken after the minute below: joining counts against the login limit.
  viewerLink = (await (await request(api("/grants"), "POST", { ...invite, role: "viewer", label: "AWS確認用（閲覧）", seats: 1 })).json()).url as string;
  const editorInvite = await (await request(api("/grants"), "POST", { ...invite, role: "editor", label: "AWS確認用（編集）", seats: 1 })).json(); editor = await receive(await join(editorInvite.url));
  // Owner-only actions are refused to the roles below it, each by its own cookie.
  assert.equal((await request(api("/spec"), "PATCH", { spec: seed.spec, confirm: true }, editor)).status, 403);
  assert.equal((await request(api("/members"), "PATCH", { id: "x", label: "x" }, editor)).status, 403);
  // The owner reads who issued and took which invite, newest first, by the invite's id (a sealed trip's history names no one; the key hand-over above issued its own invite, so the editor's two are picked by id); nobody else reads it.
  const history = await request(api("/history")); assert.equal(history.status, 200);
  assert.deepEqual((await history.json()).filter((a: any) => a.grant === editorInvite.grantId).map((a: any) => [a.event, a.role, a.grant]), [["sessions", "editor", editorInvite.grantId], ["grants", "editor", editorInvite.grantId]]);
  assert.equal((await request(api("/history"), "GET", undefined, editor)).status, 403);
  // A participant's first put of keys is refused; it holds none until it is handed one (below); the grants list shows public keys only.
  assert.equal((await request(api("/keys"), "PATCH", keyBody, participant)).status, 403);
  // The old screen's confirmation-code "wait" is no longer a request the host takes (400).
  assert.equal((await request(api("/keys"), "PATCH", { type: "wait", commitment: "x" }, participant)).status, 400);
  assert.equal((await (await request(api(""), "GET", undefined, participant)).json()).seatKey, null);
  // The key handed by a key-only link (docs/ephemeral-trip-capsule.md「5.1 旅行の鍵と受け渡し」), both screens played here with the same functions:
  // the owner makes the link naming its own keys, the participant's seat takes the wrapped key with the secret after the link's `#`,
  // and the two sign the other's keys. A seat with no key makes none (403); a browser is not seated by one (409). From the key the participant's seat opened
  // (gotTrip) on, everything the participant reads or writes is sealed and opened with that key, not the owner's.
  const ownerId = (await (await request(api(""))).json()).self.id as string, ownerNamed = { seat: ownerId, ...seatPub }, dropSecret = newLinkSecret();
  const ownerTrip = await unwrapTripKey(keyed.seatKey.wrapped, keyed.seatKey.ephemeral, keyBack.x25519, capsuleId, 1, true);
  const dropBody = { type: "drop", linkKey: { generation: 1, wrapped: await sealLinkKey(ownerTrip, dropSecret, capsuleId, 1, ownerNamed), owner: ownerNamed } };
  assert.equal((await request(api("/keys"), "PATCH", dropBody, second)).status, 403);
  const made = await request(api("/keys"), "PATCH", dropBody); assert.equal(made.status, 200);
  const dropK = (await made.json()).secret as string;
  assert.equal((await request(api("/sessions"), "POST", { secret: dropK })).status, 409);
  const offered = (await (await request(api("/keys"), "PATCH", { type: "link", secret: dropK }, participant)).json()).linkKey;
  assert.deepEqual(offered.owner, ownerNamed);
  const pSeat = await newSeatKeys(), pPub = await seatPublic(pSeat), fromLink = await openLinkKey(offered.wrapped, dropSecret, capsuleId, 1, offered.owner);
  assert.equal((await request(api("/keys"), "PATCH", { type: "seat-link", secret: dropK, ...pPub, ...await wrapTripKey(fromLink, pPub.x25519, capsuleId, 1), generation: 1 }, participant)).status, 200);
  const memberId = (await (await request(api(""), "GET", undefined, participant)).json()).self.id as string;
  assert.equal((await request(api("/keys"), "PATCH", { type: "edge", seat: memberId, signature: await signEdge(seatKeys.ed25519.privateKey, { seat: memberId, ...pPub }, capsuleId) })).status, 200);
  const received = (await (await request(api(""), "GET", undefined, participant)).json()).seatKey;
  assert.equal(received.x25519, pPub.x25519); assert.equal(received.linked, true);
  const gotTrip = await unwrapTripKey(received.wrapped, received.ephemeral, pSeat.x25519.privateKey, capsuleId, 1, true);
  assert.deepEqual(Buffer.from(await crypto.subtle.exportKey("raw", gotTrip)), Buffer.from(await crypto.subtle.exportKey("raw", tripKey)));
  asParticipant = sealedRequests(under, capsuleId, { trip: gotTrip, revisions: 1 });  // the same one revision the seal took, counted from the trip as published
  assert.equal((await request(api("/keys"), "PATCH", { type: "edge", seat: ownerId, signature: await signEdge(pSeat.ed25519.privateKey, { seat: ownerId, ...seatPub }, capsuleId) }, participant)).status, 200);
  assert.equal((await (await request(api(""), "GET", undefined, participant)).json()).seatKey.edges.length, 1);
  assert.equal((await (await request(api(""))).json()).seatKey.edges.length, 1);
  assert.equal((await request(api(""))).headers.get("ETag"), '"2"');  // published 1, sealed 2: the link and the edges move no revision
  const grantsText = await (await plainRequest(api("/grants"))).text(), selfSeat = JSON.parse(grantsText).flatMap((g: { members: Array<Record<string, unknown>> }) => g.members).find((m: { self: boolean }) => m.self);
  assert.deepEqual(selfSeat.publicKey, seatPub); assert.ok(!("seatKey" in selfSeat) && !("secret" in selfSeat));
  assert.ok(![tripWrap.wrapped, tripWrap.ephemeral, seatWrap.x25519, seatWrap.ed25519].some(v => grantsText.includes(v)));
  // A cookie alone cannot swap the owner's passkey for another, even with the owner's check for that invite still fresh.
  const swap = await challengeOf(request(api("/passkey/challenge"), "POST", {}, "")), thief = fakeAuthenticator({ origin });
  const swapped = await request(api("/passkey"), "POST", { challenge: swap, ...thief.register(swap) });
  assert.equal(swapped.status, 401); assert.equal((await swapped.json()).error, "パスキーで本人確認してください");
  assert.equal((await redeem(g.url)).status, 401);
  listed = (await (await request(api("/grants"))).json()).find((x: any) => x.id === g.grantId);
  assert.equal(listed.claimed, 2); assert.equal(listed.members.length, 2);
  assert.equal((await request(api("/document"), "PATCH", { type: "notes", body: "unauthorized" }, participant)).status, 403);
  // The owner changes the role of the seat that took the key by the key-only link above, where it sits, with no new invite (its passkey check is
  // still the one made for the editor's key: the link and the edges ask for none and do not use it up): the same cookie lists invites as an editor does, is read-only as a viewer, and is a participant again (the tick below).
  // Nobody but the owner changes a role; the history names the member by id and the two roles. No revision moves.
  const participantSeat = (await (await request(api(""), "GET", undefined, participant)).json()).self.id as string, setRole = (role: string, cookie?: string) => request(api("/members"), "PATCH", { id: participantSeat, role, confirm: true }, cookie);
  assert.equal((await setRole("editor", participant)).status, 403); assert.equal((await setRole("viewer", editor)).status, 403);
  assert.equal((await request(api("/grants"), "GET", undefined, participant)).status, 403);
  assert.equal((await setRole("editor")).status, 200);
  assert.equal((await (await request(api(""), "GET", undefined, participant)).json()).role, "editor");
  assert.equal((await request(api("/grants"), "GET", undefined, participant)).status, 200);
  assert.equal((await setRole("viewer")).status, 200);
  assert.equal((await request(api("/document"), "PATCH", { type: "check", id: "c3", done: true }, participant)).status, 403);
  assert.equal((await setRole("participant")).status, 200);
  assert.deepEqual((await (await request(api("/history"))).json()).slice(0, 3).map((a: any) => [a.event, a.from, a.role, a.member]), [["role", "viewer", "participant", participantSeat], ["role", "editor", "viewer", participantSeat], ["role", "participant", "editor", participantSeat]]);
  console.log("member role: a participant seat that had taken the key by the key-only link made an editor, a viewer and a participant again by the owner, on the same cookie; refused to the participant and the editor (403)");
  // The 準備 list, the 費用メモ and the 候補・相談 posts are changed by the owner and editors only (refused before the post is
  // looked for); a participant may still tick (below).
  for (const op of [{ type: "checklist", checklist: [] }, { type: "budget", budget: [] }, { type: "rewrite", list: "suggestions", id: "x", body: "x" }, { type: "remove", list: "comments", id: "x" }, { type: "drop", id: "x" }]) assert.equal((await request(api("/document"), "PATCH", op, participant)).status, 403);
  assert.equal((await request(api("/document"), "PATCH", { type: "check", id: "c3", done: true }, owner, 1, "https://evil.example")).status, 403);
  assert.equal((await request(api("/document"), "PATCH", { type: "check", id: "c3", done: true }, participant)).status, 200);
  assert.equal((await request(api("/document"), "PATCH", { type: "notes", body: "古い版からの書き込み" }, owner)).status, 409);
  // A member's own entry, sealed as the screen seals it (src/private-entries.ts): random bytes stand in for the passkey's PRF
  // output, the memo key is wrapped and handed in after the seat's passkey, then a plan whose title, body and place hold a
  // marker is put, and a diary entry holding it is applied. The member reads both back and opens them; the owner's trip holds neither the marker nor its
  // ciphertext. It moves no revision.
  const marker = `scan-marker-${randomBytes(8).toString("hex")}`, seat = fakeAuthenticator({ origin }), prf = randomBytes(32);
  const seated = await challengeOf(request(api("/passkey/challenge"), "POST", {}, ""));
  assert.equal((await request(api("/passkey"), "POST", { challenge: seated, ...seat.register(seated) }, participant)).status, 200);
  const memo = await newMemoKey(), wrapped = await wrapMemoKey(memo, await wrappingKey(prf, capsuleId), capsuleId);
  assert.equal((await request(api("/private"), "PATCH", { type: "key", wrapped }, participant)).status, 200);
  const plan = { id: "aws-private", kind: "item" as const, day: "2026-09-25", startsAt: "2026-09-25T10:00:00+09:00", title: `題 ${marker}`, body: `本文 ${marker}`, place: { label: `場所 ${marker}` } };
  const sealed = await sealEntry(memo, plan);
  assert.equal((await request(api("/private"), "PATCH", { type: "put", entry: sealed }, participant)).status, 200);
  // A second one, as 「チャットで直す」 applies a chat's answer (#427): sealed the same way and sent in one apply, all or none.
  const diary = { id: "aws-private-diary", kind: "diary" as const, day: "2026-09-25", title: "", body: `日記 ${marker}` };
  assert.equal((await request(api("/private"), "PATCH", { type: "apply", put: [await sealEntry(memo, diary)], remove: [] }, participant)).status, 200);
  const kept = (await (await request(api(""), "GET", undefined, participant)).json()).private as SealedEntry[];
  assert.equal(kept.length, 2); assert.ok(!JSON.stringify(kept).includes(marker));
  const opened = await unwrapMemoKey(wrapped, await wrappingKey(prf, capsuleId), capsuleId);
  assert.deepEqual(await Promise.all(kept.map(k => openEntry(opened, k))), [plan, diary]);
  // The host's revision: published 1, sealed 2, ticked 3.
  const ownerView = await request(api("")); assert.equal(ownerView.headers.get("ETag"), '"3"'); const seen = await ownerView.text(); assert.ok(!seen.includes(marker) && !seen.includes(sealed.body));
  const keyNeedles = [Buffer.from(await crypto.subtle.exportKey("raw", tripKey)), Buffer.from(await crypto.subtle.exportKey("pkcs8", seatKeys.x25519.privateKey)), Buffer.from(await crypto.subtle.exportKey("pkcs8", seatKeys.ed25519.privateKey)), Buffer.from(await crypto.subtle.exportKey("pkcs8", pSeat.x25519.privateKey)), Buffer.from(await crypto.subtle.exportKey("pkcs8", pSeat.ed25519.privateKey))].flatMap(b => [b.toString("base64url"), b.toString("base64")]);
  // A footprint (#480): a participant leaves one during the trip, and the owner one as the page leaves it on opening (#481,
  // `auto`; another seat, so the minute's limit is not met); the owner reads both, and no revision moves. A viewer is refused
  // after the minute below. They go with the capsule at the purge.
  assert.equal((await request(api("/footprints"), "PATCH", here, participant)).status, 200);
  assert.equal((await request(api("/footprints"), "PATCH", { ...here, lat: 35.6813, auto: true })).status, 200);
  // The same seat again within the minute: a 429 that is not the login limit, so the logs get one without spending it (#608).
  assert.equal((await request(api("/footprints"), "PATCH", { ...here, lat: 35.6814 }, participant)).status, 429);
  const stepped = await request(api("")); assert.equal(stepped.headers.get("ETag"), '"3"');
  assert.deepEqual((await stepped.json()).footprints.map((p: { lat: number; mine: boolean; auto: boolean }) => [p.lat, p.mine, p.auto]), [[35.6812, false, false], [35.6813, true, true]]);
  // The host keeps the trip's words sealed and makes no ZIP or page of them: the browser does (404, src/client.ts).
  for (const path of ["/export", "/export.html", "/export.md"]) assert.equal((await request(api(path), "GET", undefined, participant)).status, 404, path);
  // What the operator reads from DynamoDB: the stored payloads of the whole table hold no marker, while the same reading does
  // find this trip's id (plain, the title being sealed), so the decoding is right. dev only: prod holds real capsules, and dev and prod share
  // the account and the profile, so the stack the Lambda belongs to decides, not an argument.
  if (stackName !== "capsule-host-dev") console.log("scan: dev だけで行う（このスタックでは飛ばした）");
  else {
    const stored = await storedPayloads(), found = (text: string) => stored.filter(p => p.includes(text)).length, mine = stored.filter(p => p.includes(`"id":"${capsuleId}"`));
    console.log(`scan: ${stored.length} capsules read, marker in ${found(marker)}, this trip's payload ${mine.length}, its title in it ${mine.filter(p => p.includes(title)).length}`);
    for (const needle of keyNeedles) assert.equal(found(needle), 0, "a trip key or a seat's private key is readable in DynamoDB");
    assert.equal(found(marker), 0, "the private entry's words are readable in DynamoDB");
    // Its own payload is found by its id (plain), so the decoding is right, and holds its title only sealed. (A plain trip left by
    // another run, not yet sealed, may carry the same title.)
    assert.equal(mine.length, 1, "the scan did not find this trip's own payload: the decoding is wrong"); assert.equal(mine.filter(p => p.includes(title)).length, 0, "the sealed trip's title is readable in DynamoDB");
  }
  // The trip sealed under the trip's key (#691, docs/ephemeral-trip-capsule.md「5.2 暗号化するもの・平文に残すもの」): a third disposable capsule whose title, an item and
  // a suggestion carry a marker. Its owner puts the trip key on the seat, seals the plan it reads with src/trip-keys.ts and posts
  // it after the passkey check; the plan opens back the same, a participant may post (sealed) but not add an item, theme.css and
  // the operator's list read as before, export is 409, and on dev the stored payload of this capsule holds no marker. The purge
  // compares no title (the screen does). The joins start in a fresh minute of the login limit.
  await new Promise(r => setTimeout(r, 61000 - Date.now() % 60000));
  const sealedMarker = `sealed-marker-${randomBytes(8).toString("hex")}`, sealedSeed = testTrip();
  sealedSeed.spec.title = `${title} ${sealedMarker}`; sealedSeed.spec.trip.endsOn = seed.spec.trip.endsOn; sealedSeed.spec.lifecycle.purgeAt = seed.spec.lifecycle.purgeAt;
  sealedSeed.document.items[0]!.title = sealedMarker; sealedSeed.document.suggestions = [{ id: "s1", author: "AWS確認", body: sealedMarker, createdAt: new Date().toISOString(), promoted: false }];
  const sealedMade = await invoke(functionName, profile, region, { payload: { ...sealedSeed, confirm: true } }); assert.equal(sealedMade.statusCode, 201); sealedTripId = sealedId = sealedMade.body.id;
  const sAt = (action: string) => `/v1/c/${sealedId}${action}?ui=2`;  // as the new screen sends them (a sealed trip refuses an older one)
  const enter = async (url: string) => {
    const secret = new URLSearchParams(new URL(url).hash.slice(1)).get("k")!; secrets.push(secret);
    const r = await request(sAt("/sessions"), "POST", { secret }, ""); assert.equal(r.status, 200);
    const cookie = r.headers.get("Set-Cookie")!.split(";")[0]!; secrets.push(cookie.slice(cookie.indexOf("=") + 1)); return cookie;
  };
  sealedOwner = await enter(sealedMade.body.url);
  // The owner browser's first passkey, which counts as the check before seal and purge.
  const sealedDevice = fakeAuthenticator({ origin }), sealedChallenge = await challengeOf(request(sAt("/passkey/challenge"), "POST", {}, ""));
  assert.equal((await request(sAt("/passkey"), "POST", { challenge: sealedChallenge, ...sealedDevice.register(sealedChallenge) }, sealedOwner)).status, 200);
  const sSeat = await newSeatKeys(), sPub = await seatPublic(sSeat), sTrip = await newTripKey(), sWrap = await wrapTripKey(sTrip, sPub.x25519, sealedId, 1);
  assert.equal((await request(sAt("/keys"), "PATCH", { type: "seat", ...sPub, ephemeral: sWrap.ephemeral, generation: 1, wrapped: sWrap.wrapped }, sealedOwner)).status, 200);
  // After the line the trip takes no one before its seal: the participant is invited after it, under a sealed name (below).
  // The trip takes no one before its seal: the participant is invited after it, under a sealed name (below).
  let sMember = "";
  const plainView = await (await request(sAt(""), "GET", undefined, sealedOwner)).json();
  const theme = async () => { const r = await request(sAt("/theme.css"), "GET", undefined, sealedOwner); assert.equal(r.status, 200); const css = await r.text(); assert.match(css, /--accent:#/); return css; };
  const listedOf = async () => { const { updated: _updated, ...rest } = (await invoke(functionName, profile, region, { path: "/v1/capsules/list", payload: {} })).body.find((c: { id: string }) => c.id === sealedId); return rest; };
  const [themeBefore, listedBefore] = [await theme(), await listedOf()];
  const sealedBody = await sealMove(sTrip, sealedId, 1, { spec: plainView.spec, document: plainView.document, previous: null, footprints: plainView.footprints, grants: await (await request(sAt("/grants"), "GET", undefined, sealedOwner)).json() });
  assert.equal((await request(sAt("/seal"), "POST", sealedBody, sealedOwner, plainView.document.revision)).status, 200);
  { const id = randomBytes(16).toString("hex"); sMember = await enter((await (await request(sAt("/grants"), "POST", { ...invite, seats: 1, id, label: await sealName(sTrip, sealedId, 1, "grant", id, "AWS確認用") }, sealedOwner)).json()).url); }
  const sealedView = await (await request(sAt(""), "GET", undefined, sealedOwner)).json(), sealedText = JSON.stringify(sealedView);
  assert.equal(sealedView.sealed.generation, 1); assert.ok(!sealedText.includes(sealedMarker), "the host returns a plain word of the sealed trip");
  const reopened = await openTrip(sTrip, sealedId, sealedView);
  assert.deepEqual(reopened, { spec: plainView.spec, document: { ...plainView.document, revision: plainView.document.revision + 1 }, unreadable: [] });
  const sOp = (op: object) => sealOperation(sTrip, sealedId, 1, op, reopened!.document);
  assert.equal((await request(sAt("/document"), "PATCH", await sOp({ type: "item", item: { id: "sealed-new", kind: "meal", status: "proposed", title: "x", day: plainView.document.items[0].day, revision: 1 } }), sMember, sealedView.document.revision)).status, 403);
  assert.equal((await request(sAt("/document"), "PATCH", await sOp({ type: "suggest", author: "参加者", body: sealedMarker }), sMember, sealedView.document.revision)).status, 200);
  assert.equal(await theme(), themeBefore); assert.deepEqual(await listedOf(), { ...listedBefore, sealed: true, mustSeal: false, grants: listedBefore.grants + 1, members: listedBefore.members + 1 });  // whether it is sealed and must be, and the participant invited after the seal
  // A revise of the sealed trip as the browser sends it (#786): the next trip sealed, records left as they were keeping their
  // ciphertext. One step back is then held by the host as ciphertext (GET undo), and opens to the trip before the revise (#783).
  const beforeRevise = await (await request(sAt(""), "GET", undefined, sealedOwner)).json(), openedBefore = await openTrip(sTrip, sealedId, beforeRevise);
  assert.ok(openedBefore && !openedBefore.unreadable.length, "the sealed trip did not open before the revise");
  const nextTrip = structuredClone({ spec: openedBefore.spec, document: openedBefore.document }); nextTrip.document.items[0]!.title = "AWS確認で直した予定";
  const resealed = await resealTrip(sTrip, sealedId, 1, [beforeRevise], nextTrip);
  assert.equal((await request(sAt("/revise"), "POST", { ...resealed, document: { ...resealed.document, reflections: beforeRevise.document.reflections }, confirm: true }, sealedOwner, beforeRevise.document.revision)).status, 200);
  const undoResponse = await request(sAt("/undo"), "GET", undefined, sealedOwner); assert.equal(undoResponse.status, 200);
  const undoText = await undoResponse.text(), stepBack = JSON.parse(undoText).previous;
  assert.ok(!undoText.includes(sealedMarker) && /^v1\./.test(stepBack.spec.title), "GET undo of the sealed trip holds a plain word");
  const reopenedBack = await openTrip(sTrip, sealedId, { spec: stepBack.spec, document: { ...beforeRevise.document, ...stepBack.document } });
  assert.equal(reopenedBack?.document.items[0]!.title, sealedMarker, "GET undo did not hold the sealed trip before the revise");
  // The host has no exports (the screen makes them, #785; the host's were removed with the plain trips, #696).
  for (const path of ["/export", "/export.md", "/export.html"]) {
    const r = await request(sAt(path), "GET", undefined, sealedOwner); assert.equal(r.status, 404, `${path} of the sealed trip`);
    assert.ok(!(await r.text()).includes(sealedMarker), `${path} of the sealed trip holds a plain word`);
  }
  // The owner's Anthropic key, wrapped by the browser with the passkey's PRF (random bytes stand in for it): kept on the seat as it
  // came; a plain key is refused (#784, #787).
  const assistWrapped = await sealText(await assistSealingKey(randomBytes(32), sealedId), `sk-ant-aws-verify-${randomBytes(16).toString("hex")}`, `${sealedId}/assist`);
  assert.equal((await request(sAt("/key"), "PUT", { key: `sk-ant-aws-verify-${randomBytes(16).toString("hex")}` }, sealedOwner)).status, 400);
  assert.equal((await request(sAt("/key"), "PUT", { wrapped: assistWrapped }, sealedOwner)).status, 204);
  assert.equal((await (await request(sAt(""), "GET", undefined, sealedOwner)).json()).assistWrapped, assistWrapped);
  console.log("sealed trip: no exports on the host, GET undo holds the step back sealed, the assist key is wrapped by the browser, CSP allows api.anthropic.com only");
  // Footprints, names and the history of the sealed trip (#693, docs/ephemeral-trip-capsule.md「5.2 暗号化するもの・平文に残すもの」): a participant's point and name
  // sealed against the id the browser chose open back the same, the same seat within the minute is 429 and a viewer 403; the
  // owner names the participant and an invite in ciphertext only, and the history lines name the invite and the seats by id.
  const nameMarker = `sealed-name-${randomBytes(6).toString("hex")}`, point = { lat: Number(`35.68${randomInt(10, 100)}7`), lng: 139.7671, accuracy: 20 };
  const gid = () => randomBytes(16).toString("hex");
  const sCheck = async () => { const challenge = await challengeOf(request(sAt("/passkey/challenge"), "POST", {}, "")); assert.equal((await request(sAt("/passkey/verify"), "POST", { challenge, id: sealedDevice.id, ...sealedDevice.assert(challenge) }, sealedOwner)).status, 200); };
  const leave = async (cookie: string) => { const id = gid(); return request(sAt("/footprints"), "PATCH", { type: "add", id, point: await sealPoint(sTrip, sealedId, 1, id, point), by: await sealName(sTrip, sealedId, 1, "footprint", id, nameMarker) }, cookie); };
  assert.equal((await request(sAt("/footprints"), "PATCH", { type: "add", ...point }, sMember)).status, 400);
  assert.equal((await leave(sMember)).status, 200);
  const stepView = await (await request(sAt(""), "GET", undefined, sealedOwner)).json(), [left] = stepView.footprints;
  assert.deepEqual([await openPoint(sTrip, sealedId, left.id, left.point), await openName(sTrip, sealedId, "footprint", left.id, left.by), left.mine], [point, nameMarker, false]);
  assert.ok(!JSON.stringify(stepView).includes(String(point.lat)) && !JSON.stringify(stepView).includes(nameMarker), "the host returns a plain point or name of the sealed trip");
  assert.equal((await leave(sMember)).status, 429);
  await sCheck();
  const memberSeat = (await (await request(sAt(""), "GET", undefined, sMember)).json()).self.id as string;
  assert.equal((await request(sAt("/members"), "PATCH", { id: memberSeat, label: nameMarker }, sealedOwner)).status, 400);
  assert.equal((await request(sAt("/members"), "PATCH", { id: memberSeat, label: await sealName(sTrip, sealedId, 1, "member", memberSeat, nameMarker) }, sealedOwner)).status, 200);
  // #438: a second participant, whom the host refuses the first one's photo (made before the viewer, whose lines the history check below reads first).
  const otherGrant = gid(), otherMade = photosOn ? await request(sAt("/grants"), "POST", { role: "participant", id: otherGrant, label: await sealName(sTrip, sealedId, 1, "grant", otherGrant, "AWS確認用（別）"), seats: 1, expiresAt: sealedSeed.spec.lifecycle.purgeAt, confirm: true }, sealedOwner) : undefined;
  if (otherMade) assert.equal(otherMade.status, 201);
  const sOther = otherMade ? await enter((await otherMade.json()).url) : "";
  const viewerGrant = gid(), viewerMade = await request(sAt("/grants"), "POST", { role: "viewer", id: viewerGrant, label: await sealName(sTrip, sealedId, 1, "grant", viewerGrant, nameMarker), seats: 1, expiresAt: sealedSeed.spec.lifecycle.purgeAt, confirm: true }, sealedOwner);
  assert.equal(viewerMade.status, 201); const sViewer = await enter((await viewerMade.json()).url);
  assert.equal((await leave(sViewer)).status, 403);
  const sGrantsText = await (await request(sAt("/grants"), "GET", undefined, sealedOwner)).text();
  assert.ok(!sGrantsText.includes(nameMarker), "the grants list holds a plain name of the sealed trip");
  assert.equal(await openName(sTrip, sealedId, "grant", viewerGrant, JSON.parse(sGrantsText).find((g: { id: string }) => g.id === viewerGrant).label), nameMarker);
  // Photos (#437, docs/ephemeral-trip-capsule.md「5.2 暗号化するもの・平文に残すもの」): the participant puts up one, its two images sealed under a key of the photo's own that
  // the trip key seals, standing in for a picture with random bytes. The host hands back the ciphertext as it came, to every seat of the
  // trip and to no one else, holds no position in plain, and the images open under the trip key. The photo goes through the key's
  // replacement and the purge below (on dev, the bucket holds two objects for it until then and none after).
  const photoOff = { id: gid(), images: { display: Buffer.alloc(40).toString("base64"), thumb: Buffer.alloc(40).toString("base64") }, width: 1, height: 1, thumb: { width: 1, height: 1 }, key: "v1.1.x" };
  assert.equal((await (await request(sAt(""), "GET", undefined, sealedOwner)).json()).photos, photosOn);
  if (!photosOn) assert.equal((await request(sAt("/media"), "POST", photoOff, sMember)).status, 403, "photos are off but the host took one");
  const plainImage = randomBytes(3000), photoId = gid(), photo = photosOn ? await sealPhoto(sTrip, sealedId, 1, photoId, { display: plainImage, thumb: randomBytes(800), location: { lat: 35.6586, lng: 139.7454 } }) : undefined!;
  let photosAt = "";
  if (photosOn) {
    const photoBody = { id: photoId, images: { display: Buffer.from(photo.display).toString("base64"), thumb: Buffer.from(photo.thumb).toString("base64") }, width: 1536, height: 2048, thumb: { width: 300, height: 400 }, capturedAt: "2026-09-25T10:15:00+09:00", key: photo.key, location: photo.location };
    assert.equal((await request(sAt("/media"), "POST", photoBody, sViewer)).status, 403);
    assert.equal((await request(sAt("/media"), "POST", photoBody, sMember)).status, 201);
    for (const cookie of [sMember, sViewer, sealedOwner]) {
      const got = await request(sAt(`/media/${photoId}/display`), "GET", undefined, cookie); assert.equal(got.status, 200);
      assert.equal(got.headers.get("Cache-Control"), "private, max-age=3600", "CloudFront's /v1/* policy replaced the Host's Cache-Control");
      assert.equal(Buffer.compare(Buffer.from(await got.arrayBuffer()), Buffer.from(photo.display)), 0, "the host did not return the image as it came");
    }
    assert.equal((await request(sAt(`/media/${photoId}/thumb`), "GET", undefined, "")).status, 401);
    assert.equal((await request(sAt(`/media/${photoId}/display`), "GET", undefined, owner)).status, 401, "another trip's seat read the photo");
    assert.equal((await request(sAt(`/media/${gid()}/display`), "GET", undefined, sMember)).status, 404);
    const photoView = await (await request(sAt(""), "GET", undefined, sViewer)).text();
    assert.ok(!photoView.includes("35.6586") && !photoView.includes("139.7454"), "the host returns a plain position of the photo");
    assert.deepEqual(JSON.parse(photoView).media.map((p: { id: string; mine: boolean; capturedAt: string }) => [p.id, p.mine, p.capturedAt]), [[photoId, false, "2026-09-25T10:15:00+09:00"]]);
    assert.equal(Buffer.compare(Buffer.from(await openPhotoImage(sTrip, sealedId, photoId, photo.key, "display", photo.display)), plainImage), 0, "the image does not open under the trip key");
    assert.notEqual(Buffer.compare(Buffer.from(photo.display).subarray(12, 12 + 64), plainImage.subarray(0, 64)), 0);
    photosAt = stackName === "capsule-host-dev" ? await photoPrefix(sealedId) : "";
    if (photosAt) assert.equal(await photoObjects(photosAt), 2, "the photo's two images are not the bucket's two objects");
    // #438: the photo put under an item by hand and captioned — by the seat that put it up, not by another participant or a viewer.
    const itemId = (await (await request(sAt(""), "GET", undefined, sealedOwner)).json()).document.items[0].id as string;
    assert.equal((await request(sAt("/media"), "PATCH", { type: "link", id: photoId, itemId }, sViewer)).status, 403, "a viewer chose the photo's item");
    assert.equal((await request(sAt("/media"), "PATCH", { type: "link", id: photoId, itemId }, sOther)).status, 403, "another participant chose the photo's item");
    assert.equal((await request(sAt("/media"), "PATCH", { type: "caption", id: photoId, caption: await sealField(sTrip, sealedId, 1, "photo", photoId, "caption", "別の一言") }, sOther)).status, 403, "another participant wrote the photo's caption");
    assert.equal((await request(sAt("/media"), "PATCH", { type: "link", id: photoId, itemId }, sMember)).status, 200);
    assert.equal((await request(sAt("/media"), "PATCH", { type: "caption", id: photoId, caption: await sealField(sTrip, sealedId, 1, "photo", photoId, "caption", "AWS確認の一言") }, sMember)).status, 200);
    const linked = (await (await request(sAt(""), "GET", undefined, sViewer)).json()).media[0];
    assert.equal(linked.itineraryItemId, itemId, "the chosen item is not on the photo");
    assert.equal(await openField(sTrip, sealedId, "photo", photoId, "caption", linked.caption), "AWS確認の一言");
  }
  const sHistory = await (await request(sAt("/history"), "GET", undefined, sealedOwner)).json() as Array<Record<string, unknown>>;
  assert.deepEqual([sHistory[0]!.event, sHistory[0]!.grant, typeof sHistory[0]!.seat, sHistory[1]!.event, sHistory[1]!.grant], ["sessions", viewerGrant, "string", "grants", viewerGrant]);
  assert.ok(sHistory.slice(0, 2).every(h => !("label" in h) && !("by" in h)), "a sealed trip's history line holds a name");
  console.log("sealed trip: a footprint and the names sealed by the browser open back, 429 within the minute, 403 for a viewer; the history holds the invite's and the seats' ids");
  if (stackName === "capsule-host-dev") {
    const stored = await storedPayloads(), mine = stored.filter(p => p.includes(`"id":"${sealedId}"`));
    console.log(`scan (sealed): ${mine.length} payload of the sealed capsule found, marker in ${stored.filter(p => p.includes(sealedMarker)).length}`);
    assert.equal(mine.length, 1, "the scan did not find the sealed capsule's payload: the decoding is wrong");
    assert.equal(stored.filter(p => p.includes(sealedMarker)).length, 0, "a sealed trip's words are readable in DynamoDB");
    console.log("trip sealed by the owner's trip key (no plain words in the table's stored payloads on dev)");
    console.log(`scan (sealed footprints and names): point in ${stored.filter(p => p.includes(String(point.lat))).length}, name in ${stored.filter(p => p.includes(nameMarker)).length}`);
    assert.equal(stored.filter(p => p.includes(String(point.lat)) || p.includes(nameMarker)).length, 0, "a sealed trip's point or name is readable in DynamoDB");
    console.log("footprints and names sealed by the trip key (no plain point or name in the table's stored payloads on dev)");
  }
  // The trip key replaced (#695, docs/ephemeral-trip-capsule.md「5.5 旅行の鍵を替える」) in the same sealed trip: the owner hands the key to the participant (A)
  // and to a second participant (B) by a key-only link, as the browsers do. B is
  // revoked: the owner's GET says to replace the key, the owner's browser seals the trip again under generation 2 and wraps it to
  // the seats it reaches (POST rekey). A opens it and takes it as the owner's; B's key of generation 1 opens none of it, and B's
  // cookie is refused. On dev the stored payload holds generation 2 only. Then /recover: the new owner takes the key from A, is
  // asked (rekey: ask), and keeps the key. The joins and the checks start in a fresh minute of the login limit.
  await new Promise(r => setTimeout(r, 61000 - Date.now() % 60000));
  const ownerSeat = { cookie: sealedOwner, id: (await (await request(sAt(""), "GET", undefined, sealedOwner)).json()).self.id as string, seat: sSeat, pub: sPub };
  type Holder = { cookie: string; id: string; seat: SeatKeys; pub: { x25519: string; ed25519: string } };
  // A key-only link made by `giver` (any seat holding the key), taken by the seat of `cookie` with keys of its own, and the two edges.
  const handTo = async (giver: Holder, cookie: string, key: CryptoKey, generation: number): Promise<Holder> => {
    const linkSecret = newLinkSecret(), named = { seat: giver.id, ...giver.pub };
    const made = await request(sAt("/keys"), "PATCH", { type: "drop", linkKey: { generation, wrapped: await sealLinkKey(key, linkSecret, sealedId, generation, named), owner: named } }, giver.cookie);
    assert.equal(made.status, 200, "a seat holding the key could not make a key-only link");
    const secret = (await made.json()).secret as string, seat = await newSeatKeys(), pub = await seatPublic(seat);
    assert.equal((await request(sAt("/keys"), "PATCH", { type: "seat-link", secret, ...pub, ...await wrapTripKey(key, pub.x25519, sealedId, generation), generation }, cookie)).status, 200);
    const id = (await (await request(sAt(""), "GET", undefined, cookie)).json()).self.id as string;
    assert.equal((await request(sAt("/keys"), "PATCH", { type: "edge", seat: id, signature: await signEdge(giver.seat.ed25519.privateKey, { seat: id, ...pub }, sealedId) }, giver.cookie)).status, 200);
    assert.equal((await request(sAt("/keys"), "PATCH", { type: "edge", seat: giver.id, signature: await signEdge(seat.ed25519.privateKey, { seat: giver.id, ...giver.pub }, sealedId) }, cookie)).status, 200);
    return { cookie, id, seat, pub };
  };
  const keyA = await handTo(ownerSeat, sMember, sTrip, 1);
  const bGrant = gid(), bMade = await request(sAt("/grants"), "POST", { role: "participant", id: bGrant, label: await sealName(sTrip, sealedId, 1, "grant", bGrant, "AWS確認用"), seats: 1, expiresAt: sealedSeed.spec.lifecycle.purgeAt, confirm: true }, sealedOwner);
  assert.equal(bMade.status, 201); const keyB = await handTo(ownerSeat, await enter((await bMade.json()).url), sTrip, 1);
  await sCheck();
  assert.equal((await request(sAt("/revoke"), "POST", { member: keyB.id, confirm: true }, sealedOwner)).status, 200);
  const toReplace = await (await request(sAt(""), "GET", undefined, sealedOwner)).json(), sGrants = await (await request(sAt("/grants"), "GET", undefined, sealedOwner)).json() as Array<{ id: string; label: string; members: Array<{ id: string; label: string }> }>;
  assert.equal(toReplace.rekey, "auto"); assert.equal((await (await request(sAt(""), "GET", undefined, sMember)).json()).rekey, null);
  const nextKey = await newTripKey(), resealedAll = await resealAll(sTrip, nextKey, sealedId, 2, { spec: toReplace.spec, document: toReplace.document, footprints: toReplace.footprints.map((p: { id: string; point: string; by: string }) => ({ id: p.id, point: p.point, by: p.by })), media: toReplace.media, members: sGrants.flatMap(g => g.members).map(m => ({ id: m.id, label: m.label })), grants: sGrants.map(g => ({ id: g.id, label: g.label })) });
  const reached = await reachableSeats({ id: ownerSeat.id, ed25519: sPub.ed25519 }, toReplace.seats, sealedId);
  assert.deepEqual([...reached].sort(), [ownerSeat.id, keyA.id].sort());
  const rekeyed = await Promise.all(toReplace.seats.filter((x: { id: string }) => reached.has(x.id)).map(async (x: { id: string; x25519: string }) => { const w = await wrapTripKey(nextKey, x.x25519, sealedId, 2); return { seat: x.id, ...w, signature: await signRekey(sSeat.ed25519.privateKey, { capsuleId: sealedId, generation: 2, seat: x.id, x25519: x.x25519, ...w }) }; }));
  assert.equal((await request(sAt("/rekey"), "POST", { generation: 2, ...resealedAll, seats: rekeyed, confirm: true }, sealedOwner, toReplace.document.revision)).status, 200);
  const aView = await (await request(sAt(""), "GET", undefined, sMember)).json();
  const aKey = await unwrapTripKey(aView.seatKey.wrapped, aView.seatKey.ephemeral, keyA.seat.x25519.privateKey, sealedId, 2, true);  // A hands it on below
  assert.equal((await openTrip(aKey, sealedId, aView))?.spec.title, sealedSeed.spec.title, "the remaining participant does not read the trip of the next generation");
  assert.equal(await acceptRekey({ self: { id: keyA.id, ed25519: keyA.pub.ed25519 }, known: 1, capsuleId: sealedId, seats: aView.seats, seatKey: aView.seatKey }), true);
  await assert.rejects(openField(sTrip, sealedId, "spec", "spec", "title", aView.spec.title), "the revoked participant's key of generation 1 opens the new title");
  assert.equal((await request(sAt(""), "GET", undefined, keyB.cookie)).status, 401);
  // The photo went with it: its key (the one its images are sealed under) is of the new generation, and the image that was never
  // fetched or put again still opens, under the new trip key.
  if (photosOn) {
  const rekeyedPhoto = (await (await request(sAt(""), "GET", undefined, sealedOwner)).json()).media[0];
  assert.match(rekeyedPhoto.key, /^v1\.2\./);
  const sameImage = Buffer.from(await (await request(sAt(`/media/${photoId}/display`), "GET", undefined, sealedOwner)).arrayBuffer());
  assert.equal(Buffer.compare(Buffer.from(await openPhotoImage(nextKey, sealedId, photoId, rekeyedPhoto.key, "display", sameImage)), plainImage), 0, "the photo does not open under the new trip key");
  }
  if (stackName === "capsule-host-dev") {
    const mine = (await storedPayloads()).find(p => p.includes(`"id":"${sealedId}"`))!, kept = JSON.parse(mine);
    const generations = new Set([...mine.matchAll(/v1\.(\d+)\./g)].map(m => m[1]));
    console.log(`scan (rekey): generations ${[...generations].join(",")}, sealed ${kept.sealed.generation}`);
    assert.deepEqual([[...generations], kept.sealed.generation, "departed" in kept, "previous" in kept], [["2"], 2, false, false], "the stored payload holds ciphertext of another generation, or what was replaced");
  }
  // /recover: the publisher replaces the owner invite; the new owner takes the key from A and is asked, then keeps it.
  const recoveredSealed = await invoke(functionName, profile, region, { path: `/v1/c/${sealedId}/recover`, payload: { confirm: true } }); assert.equal(recoveredSealed.statusCode, 201);
  assert.equal((await request(sAt(""), "GET", undefined, sealedOwner)).status, 401);
  sealedOwner = await enter(recoveredSealed.body.url);
  const recoveredHolder = await handTo(keyA, sealedOwner, aKey, 2), recoveredView = await (await request(sAt(""), "GET", undefined, sealedOwner)).json();
  const recoveredKey = await unwrapTripKey(recoveredView.seatKey.wrapped, recoveredView.seatKey.ephemeral, recoveredHolder.seat.x25519.privateKey, sealedId, 2);
  assert.equal((await openTrip(recoveredKey, sealedId, recoveredView))?.spec.title, sealedSeed.spec.title, "the new owner after recover does not read the trip");
  assert.equal((await (await request(sAt(""), "GET", undefined, sealedOwner)).json()).rekey, "ask");
  const recoveredDevice = fakeAuthenticator({ origin }), recoveredChallenge = await challengeOf(request(sAt("/passkey/challenge"), "POST", {}, ""));
  assert.equal((await request(sAt("/passkey"), "POST", { challenge: recoveredChallenge, ...recoveredDevice.register(recoveredChallenge) }, sealedOwner)).status, 200);
  assert.equal((await request(sAt("/keys"), "PATCH", { type: "keep" }, sealedOwner)).status, 200);
  assert.equal((await (await request(sAt(""), "GET", undefined, sealedOwner)).json()).rekey, null);
  console.log("trip key replaced: after a member's revocation the owner sealed the trip again under generation 2 (the remaining member reading it, the revoked member's key opening none of it); after recover the new owner was asked and kept the key");
  // #108: a delegation link is taken under its trip by the owner seat alone (before and after the line): a participant's or a
  // viewer's seat is refused before any link is looked at, and the owner's goes on to the link (a made-up one: 401). No link
  // is made here, as a creator's passkey cannot be.
  const delegation = { secret: "A".repeat(43), challenge: "AAAA", clientDataJSON: "AAAA", authenticatorData: "AAAA", publicKey: "AAAA", algorithm: -7 };
  for (const seat of [sMember, sViewer]) assert.equal((await request(sAt("/creators/register"), "POST", delegation, seat)).status, 403);
  assert.equal((await request(sAt("/creators/register"), "POST", delegation, sealedOwner)).status, 401);
  assert.equal((await request(sAt("/purge"), "POST", { title: "" }, sealedOwner)).status, 200);
  assert.equal((await request(sAt(""), "GET", undefined, sealedOwner)).status, 410);
  if (photosOn) assert.equal((await request(sAt(`/media/${photoId}/display`), "GET", undefined, sealedOwner)).status, 410);
  if (photosAt) { assert.equal(await photoObjects(photosAt), 0, "the purged trip's photos are still in the bucket"); console.log("photos: put up by a participant, the images returned as they came to every seat and to no other, its item and sealed caption chosen by that seat and not by another participant or a viewer, the photo's key sealed again with the trip's, its objects gone from the bucket with the trip"); }
  sealedId = "";
  // The first seal (#696, docs/design/trip-e2e.md §5): a fourth disposable capsule, published plain, whose title, an item and a post
  // carry a marker. Its owner claims the seat, reads it (GET "", GET seal, GET grants), seals all of it with src/trip-keys.ts
  // sealMove and posts it after the passkey check, as the owner's page does right after claiming: it opens back the same, a request
  // without the new screen's mark (ui=2) is asked to reload, the operator's list says sealed, and on dev no stored payload holds
  // the marker. The join starts in a fresh minute of the login limit.
  await new Promise(r => setTimeout(r, 61000 - Date.now() % 60000));
  const moveMarker = `move-marker-${randomBytes(8).toString("hex")}`, moveSeed = testTrip();
  moveSeed.spec.title = `${title} ${moveMarker}`; moveSeed.spec.trip.endsOn = seed.spec.trip.endsOn; moveSeed.spec.lifecycle.purgeAt = seed.spec.lifecycle.purgeAt;
  moveSeed.document.items[0]!.title = moveMarker; moveSeed.document.suggestions = [{ id: "s1", author: "AWS確認", body: moveMarker, createdAt: new Date().toISOString(), promoted: false }];
  const moveMade = await invoke(functionName, profile, region, { payload: { ...moveSeed, confirm: true } }); assert.equal(moveMade.statusCode, 201); sealedId = moveMade.body.id;
  sealedOwner = await enter(moveMade.body.url);
  const moveDevice = fakeAuthenticator({ origin }), moveCheck = async (register = false) => {
    const challenge = await challengeOf(request(sAt("/passkey/challenge"), "POST", {}, ""));
    assert.equal((await request(sAt(register ? "/passkey" : "/passkey/verify"), "POST", register ? { challenge, ...moveDevice.register(challenge) } : { challenge, id: moveDevice.id, ...moveDevice.assert(challenge) }, sealedOwner)).status, 200);
  };
  await moveCheck(true);
  const mSeat = await newSeatKeys(), mPub = await seatPublic(mSeat), mTrip = await newTripKey(), mWrap = await wrapTripKey(mTrip, mPub.x25519, sealedId, 1);
  assert.equal((await request(sAt("/keys"), "PATCH", { type: "seat", ...mPub, ephemeral: mWrap.ephemeral, generation: 1, wrapped: mWrap.wrapped }, sealedOwner)).status, 200);
  // The owner alone comes in before the seal: no member, name or point to carry over.
  const moveFrom = await (await request(sAt(""), "GET", undefined, sealedOwner)).json(), { previous: movePrevious } = await (await request(sAt("/seal"), "GET", undefined, sealedOwner)).json();
  const moveBody = await sealMove(mTrip, sealedId, 1, { spec: moveFrom.spec, document: moveFrom.document, previous: movePrevious, footprints: moveFrom.footprints, grants: await (await request(sAt("/grants"), "GET", undefined, sealedOwner)).json() });
  await moveCheck();
  assert.equal((await request(sAt("/seal"), "POST", moveBody, sealedOwner, moveFrom.document.revision)).status, 200);
  const movedView = await (await request(sAt(""), "GET", undefined, sealedOwner)).json();
  assert.equal(movedView.sealed.generation, 1); assert.ok(!JSON.stringify(movedView).includes(moveMarker), "the host returns a plain word of the sealed trip");
  assert.deepEqual(await openTrip(mTrip, sealedId, movedView), { spec: moveFrom.spec, document: { ...moveFrom.document, revision: moveFrom.document.revision + 1 }, unreadable: [] });
  const olderScreen = await refusedByHost.fetch(`${origin}/v1/c/${sealedId}`, { headers: { Cookie: sealedOwner } });
  assert.deepEqual([olderScreen.status, (await olderScreen.json()).error], [409, "画面を更新してください"]);
  const movedListed = (await invoke(functionName, profile, region, { path: "/v1/capsules/list", payload: {} })).body.find((c: { id: string }) => c.id === sealedId);
  assert.deepEqual([movedListed.sealed, movedListed.mustSeal], [true, false]);
  if (stackName === "capsule-host-dev") {
    const stored = await storedPayloads(), mine = stored.filter(p => p.includes(`"id":"${sealedId}"`));
    console.log(`scan (first seal): ${mine.length} payload of the sealed capsule found, marker in ${stored.filter(p => p.includes(moveMarker)).length}`);
    assert.equal(mine.length, 1, "the scan did not find the sealed capsule's payload: the decoding is wrong");
    assert.equal(stored.filter(p => p.includes(moveMarker)).length, 0, "a sealed trip's words are readable in DynamoDB");
    console.log("trip sealed by its owner right after claiming (its words nowhere plain in the table on dev)");
  } else console.log("trip sealed by its owner right after claiming (the table's scan: dev だけで行う)");
  assert.equal((await request(sAt("/purge"), "POST", { title: "" }, sealedOwner)).status, 200);
  assert.equal((await request(sAt(""), "GET", undefined, sealedOwner)).status, 410); sealedId = "";
  // Boards (#1120, src/board-kit.ts): each example of docs/examples/ is published as it is (its title marked and its deadline
  // brought within this run), and its owner seals it right after claiming the seat, as a trip's does. The host returns and keeps
  // none of its words; a participant suggests and checks; a board has no items (promote 400) and no step back (GET undo 404); the
  // owner replaces the key (the old key opens nothing), ends the sharing (writes 403) and purges it (410). The same steps for each
  // example: nothing here is an example's own. Each starts in a fresh minute of the login limit. On dev only: the examples are
  // fictional, published nowhere else.
  if (stackName === "capsule-host-dev") for (const name of ["board-attendance", "board-packing"]) {
    await new Promise(r => setTimeout(r, 61000 - Date.now() % 60000));
    const example = await Bun.file(new URL(`../docs/examples/${name}.json`, import.meta.url)).json(), boardMarker = `board-marker-${randomBytes(8).toString("hex")}`;
    example.spec.title = `${title} ${boardMarker}`; example.spec.lifecycle.purgeAt = seed.spec.lifecycle.purgeAt;
    const words = [boardMarker, example.document.notes as string, ...example.document.checklist.map((c: { title: string }) => c.title)];
    const made = await invoke(functionName, profile, region, { payload: { spec: example.spec, document: example.document, confirm: true } }); assert.equal(made.statusCode, 201, `${name} was not published`); sealedId = made.body.id;
    sealedOwner = await enter(made.body.url);
    const device = fakeAuthenticator({ origin }), check = async (register = false) => {
      const challenge = await challengeOf(request(sAt("/passkey/challenge"), "POST", {}, ""));
      assert.equal((await request(sAt(register ? "/passkey" : "/passkey/verify"), "POST", register ? { challenge, ...device.register(challenge) } : { challenge, id: device.id, ...device.assert(challenge) }, sealedOwner)).status, 200);
    };
    await check(true);
    const bSeat = await newSeatKeys(), bPub = await seatPublic(bSeat), bTrip = await newTripKey(), bWrap = await wrapTripKey(bTrip, bPub.x25519, sealedId, 1);
    assert.equal((await request(sAt("/keys"), "PATCH", { type: "seat", ...bPub, ephemeral: bWrap.ephemeral, generation: 1, wrapped: bWrap.wrapped }, sealedOwner)).status, 200);
    const from = await (await request(sAt(""), "GET", undefined, sealedOwner)).json(), { previous: bPrevious } = await (await request(sAt("/seal"), "GET", undefined, sealedOwner)).json();
    assert.equal(bPrevious, null);
    const bMove = await sealMove(bTrip, sealedId, 1, { spec: from.spec, document: from.document, previous: null, footprints: from.footprints, grants: await (await request(sAt("/grants"), "GET", undefined, sealedOwner)).json() });
    assert.equal((await request(sAt("/seal"), "POST", bMove, sealedOwner, from.document.revision)).status, 200);
    const bView = await (await request(sAt(""), "GET", undefined, sealedOwner)).json();
    assert.equal(bView.sealed.generation, 1); assert.ok(words.every(w => !JSON.stringify(bView).includes(w)), "the host returns a plain word of a sealed board");
    assert.deepEqual(await openCapsule(bTrip, sealedId, bView), { spec: example.spec, document: { ...example.document, revision: example.document.revision + 1 }, unreadable: [] });
    // A participant's suggestion and check, as the screen sends them.
    const pGrant = gid(), pMade = await request(sAt("/grants"), "POST", { role: "participant", id: pGrant, label: await sealName(bTrip, sealedId, 1, "grant", pGrant, "AWS確認用"), seats: 1, expiresAt: example.spec.lifecycle.purgeAt, confirm: true }, sealedOwner);
    assert.equal(pMade.status, 201); const participant = await enter((await pMade.json()).url);
    const at = () => request(sAt(""), "GET", undefined, sealedOwner).then(r => r.json()).then(v => v.document.revision as number);
    assert.equal((await request(sAt("/document"), "PATCH", await sealOperation(bTrip, sealedId, 1, { type: "suggest", author: "AWS確認", body: boardMarker }, example.document), participant, await at())).status, 200);
    assert.equal((await request(sAt("/document"), "PATCH", { type: "check", id: example.document.checklist[0].id, done: true }, participant, await at())).status, 200);
    // The participant's suggestion, as it stands, is not promoted: a board takes no such request at all (its form, not the suggestion, refuses it).
    const posted = (await openCapsule(bTrip, sealedId, await (await request(sAt(""), "GET", undefined, sealedOwner)).json()))!.document.suggestions.find(p => p.body === boardMarker)!;
    const cipherText = (await sealOperation(bTrip, sealedId, 1, { type: "notes", body: "x" }, example.document) as { body: string }).body;
    const promoted = await request(sAt("/document"), "PATCH", { type: "promote", id: posted.id, day: "2026-01-01", item: { id: gid(), sealed: cipherText } }, sealedOwner, await at());
    assert.deepEqual([promoted.status, (await promoted.json()).error], [400, "入力内容を確認してください"]);
    for (const action of ["/undo", "/revise"]) assert.equal((await request(sAt(action), "GET", undefined, sealedOwner)).status, 404, `GET ${action}`);
    if (stackName === "capsule-host-dev") {
      const mine = (await storedPayloads()).filter(p => p.includes(`"id":"${sealedId}"`));
      assert.equal(mine.length, 1, "the scan did not find the sealed board's payload: the decoding is wrong");
      assert.ok(words.every(w => !mine[0]!.includes(w)), "a sealed board's words are readable in DynamoDB");
    }
    // The owner replaces the key: sealed again under generation 2 and wrapped to the owner's seat, which alone holds one.
    await check();
    const toReplace = await (await request(sAt(""), "GET", undefined, sealedOwner)).json(), bGrants = await (await request(sAt("/grants"), "GET", undefined, sealedOwner)).json() as Array<{ id: string; label: string; members: Array<{ id: string; label: string }> }>;
    const bNext = await newTripKey(), bResealed = await resealAll(bTrip, bNext, sealedId, 2, { spec: toReplace.spec, document: toReplace.document, footprints: [], media: toReplace.media, members: bGrants.flatMap(g => g.members).map(m => ({ id: m.id, label: m.label })), grants: bGrants.map(g => ({ id: g.id, label: g.label })) });
    const ownerId = toReplace.self.id as string, bw = await wrapTripKey(bNext, bPub.x25519, sealedId, 2);
    const bSeats = [{ seat: ownerId, ...bw, signature: await signRekey(bSeat.ed25519.privateKey, { capsuleId: sealedId, generation: 2, seat: ownerId, x25519: bPub.x25519, ...bw }) }];
    assert.equal((await request(sAt("/rekey"), "POST", { generation: 2, ...bResealed, seats: bSeats, confirm: true }, sealedOwner, toReplace.document.revision)).status, 200);
    const rekeyedBoard = await (await request(sAt(""), "GET", undefined, sealedOwner)).json();
    assert.equal(rekeyedBoard.sealed.generation, 2);
    assert.equal((await openCapsule(bNext, sealedId, rekeyedBoard))?.document.suggestions.at(-1)?.body, boardMarker, "the board does not open under the new key");
    assert.equal(await openCapsule(bTrip, sealedId, rekeyedBoard), null, "the old key opens the board of the next generation");
    // Ended: the participant's seat goes and the board is read-only; then purged.
    assert.equal((await request(sAt("/freeze"), "POST", { confirm: true }, sealedOwner, rekeyedBoard.document.revision)).status, 200);
    assert.equal((await request(sAt(""), "GET", undefined, participant)).status, 401);
    assert.equal((await request(sAt("/document"), "PATCH", { type: "check", id: example.document.checklist[0].id, done: false }, sealedOwner, await at())).status, 403);
    assert.equal((await request(sAt("/purge"), "POST", { title: "" }, sealedOwner)).status, 200);
    assert.equal((await request(sAt(""), "GET", undefined, sealedOwner)).status, 410); sealedId = "";
  }
  console.log(stackName !== "capsule-host-dev" ? "boards: dev だけで行う" : `boards: the two examples of docs/examples/ published as they are and sealed by their owners (no plain word returned or in the table), a participant's suggestion and check, promote 400 and GET undo / revise 404, the key replaced (the old key opens nothing), sharing ended (403) and purged (410)`);
  // Revising with a chat and going back are the browser's (src/client.ts): the host neither copies the trip's words nor reads an
  // answer (404). The participant's 候補 is the one the owner changes below.
  assert.equal((await request(api("/document"), "PATCH", { type: "suggest", author: "AWS確認", body: "星を見に行きたい" }, participant, 2)).status, 200);
  for (const [path, method, body] of [["/revise", "GET", undefined], ["/revise/check", "POST", { text: "{}" }]] as const) assert.equal((await request(api(path), method, body)).status, 404, path);
  // Reordering a day: the owner drops the day's last item before its first and the host gives it a time ahead of it; a participant may not.
  const dropped = { type: "move", id: "checkin", before: "arrival" };
  assert.equal((await request(api("/document"), "PATCH", dropped, participant, 3)).status, 403);
  const movedTo = await request(api("/document"), "PATCH", dropped, owner, 3); assert.equal(movedTo.status, 200);
  assert.deepEqual((await movedTo.json()).moved, { id: "checkin", startsAt: "2026-09-24T03:45:00.000Z" });
  const reordered = (await (await request(api(""))).json()).document.items as Array<{ id: string; startsAt?: string; endsAt?: string; timeTentative?: boolean }>;
  assert.deepEqual(reordered.map(i => i.id), ["checkin", "arrival", "dinner", "walk"]); assert.deepEqual([reordered[0]!.startsAt, reordered[0]!.endsAt, reordered[0]!.timeTentative], ["2026-09-24T03:45:00.000Z", "2026-09-24T04:45:00.000Z", true]);
  // An item without a time, as a trip published before may hold: an edit still saves it, and dropped last in its day it is given
  // an hour after the day's last item (which has no end), marked a placeholder.
  const free = { id: "free", title: "自由行動", day: "2026-09-24", kind: "activity", status: "proposed", revision: 1 };
  assert.equal((await request(api("/document"), "PATCH", { type: "item", item: free }, owner, 4)).status, 200);
  const freed = await request(api("/document"), "PATCH", { type: "move", id: "free", before: null }, owner, 5); assert.equal(freed.status, 200);
  assert.deepEqual((await freed.json()).moved, { id: "free", startsAt: "2026-09-24T05:15:00.000Z" });
  const placed = (await (await request(api(""))).json()).document.items as Array<{ id: string; startsAt?: string; timeTentative?: boolean }>;
  assert.deepEqual(placed.map(i => i.id), ["checkin", "arrival", "free", "dinner", "walk"]); assert.equal(placed[2]!.timeTentative, true);
  // An end, as the edit form sends it: saved and read back; one before the start is refused and changes nothing.
  const ended = { ...free, startsAt: "2026-09-24T14:15:00+09:00", endsAt: "2026-09-24T15:00:00+09:00", revision: 2 };
  assert.equal((await request(api("/document"), "PATCH", { type: "item", item: ended }, owner, 6)).status, 200);
  assert.equal(((await (await request(api(""))).json()).document.items as Array<{ id: string; endsAt?: string }>).find(i => i.id === "free")!.endsAt, "2026-09-24T15:00:00+09:00");
  // The browser refuses it before sealing it (src/trip-keys.ts sealOperation), so nothing is sent.
  await assert.rejects(request(api("/document"), "PATCH", { type: "item", item: { ...ended, endsAt: "2026-09-24T14:00:00+09:00" } }, owner, 7), /終了時刻が開始時刻より前です/);
  assert.equal((await (await request(api(""))).json()).document.revision, 7);
  // Added between two items (the "＋"): right after the one named, even with a time that belongs elsewhere; the host fits it
  // halfway to the next (the one before has no end, and an hour after it reaches the next), a placeholder, and says so.
  // An `after` on another day is refused and changes nothing.
  const between = { id: "between", title: "間の予定", day: "2026-09-24", startsAt: "2026-09-24T12:00:00+09:00", kind: "activity", status: "proposed", revision: 1 };
  assert.equal((await request(api("/document"), "PATCH", { type: "item", item: between, after: "dinner" }, owner, 7)).status, 400);
  const inserted = await request(api("/document"), "PATCH", { type: "item", item: between, after: "arrival" }, owner, 7); assert.equal(inserted.status, 200);
  assert.deepEqual((await inserted.json()).moved, { id: "between", startsAt: "2026-09-24T04:45:00.000Z" });
  const around = (await (await request(api(""))).json()).document.items as Array<{ id: string; startsAt?: string; timeTentative?: boolean }>;
  assert.deepEqual(around.map(i => i.id), ["checkin", "arrival", "between", "free", "dinner", "walk"]); assert.deepEqual([around[2]!.startsAt, around[2]!.timeTentative], ["2026-09-24T04:45:00.000Z", true]);
  // The owner takes that item out again (`drop`): it alone goes, the others stay in their order and at their times. An id the plan does not hold is 404.
  const unknown = await request(api("/document"), "PATCH", { type: "drop", id: "nowhere" }, owner, 8); assert.equal(unknown.status, 404); assert.equal((await unknown.json()).error, "予定が見つかりません");
  assert.equal((await request(api("/document"), "PATCH", { type: "drop", id: "between" }, owner, 8)).status, 200);
  const afterDrop = (await (await request(api(""))).json()).document.items as Array<{ id: string; startsAt?: string }>;
  assert.deepEqual(afterDrop.map(i => [i.id, i.startsAt]), around.filter(i => i.id !== "between").map(i => [i.id, i.startsAt]));
  // The participant's 候補 from above: the owner changes its words and then takes it out; the participant may do neither.
  const ideas = async () => (await (await request(api(""))).json()).document.suggestions as Array<{ id: string; body: string }>;
  const idea = (await ideas()).find(x => x.body === "星を見に行きたい")!.id, posted = (await (await request(api(""))).json()).document.revision as number;
  for (const op of [{ type: "rewrite", list: "suggestions", id: idea, body: "x" }, { type: "remove", list: "suggestions", id: idea }]) assert.equal((await request(api("/document"), "PATCH", op, participant, posted)).status, 403);
  assert.equal((await request(api("/document"), "PATCH", { type: "rewrite", list: "suggestions", id: idea, body: "丘で星を見たい" }, owner, posted)).status, 200);
  assert.equal((await ideas()).find(x => x.id === idea)?.body, "丘で星を見たい");
  assert.equal((await request(api("/document"), "PATCH", { type: "remove", list: "suggestions", id: idea }, owner, posted + 1)).status, 200);
  assert.equal((await ideas()).some(x => x.id === idea), false);
  // A tick and a save of the 準備 list or 費用メモ by lines ask for no version; a line changed first is refused.
  await linesScene((path = "", method, body, cookie, revision, source) => request(api(path), method, body, cookie, revision, source), under, { editor, participant });
  console.log("lines: saves of different lines and a tick from one old version all stayed; the same line changed first was 409 and wrote nothing; a participant saved no lines (403)");
  // One member is removed individually: the other stays, and the seat does not reopen. The sealed scene above took part of
  // the passkey check's five minutes, so the owner checks again.
  await stepUp();
  assert.equal((await request(api("/revoke"), "POST", { member: listed.members[0].id, confirm: true })).status, 200);
  assert.deepEqual([(await request(api(""), "GET", undefined, participant)).status, (await request(api(""), "GET", undefined, second)).status].sort(), [200, 401]);
  // The revoked seat's 401 says the seat is gone (#842: the screen then forgets the trip's keys); the text is the one before.
  const goneOne = (await request(api(""), "GET", undefined, participant)).status === 401 ? participant : second;
  assert.deepEqual(await (await request(api(""), "GET", undefined, goneOne)).json(), { error: "この端末の登録は失効したか、期限が切れました", seat: "gone" });
  assert.equal((await redeem(g.url)).status, 401);
  // The member left signs out: the cookie is cleared, and a copy of it kept from before is refused.
  const remaining = (await request(api(""), "GET", undefined, participant)).status === 200 ? participant : second;
  const signedOut = await request(api("/signout"), "POST", { confirm: true }, remaining);
  assert.equal(signedOut.status, 200); assert.match(signedOut.headers.get("Set-Cookie")!, /Max-Age=0/);
  // Signing out keeps the seat (its passkey brings it back), so the copy's 401 does not say the seat is gone.
  const copy = await request(api(""), "GET", undefined, remaining); assert.equal(copy.status, 401);
  assert.deepEqual(await copy.json(), { error: "この端末の登録は失効したか、期限が切れました" });
  // Lost owner browser: the publisher replaces the owner invite and the old browser is cut off.
  const recovered = await invoke(functionName, profile, region, { path: api("/recover"), payload: { confirm: true } }); assert.equal(recovered.statusCode, 201);
  assert.equal((await request(api(""))).status, 401); owner = await join(recovered.body.url);
  // The new owner browser reads and edits on its cookie alone, and is asked for a passkey before an important action.
  const now = (await (await request(api(""))).json()).document.revision;
  assert.equal((await request(api("/document"), "PATCH", { type: "check", id: "c3", done: true }, owner, now)).status, 200);
  assert.equal((await request(api("/grants"), "POST", { ...invite, seats: 1 })).status, 428);
  // Passkeys: the verification logic is covered by unit tests; here only that the endpoints exist behind CloudFront and refuse nonsense.
  const pending = await request(api("/passkey/challenge"), "POST", {}, ""); assert.equal(pending.status, 200);
  const issuedChallenge = await pending.json(); assert.equal(issuedChallenge.rpId, new URL(origin).hostname);
  // Refused for the assertion, not for the missing cookie: a browser that lost its cookie must still be able to try.
  const refused = await request(api("/passkey/session"), "POST", { challenge: issuedChallenge.challenge, id: "AAAA", clientDataJSON: "AAAA", authenticatorData: "AAAA", signature: "AAAA" }, "");
  assert.equal(refused.status, 401); assert.equal((await refused.json()).error, "この端末の登録は失効したか、期限が切れました");
  // The new owner browser has no passkey yet: its first one needs no check, so a forged ceremony is refused for its challenge
  // ("もう一度やり直してください"). Both refusals are 401; only the message tells a missing check ("パスキーで本人確認してください") apart.
  const first = await request(api("/passkey"), "POST", { challenge: "A".repeat(72), clientDataJSON: "AAAA", authenticatorData: "AAAA", publicKey: "AAAA", algorithm: -7 });
  assert.equal(first.status, 401); assert.equal((await first.json()).error, "もう一度やり直してください");
  // The owner replaces the 費用メモ as a whole, at the version the trip is at now, and reads it back.
  const at = (await (await request(api(""))).json()).document.revision as number, budget = [{ id: "b1", title: "宿", amount: 24000, description: "確認用" }];
  assert.equal((await request(api("/document"), "PATCH", { type: "budget", budget }, owner, at)).status, 200);
  assert.deepEqual((await (await request(api(""))).json()).document.budget, budget);
  // A suggestion promoted to the plan once; the owner's browser does not promote it again (it is added already).
  const etag = async () => (await (await request(api(""))).json()).document.revision as number;
  assert.equal((await request(api("/document"), "PATCH", { type: "suggest", author: "確認用", body: "追加する候補" }, owner, await etag())).status, 200);
  const once = (await ideas()).find(p => p.body === "追加する候補")!.id, promote = async () => (await request(api("/document"), "PATCH", { type: "promote", id: once, day: "2026-09-24" }, owner, await etag())).status;
  assert.equal(await promote(), 200); await assert.rejects(promote(), /追加済み/);
  assert.ok((await (await request(api(""))).json()).document.items.some((i: { description?: string }) => i.description === "追加する候補"));
  // Joining, passkeys and creators share one login limit of 15 a minute per address, counted in whole minutes: the creator
  // checks and the cleanup's passkey check start in a fresh minute (a second's margin for the clocks) instead of being refused.
  await new Promise(r => setTimeout(r, 61000 - Date.now() % 60000));
  // The viewer may not leave a footprint, and reads both, the participant's staying when that seat was revoked above.
  const viewer = await join(viewerLink);
  assert.equal((await request(api("/grants"), "POST", { ...invite, role: "viewer", label: "x", seats: 1 }, viewer)).status, 403);
  // An invite the owner approves (#13): the member gets a six digit code and no trip until the owner approves it. The code is not printed.
  await stepUp();
  const approvalLink = (await (await request(api("/grants"), "POST", { ...invite, label: "AWS確認用（承認）", seats: 1, approval: "owner" })).json()).url as string;
  const waiting = await redeem(approvalLink); assert.equal(waiting.status, 200);
  const waitingCookie = waiting.headers.get("set-cookie")!.split(";")[0]!, waitingBody = await waiting.json();
  secrets.push(waitingCookie.slice(waitingCookie.indexOf("=") + 1));  // the six digit code is too short to look for in a log
  assert.equal(waitingBody.pending, true); assert.match(waitingBody.code, /^\d{6}$/);
  const held = await request(api(""), "GET", undefined, waitingCookie); assert.equal(held.status, 403); assert.ok(!(await held.text()).includes('"spec"'));
  const awaiting = (await (await request(api("/grants"))).json()).flatMap((x: any) => x.members).find((m: any) => m.pending);
  assert.equal(awaiting.code, waitingBody.code);
  assert.equal((await request(api("/approve"), "POST", { member: awaiting.id, approve: true, confirm: true })).status, 200);
  assert.equal((await request(api(""), "GET", undefined, waitingCookie)).status, 200);
  assert.equal((await request(api("/footprints"), "PATCH", here, viewer)).status, 403);
  assert.deepEqual((await (await request(api(""), "GET", undefined, viewer)).json()).footprints.map((p: { lat: number; mine: boolean; auto: boolean }) => [p.lat, p.mine, p.auto]), [[35.6812, false, false], [35.6813, false, true]]);
  // An editor hands out viewer invites only, after its own passkey check (its first passkey counts as one), lists and revokes
  // its own; the owner's list says who handed each out (#107). Here, in the fresh minute: its passkey challenge counts against
  // the login limit, and the minute before has no room left.
  const editorKey = fakeAuthenticator({ origin }), editorCheck = await challengeOf(request(api("/passkey/challenge"), "POST", {}, ""));
  assert.equal((await request(api("/passkey"), "POST", { challenge: editorCheck, ...editorKey.register(editorCheck) }, editor)).status, 200);
  assert.equal((await request(api("/grants"), "POST", { ...invite, role: "editor", seats: 1 }, editor)).status, 403);
  const handed = await request(api("/grants"), "POST", { ...invite, role: "viewer", label: "AWS確認用（編集者の招待）", seats: 1 }, editor); assert.equal(handed.status, 201);
  const h = await handed.json(), editorList = await (await request(api("/grants"), "GET", undefined, editor)).json();
  assert.deepEqual(editorList.map((x: any) => x.id), [h.grantId]);
  const ownerList = await (await request(api("/grants"))).json(), editorSeat = ownerList.find((x: any) => x.label === "AWS確認用（編集）").members[0];
  assert.deepEqual(ownerList.find((x: any) => x.id === h.grantId).issuedBy, { id: editorSeat.id, label: editorSeat.label });
  assert.equal((await request(api("/revoke"), "POST", { id: h.grantId, confirm: true }, viewer)).status, 403);
  assert.equal((await request(api("/revoke"), "POST", { id: h.grantId, confirm: true }, editor)).status, 200);
  // How to make a trip is shown to a signed-in creator only: without the sign-in, the instructions and the paste check are closed.
  assert.equal((await request("/v1/recipe", "GET", undefined, "")).status, 401);
  assert.equal((await request("/v1/check", "POST", { text: "すみません、旅程は作れませんでした。" }, "")).status, 401);
  assert.deepEqual(await (await request("/v1/account", "GET", undefined, "")).json(), { signedIn: false, canCreate: false, creator: null, localOnly: false, assistKey: false });
  // Generating with a creator's own API key, and registering one, are closed the same way; no key's prefix may reach the logs.
  assert.equal((await request("/v1/assist", "POST", { text: "京都 2泊3日" }, "")).status, 401);
  assert.equal((await request("/v1/account/key", "PUT", { key: "sk-ant-" + "x".repeat(40) }, "")).status, 401);
  secrets.push("sk-ant-");
  // Creators: the passkey logic is covered by unit tests; here, that the endpoints are behind CloudFront, refuse nonsense
  // without writing, and that only the IAM publisher lists them. No creator is enrolled, so nothing needs cleaning up.
  const creatorChallenge = await request("/v1/creators/challenge", "POST", {}, ""); assert.equal(creatorChallenge.status, 200);
  const { challenge } = await creatorChallenge.json(), nonsense = { clientDataJSON: "AAAA", authenticatorData: "AAAA" };
  // A link that is not usable is refused at the challenge, before a browser's OS would make a passkey for it.
  assert.equal((await request("/v1/creators/challenge", "POST", { secret: "A".repeat(43) }, "")).status, 401);
  assert.equal((await request("/v1/creators/register", "POST", { secret: "A".repeat(43), challenge, ...nonsense, publicKey: "AAAA", algorithm: -7 }, "")).status, 401);
  const refusedCreator = await request("/v1/creators/session", "POST", { challenge, id: "AAAA", ...nonsense, signature: "AAAA" }, "");
  assert.equal(refusedCreator.status, 401); assert.equal((await refusedCreator.json()).error, "サインインできませんでした");
  assert.equal((await request("/v1/creators/signout", "POST", {}, "")).status, 401);
  for (const action of ["enroll", "list", "revoke"]) assert.equal((await request(`/v1/creators/${action}`, "POST", action === "list" ? {} : { label: "x", confirm: true }, "")).status, 401);
  // #108: a delegation link needs a creator's cookie and passkey, taking one needs the trip's owner seat, and revoking a
  // delegated creator needs the cookie of the creator who delegated.
  assert.equal((await request("/v1/creators/enroll", "POST", { confirm: true, ownerOf: capsuleId }, "")).status, 401);
  assert.equal((await request(api("/creators/register"), "POST", { secret: "A".repeat(43), challenge, ...nonsense, publicKey: "AAAA", algorithm: -7 }, "")).status, 401);
  assert.equal((await request("/v1/creators/revoke", "POST", { creator: "nobody", confirm: true }, "")).status, 401);
  // A creator's trips nobody owns yet are theirs alone: without a creator's cookie there is nothing to list, take or delete.
  for (const body of [{}, { id: capsuleId, owner: true }, { id: capsuleId, purge: true, confirm: true }]) assert.equal((await request("/v1/creators/trips", "POST", body, "")).status, 401);
  // The IAM publisher reaches all three of its creator paths. Enroll without a name and revoke of nobody are refused by the
  // Host (not by the invoke's path allowlist, which would fail the invoke), and write nothing.
  const creators = await invoke(functionName, profile, region, { path: "/v1/creators/list", payload: {} });
  assert.equal(creators.statusCode, 200); assert.ok(Array.isArray(creators.body));
  assert.equal((await invoke(functionName, profile, region, { path: "/v1/creators/enroll", payload: { confirm: true } })).statusCode, 400);
  assert.equal((await invoke(functionName, profile, region, { path: "/v1/creators/revoke", payload: { creator: "nobody", confirm: true } })).statusCode, 404);
  // What the Host was built from is for the publisher alone (#103): over IAM it answers, over HTTP there is no such path.
  const version = await invoke(functionName, profile, region, { path: "/v1/version", payload: {} });
  assert.equal(version.statusCode, 200); assert.match(version.body.src, /^[a-f0-9]{40}(-dirty)?$/);
  assert.equal((await request("/v1/version", "POST", {}, "")).status, 404);
  // The operator lists every live capsule (this one among them, without its title) and terminates one, over IAM only: through
  // CloudFront, even with the owner's cookie, both are refused. A second disposable capsule is terminated, needing its id again.
  const capsules = await invoke(functionName, profile, region, { path: "/v1/capsules/list", payload: {} });
  assert.equal(capsules.statusCode, 200); assert.ok(capsules.body.some((c: { id: string | null }) => c.id === capsuleId));
  assert.ok(!JSON.stringify(capsules.body).includes(title)); assert.ok(capsules.body.every((c: object) => !("title" in c)));
  assert.equal((await request("/v1/capsules/list", "POST", {})).status, 401);
  assert.equal((await request(api("/terminate"), "POST", { id: capsuleId, confirm: true })).status, 401);
  const terminated = await invoke(functionName, profile, region, { payload: { ...seed, confirm: true } }); assert.equal(terminated.statusCode, 201); spare = terminated.body.id;
  // A cookie renamed for another capsule opens nothing there.
  assert.ok(owner.startsWith(`capsule_${capsuleId}=`));
  assert.equal((await request(`/v1/c/${spare}`, "GET", undefined, owner.replace(`capsule_${capsuleId}=`, `capsule_${spare}=`))).status, 401);
  assert.equal((await invoke(functionName, profile, region, { path: `/v1/c/${spare}/terminate`, payload: { id: capsuleId, confirm: true } })).statusCode, 400);
  assert.equal((await invoke(functionName, profile, region, { path: `/v1/c/${spare}/terminate`, payload: { id: spare, confirm: true } })).statusCode, 200);
  assert.equal((await refusedByHost.fetch(`${origin}/v1/c/${spare}`)).status, 410); spare = "";
  assert.ok(!(await invoke(functionName, profile, region, { path: "/v1/capsules/list", payload: {} })).body.some((c: { id: string | null }) => c.id === terminated.body.id));
  // The logs (#608): CloudFront's access log (us-east-1, aws/edge-logs.yaml) has every request with its address, path and status; the
  // Web Function's own log has the ones the Host refused with the capsule, the action and a reason. Neither may hold a cookie, a secret, a #k= or a title.
  // filter-log-events searches every stream of the group from `started`, and the CLI follows its pages to the end (empty ones included).
  const logLines = async (group: string, where = region) => {
    try { const r = await cliIn(where, "logs", "filter-log-events", "--log-group-name", group, "--start-time", String(started)) as { events?: Array<{ message: string }> }; return (r.events ?? []).map(e => e.message); }
    catch { throw new Error("ログを読めませんでした。プロファイルの権限を確認してください"); }
  };
  // CloudFront's field names, as the rows the checks below look for.
  const edgeRows = (rows: Array<Record<string, unknown>>) => rows.map(r => ({ ...r, ip: r["c-ip"], path: r["cs-uri-stem"], status: r["sc-status"], requestTime: r.timestamp }));
  // A line is JSON: CloudFront's own record, or the Web Function's wrapper (time, level, request id) around what console.log wrote.
  const json = (lines: string[]) => lines.flatMap(l => { try { const o = JSON.parse(l.slice(l.indexOf("{"))) as Record<string, unknown>; return [typeof o.message === "string" && o.message.startsWith("{") ? JSON.parse(o.message) as Record<string, unknown> : o]; } catch { return []; } });
  // The first trip's 403 and 429 are looked for. CloudFront's path holds no query (ui=2).
  const refusing = api("");
  const wanted = (rows: Array<Record<string, unknown>>) => ({
    login: rows.find(r => r.path === api("/sessions") && r.status === "401"),
    forbidden: rows.find(r => String(r.path).startsWith(refusing) && r.status === "403"),
    limited: rows.find(r => r.path === `${refusing}/footprints` && r.status === "429"),
  });
  let access: string[] = [], hostLog: string[] = [], lines = { login: undefined as unknown, forbidden: undefined as unknown, limited: undefined as unknown };
  // A line the Host wrote for a request it refused, with the viewer's address (CloudFront-Viewer-Address); the 401 is the one for this capsule's sessions.
  const hostRefused = (status: number) => json(hostLog).some(r => r.kind === "refused" && r.status === status && typeof r.ip === "string" && r.ip !== "unknown" && (status !== 401 || (r.capsule === capsuleId && r.action === "sessions")));
  for (let waited = 0; ; waited += 15000) {
    access = await logLines(`/capsule-host/${stackName}/cdn`, "us-east-1"); hostLog = await logLines(`/capsule-host/${stackName}/web.local`);
    lines = wanted(edgeRows(json(access)));
    if ((lines.login && lines.forbidden && lines.limited && hostRefused(401) && hostRefused(403) && hostRefused(429)) || waited >= 600000) break;
    await new Promise(r => setTimeout(r, 15000));
  }
  for (const [name, row] of Object.entries(lines)) {
    const r = row as Record<string, unknown> | undefined;
    assert.ok(r, `the access log has no ${name} line`);
    assert.ok(r.ip && r.path && r.status && r.requestTime, `the ${name} line lacks its address, path, status or time`);
    assert.ok(!Object.keys(r).some(k => /cookie/i.test(k)), "a cookie is in the access log");
  }
  for (const status of [401, 403, 429]) assert.ok(hostRefused(status), `the Host's log has no refused ${status} line`);
  const all = [...access, ...hostLog].join("\n");
  for (const secret of secrets) assert.ok(secret.length < 12 || !all.includes(secret.slice(0, 12)), "a capsule secret is in the logs");
  assert.ok(!all.includes("#k=") && !all.includes(title) && !all.includes(encodeURIComponent(title)), "a #k= or the title is in the logs");
  // Whose address the access log holds: CloudFront logs the viewer's own address, never one of its edges. Said as a word only.
  const ip = String((lines.login as Record<string, unknown>).ip);
  const edge = await (async () => {
    try {
      const ranges = (await (await fetch("https://ip-ranges.amazonaws.com/ip-ranges.json")).json()).prefixes as Array<{ ip_prefix: string; service: string }>;
      if (ip.includes(":")) return undefined;  // IPv6: not judged
      const num = (a: string) => a.split(".").reduce((n, o) => n * 256 + Number(o), 0);
      return ranges.some(p => p.service.startsWith("CLOUDFRONT") && (() => { const [base, bits] = p.ip_prefix.split("/"); const size = 2 ** (32 - Number(bits)); return Math.floor(num(ip) / size) === Math.floor(num(base!) / size); })());
    } catch { return undefined; }
  })();
  assert.ok(edge !== true, "the access log holds a CloudFront edge's address, not the viewer's");
  console.log(`access log address: ${edge === undefined ? "unknown" : "not an edge (viewer)"}`);
  // The daily stats (#1334): the Stats function counts each UTC day this run spanned from the same logs, and the day's line must count
  // this run's refusal, 4xx and 2xx, and hold no capsule id, viewer address, secret or title (src/aws-stats.ts, src/log-stats.ts).
  const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
  const statsDays = [...new Set([utcDay(started), utcDay(Date.now())])];
  for (const day of statsDays) await invoke(statsFunction, profile, region, { payload: { day } });
  // PutLogEvents answers before the line can be read back: a few short reads, not a new wait for the schedule.
  let statsByDay = new Map<string, DayStats>();
  for (let tries = 0; tries < 5 && !statsDays.every(day => statsByDay.has(day)); tries++) {
    if (tries) await new Promise(r => setTimeout(r, 3000));
    statsByDay = latestPerDay(await logLines(`/capsule-host/${stackName}/stats`));
  }
  const dayStats = statsDays.map(day => statsByDay.get(day));
  assert.ok(dayStats.every((s): s is DayStats => s !== undefined), "the stats group has no line for a day this run counted");
  const counted = (pick: (s: DayStats) => number) => (dayStats as DayStats[]).reduce((n, s) => n + pick(s), 0);
  assert.ok(counted(s => s.refused["footprint-interval"] ?? 0) >= 1, "the day's stats count no footprint-interval refusal");
  assert.ok(counted(s => s.actions.sessions?.["4xx"] ?? 0) >= 1, "the day's stats count no 4xx on sessions");
  assert.ok(counted(s => s.status["2xx"]) >= 1, "the day's stats count no 2xx");
  const viewerIp = String((lines.login as Record<string, unknown>).ip);
  for (const s of dayStats as DayStats[]) {
    const text = JSON.stringify(s);
    assert.ok(!text.includes(capsuleId) && !text.includes(viewerIp) && !text.includes(title), "the stats line holds an id, an address or the title");
    for (const secret of secrets) assert.ok(secret.length < 12 || !text.includes(secret.slice(0, 12)), "a capsule secret is in the stats line");
  }
  console.log("stats: counted, no id or address");
  console.log("AWS verification passed, on trips sealed by their owners right after claiming the seat: a member's role changed where it sits by the owner alone, the boards of docs/examples/, the first seal (409 画面を更新してください without ui=2 and 409 オーナーがこの旅行を暗号化するまで開けません for an invite, an edit and a footprint before the seal, opened back the same, listed as sealed), the trip key replaced after a member's revocation (every ciphertext of the next generation in the stored payload, the remaining member reading it, the revoked member's old key not opening it), the new owner asked after recover and keeping the key, a trip sealed under the owner's trip key (opened back the same, a participant's sealed post taken and item refused, theme.css and the operator's list as before, export 404, purged without a title), function URL direct 403 (always), generation and key registration closed without a creator, no CORS, OPTIONS refused, a cookie moved to another capsule refused, viewer/editor owner-only actions refused; CloudFront's access log and the Host's refused lines (401 / 403 / 429 with IP, path and status; no cookie, invite secret, #k= or title), owner approval, assets (app.js carrying its packages' notices), IAM-only publish, idempotent publish (a fresh owner link while the seat is free), edge-only API, seat binding, per-member revoke (its 401 saying the seat is gone, a signed-out copy's not), permissions, the owner's history of invites (not the editor's), an editor's own viewer invites (another role refused, issued, listed, named in the owner's list, revoked by it and not by a viewer), Origin, revision conflicts, no export, export.md or export.html on the host (404: the browser makes them), owner recovery, passkey endpoints, paste endpoints closed without a creator, creator endpoints (a delegation link closed without a creator, taken under the trip by its owner seat alone), the build read by the publisher only, operator list and terminate (IAM only, no title, 410 after), no revise text or check on the host (404: the browser revises a sealed trip), reordering a day (the host's time a placeholder, the end carried along; an item without a time given one), an item dropped by the owner (a participant 403, an unknown id 404), an item's end (saved, refused before its start), an item added after another (placed there, its time fitted; another day refused), the 準備 list and 費用メモ changed by the owner (not by a participant), a participant's 候補 rewritten and removed by the owner (not by the participant), a passkey check before the owner's important actions (428 on the cookie alone; reading and editing not asked), no passkey swapped in on the cookie alone, a member signing out (a copy of the cookie refused), creator sign-out closed without a cookie, trip keys put by the owner's browser (wrapped only; not in the table's stored payloads on dev; a participant refused), trip key handed over by confirmation codes (wrapped only), a member's own entry sealed as the screen seals it and read back by that member only (not in the owner's trip; on dev, not in the table's stored payloads either), the page's Permissions-Policy (the position open, the camera and microphone closed), the page files compressed (br / gzip), the footprint map's parts and both map files by range (206), a footprint left by a participant and an automatic one by the owner, read by the owner (no revision moved; the automatic one marked), refused to a viewer, who reads both after the participant's seat was revoked.");
} catch (err) {
  console.error(refusedByHost.report());   // before the cleanup below, whose own refusals would push out the ones that failed the run
  throw err;
} finally {
  // A failure here must not keep the first capsule from its purge below.
  if (sealedId) try { const r = await invoke(functionName, profile, region, { path: `/v1/c/${sealedId}/terminate`, payload: { id: sealedId, confirm: true } }); console.log([200, 410].includes(r.statusCode) ? "The sealed disposable capsule was terminated." : `The sealed disposable capsule was not terminated (${r.statusCode}); check it with aws/capsules.ts list.`); } catch (e) { console.log(`The sealed disposable capsule was not terminated: ${(e as Error).message}`); }
  if (spare) try { const r = await invoke(functionName, profile, region, { path: `/v1/c/${spare}/terminate`, payload: { id: spare, confirm: true } }); console.log([200, 410].includes(r.statusCode) ? "The second disposable capsule was terminated." : `The second disposable capsule was not terminated (${r.statusCode}); check it with aws/capsules.ts list.`); } catch (e) { console.log(`The second disposable capsule was not terminated (${e instanceof Error ? e.message : e}); check it with aws/capsules.ts list.`); }
  for (const url of unredeemed.reverse()) { if (!capsuleId || owner) break; try { owner = await join(url); } catch { /* replaced by the retry */ } }
  if (capsuleId && owner) { await stepUp(); const purged = await request(api("/purge"), "POST", { title }); assert.equal(purged.status, 200); assert.equal((await request(api(""))).status, 410); console.log("Disposable test capsule removed; subsequent access returns 410."); }
}
