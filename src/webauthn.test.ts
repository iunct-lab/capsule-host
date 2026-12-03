import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeAuthenticator } from "./test-fixture";
import { rpIdOf, samePasskey, verifyAssertion, verifyPossession, verifyRegistration } from "./webauthn";

const origin = "https://trip.example", rpId = "trip.example", now = +new Date("2026-09-20T00:00:00Z");
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64url");

const expected = (challenge: string) => ({ challenge, origin, rpId });

describe("WebAuthn verification without dependencies", () => {
  test("a registration yields only the credential id and public key, and the passkey then authenticates", () => {
    for (const rsa of [false, true]) {
      const device = fakeAuthenticator({ rsa }), passkey = verifyRegistration(device.register("c1"), expected("c1"), now);
      expect(passkey).toEqual({ id: device.id, publicKey: expect.any(String), algorithm: rsa ? -257 : -7, counter: 0, created: now });
      device.setCounter(1);
      expect(verifyAssertion(device.assert("c2"), expected("c2"), passkey)).toBe(1);
    }
  });
  test("a different challenge is refused", () => {
    const device = fakeAuthenticator(), passkey = verifyRegistration(device.register("c1"), expected("c1"), now);
    expect(() => verifyRegistration(device.register("other"), expected("c1"), now)).toThrow("passkey");
    expect(() => verifyAssertion(device.assert("other"), expected("c2"), passkey)).toThrow("passkey");
  });
  test("a different origin is refused", () => {
    const device = fakeAuthenticator(), passkey = verifyRegistration(device.register("c1"), expected("c1"), now);
    expect(() => verifyRegistration(device.register("c1", { origin: "https://evil.example" }), expected("c1"), now)).toThrow("passkey");
    expect(() => verifyAssertion(device.assert("c2", { origin: "https://evil.example" }), expected("c2"), passkey)).toThrow("passkey");
  });
  test("a different RP ID is refused", () => {
    const device = fakeAuthenticator(), passkey = verifyRegistration(device.register("c1"), expected("c1"), now);
    expect(() => verifyRegistration(device.register("c1", { rpId: "evil.example" }), expected("c1"), now)).toThrow("passkey");
    expect(() => verifyAssertion(device.assert("c2", { rpId: "evil.example" }), expected("c2"), passkey)).toThrow("passkey");
  });
  test("user verification is required; a ceremony of the other type is refused", () => {
    const device = fakeAuthenticator(), passkey = verifyRegistration(device.register("c1"), expected("c1"), now);
    expect(() => verifyRegistration(device.register("c1", { flags: 0x41 }), expected("c1"), now)).toThrow("passkey");
    expect(() => verifyRegistration(device.register("c1", { flags: 0x05 }), expected("c1"), now)).toThrow("passkey"); // no attested credential data
    expect(() => verifyRegistration(device.register("c1", { flags: 0x44 }), expected("c1"), now)).toThrow("passkey"); // no user presence
    expect(() => verifyAssertion(device.assert("c2", { flags: 0x01 }), expected("c2"), passkey)).toThrow("passkey");
    expect(() => verifyAssertion(device.assert("c2", { type: "webauthn.create" }), expected("c2"), passkey)).toThrow("passkey");
    expect(() => verifyRegistration(device.register("c1", { type: "webauthn.get" }), expected("c1"), now)).toThrow("passkey");
  });
  test("a tampered signature or another device's key is refused", () => {
    const device = fakeAuthenticator(), other = generateKeyPairSync("ec", { namedCurve: "P-256" }), passkey = verifyRegistration(device.register("c1"), expected("c1"), now);
    const good = device.assert("c2"), bytes = Buffer.from(good.signature, "base64url"); bytes[bytes.length - 1]! ^= 1;
    expect(() => verifyAssertion({ ...good, signature: b64(bytes) }, expected("c2"), passkey)).toThrow("passkey");
    expect(() => verifyAssertion(device.assert("c2", { key: other.privateKey }), expected("c2"), passkey)).toThrow("passkey");
    // Signed data that was altered after signing.
    expect(() => verifyAssertion({ ...good, authenticatorData: device.assert("c2", { flags: 0x0d }).authenticatorData }, expected("c2"), passkey)).toThrow("passkey");
  });
  test("a counter that does not advance is refused", () => {
    const device = fakeAuthenticator(), passkey = { ...verifyRegistration(device.register("c1"), expected("c1"), now), counter: 5 };
    device.setCounter(5); expect(() => verifyAssertion(device.assert("c2"), expected("c2"), passkey)).toThrow("passkey");
    device.setCounter(0); expect(() => verifyAssertion(device.assert("c2"), expected("c2"), passkey)).toThrow("passkey");
    device.setCounter(6); expect(verifyAssertion(device.assert("c2"), expected("c2"), passkey)).toBe(6);
  });
  test("authenticators that never count (both 0) are accepted", () => {
    const device = fakeAuthenticator(), passkey = verifyRegistration(device.register("c1"), expected("c1"), now);
    expect(verifyAssertion(device.assert("c2"), expected("c2"), passkey)).toBe(0);
  });
  test("malformed input is refused without detail", () => {
    const device = fakeAuthenticator(), good = device.register("c1");
    expect(() => verifyRegistration({ ...good, publicKey: b64(randomBytes(40)) }, expected("c1"), now)).toThrow("passkey");
    expect(() => verifyRegistration({ ...good, algorithm: -8 }, expected("c1"), now)).toThrow("passkey");
    expect(() => verifyRegistration({ ...good, algorithm: -257 }, expected("c1"), now)).toThrow("passkey"); // an EC key declared as RSA
    const wrongCurve = generateKeyPairSync("ec", { namedCurve: "secp384r1" }).publicKey.export({ format: "der", type: "spki" });
    expect(() => verifyRegistration({ ...good, publicKey: b64(wrongCurve) }, expected("c1"), now)).toThrow("passkey"); // ES256 means P-256
    expect(() => verifyRegistration({ ...good, authenticatorData: b64(Buffer.from(good.authenticatorData, "base64url").subarray(0, 60)) }, expected("c1"), now)).toThrow("passkey");
    expect(() => verifyRegistration({ ...good, authenticatorData: b64(Buffer.from(good.authenticatorData, "base64url").subarray(0, 54)) }, expected("c1"), now)).toThrow("passkey"); // no room for the credential id
    // JSON that parses but is not an object must refuse like everything else, not throw its own error.
    for (const value of ["not json", "null", "1", '"x"', "[]"]) expect(() => verifyRegistration({ ...good, clientDataJSON: b64(Buffer.from(value)) }, expected("c1"), now)).toThrow("passkey");
    expect(() => verifyAssertion({ ...device.assert("c2"), clientDataJSON: b64(Buffer.from("null")) }, expected("c2"), verifyRegistration(good, expected("c1"), now))).toThrow("passkey");
  });
  test("the RP ID is the host name of the public origin", () => {
    expect(rpIdOf("https://d111111abcdef8.cloudfront.net")).toBe("d111111abcdef8.cloudfront.net");
    expect(rpIdOf("http://127.0.0.1:47840")).toBe("127.0.0.1");
  });
});

describe("a remembered passkey is shown by an assertion", () => {
  test("a right key's assertion is taken, and the passkey it makes works for sign-in", () => {
    for (const rsa of [false, true]) {
      const device = fakeAuthenticator({ rsa }), passkey = verifyPossession(device.remembered("p1"), expected("p1"), now);
      expect(passkey).toMatchObject({ id: device.id, algorithm: rsa ? -257 : -7, counter: 0, created: now });
      expect(verifyAssertion(device.assert("p2"), expected("p2"), passkey)).toBe(0);
    }
  });
  test("another key's signature, another challenge, another origin, no user verification, a type of -8 and a broken key are the same refusal", () => {
    const device = fakeAuthenticator(), other = generateKeyPairSync("ec", { namedCurve: "P-256" }), good = device.remembered("p1");
    expect(() => verifyPossession(device.remembered("p1", { key: other.privateKey }), expected("p1"), now)).toThrow("passkey");
    expect(() => verifyPossession({ ...good, publicKey: fakeAuthenticator().register("p1").publicKey }, expected("p1"), now)).toThrow("passkey"); // someone else's key for this signature
    expect(() => verifyPossession(good, expected("p2"), now)).toThrow("passkey");
    expect(() => verifyPossession(device.remembered("p1", { origin: "https://evil.example" }), expected("p1"), now)).toThrow("passkey");
    expect(() => verifyPossession(device.remembered("p1", { rpId: "evil.example" }), expected("p1"), now)).toThrow("passkey");
    expect(() => verifyPossession(device.remembered("p1", { flags: 0x01 }), expected("p1"), now)).toThrow("passkey");
    expect(() => verifyPossession(device.remembered("p1", { type: "webauthn.create" }), expected("p1"), now)).toThrow("passkey");
    expect(() => verifyPossession({ ...good, algorithm: -8 }, expected("p1"), now)).toThrow("passkey");
    expect(() => verifyPossession({ ...good, algorithm: -257 }, expected("p1"), now)).toThrow("passkey");
    expect(() => verifyPossession({ ...good, publicKey: b64(randomBytes(40)) }, expected("p1"), now)).toThrow("passkey");
  });
  test("the id is taken in the one spelling a registration stores: no padding, no stray bits, 1 to 1023 bytes", () => {
    const device = fakeAuthenticator(), expected = { challenge: "c2hhcmVk", origin: "https://trip.example", rpId: "trip.example" };
    const sent = device.remembered(expected.challenge);
    expect(verifyPossession(sent, expected, 1).id).toBe(device.id);
    // 20 bytes end in a character that carries 4 bits of the id and 2 unused ones: another last character decodes to the same bytes.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_", last = alphabet.indexOf(sent.id.at(-1)!);
    const stray = sent.id.slice(0, -1) + alphabet[last ^ 1];
    expect(Buffer.from(stray, "base64url").equals(Buffer.from(sent.id, "base64url"))).toBe(true);
    for (const id of [stray, sent.id + "=", "", Buffer.alloc(1024, 1).toString("base64url")]) expect(() => verifyPossession({ ...sent, id }, expected, 1)).toThrow("passkey");
    expect(verifyPossession({ ...sent, id: Buffer.alloc(1023, 1).toString("base64url") }, expected, 1).id.length).toBe(1364);
    // The public key in another spelling of the same bytes is refused as well.
    const keyLast = alphabet.indexOf(sent.publicKey.at(-1)!), spare = (Buffer.from(sent.publicKey, "base64url").length % 3) === 1 ? 4 : (Buffer.from(sent.publicKey, "base64url").length % 3) === 2 ? 2 : 0;
    if (spare) { const respelt = sent.publicKey.slice(0, -1) + alphabet[keyLast ^ 1]; expect(Buffer.from(respelt, "base64url").equals(Buffer.from(sent.publicKey, "base64url"))).toBe(true); expect(() => verifyPossession({ ...sent, publicKey: respelt }, expected, 1)).toThrow("passkey"); }
    expect(() => verifyPossession({ ...sent, publicKey: sent.publicKey + "=" }, expected, 1)).toThrow("passkey");
  });
  test("samePasskey: the same id and key material, however the key string is spelled; another key or id is another passkey", () => {
    const device = fakeAuthenticator(), other = fakeAuthenticator(), expected = { challenge: "c2hhcmVk", origin: "https://trip.example", rpId: "trip.example" };
    const a = verifyPossession(device.remembered(expected.challenge), expected, 1), b = verifyPossession(other.remembered(expected.challenge), expected, 1);
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_", respelt = a.publicKey.slice(0, -1) + alphabet[alphabet.indexOf(a.publicKey.at(-1)!) ^ 1];
    expect(Buffer.from(respelt, "base64url").equals(Buffer.from(a.publicKey, "base64url"))).toBe(true);
    expect(samePasskey(a, { ...a, counter: 7, created: 9 })).toBe(true);
    expect(samePasskey(a, { ...a, publicKey: respelt })).toBe(true);
    expect(samePasskey(a, { ...b, id: a.id })).toBe(false);
    expect(samePasskey(a, { ...a, id: b.id })).toBe(false);
    expect(samePasskey(a, { ...a, publicKey: "AAAA" })).toBe(false);
    // RS256: the same key is the same, another is not.
    const r = verifyPossession(fakeAuthenticator({ rsa: true }).remembered(expected.challenge), expected, 1), r2 = verifyPossession(fakeAuthenticator({ rsa: true }).remembered(expected.challenge), expected, 1);
    expect(samePasskey(r, { ...r })).toBe(true); expect(samePasskey(r, { ...r2, id: r.id })).toBe(false);
  });

  // One P-256 point as an SPKI with an uncompressed and with a compressed point: the same key in two encodings.
  const encodings = () => {
    const full = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "der", type: "spki" });
    const point = full.subarray(full.length - 65), compressed = Buffer.concat([Buffer.from("3039301306072a8648ce3d020106082a8648ce3d030107032200", "hex"), Buffer.from([2 + (point[64]! & 1)]), point.subarray(1, 33)]);
    return { full: full.toString("base64url"), compressed: compressed.toString("base64url") };
  };
  test("samePasskey: a compressed and an uncompressed point of one key are the same passkey", () => {
    const e = encodings(), of = (publicKey: string) => ({ id: "aWQ", publicKey, algorithm: -7 as const, counter: 0, created: 0 });
    expect(e.full).not.toBe(e.compressed);
    expect(samePasskey(of(e.full), of(e.compressed))).toBe(true);
    expect(samePasskey(of(e.full), of(encodings().compressed))).toBe(false);
  });
  // The deployed host runs on Node (aws/template.yaml), whose exported DER keeps the point's form: the same answer there.
  // The module is bundled to an .mjs first (no type stripping, no guessing of the module kind), and the child answers by its exit status.
  test.skipIf(!Bun.which("node"))("samePasskey on node: a compressed and an uncompressed point of one key are the same passkey", async () => {
    const e = encodings(), dir = mkdtempSync(join(tmpdir(), "capsule-host.webauthn."));
    try {
      const built = await Bun.build({ entrypoints: [join(import.meta.dir, "webauthn.ts")], target: "node", format: "esm", outdir: dir, naming: "[name].mjs" });
      expect(built.success).toBe(true);
      writeFileSync(join(dir, "same.mjs"), `import { samePasskey } from "./webauthn.mjs"; const p = k => ({ id: "aWQ", publicKey: k, algorithm: -7, counter: 0, created: 0 }); process.exit(samePasskey(p(${JSON.stringify(e.full)}), p(${JSON.stringify(e.compressed)})) ? 0 : 3);`);
      const run = Bun.spawnSync(["node", join(dir, "same.mjs")]);
      expect({ exit: run.exitCode, stderr: run.stderr.toString() }).toEqual({ exit: 0, stderr: "" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
