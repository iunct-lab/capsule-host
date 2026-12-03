import { createHash, createPublicKey, timingSafeEqual, verify, type KeyObject } from "node:crypto";

// Server-side WebAuthn checks for exactly what this app uses: attestation "none", user verification required, ES256 or RS256.
// The public key arrives as the SPKI from the browser's getPublicKey(), so no CBOR is parsed. Only the credential id and the
// public key are kept. Every failure is the same Error("passkey"): callers must not learn which check refused them.
export type Passkey = { id: string; publicKey: string; algorithm: -7 | -257; counter: number; created: number };
type Expected = { challenge: string; origin: string; rpId: string };
const UP = 0x01, UV = 0x04, AT = 0x40;
const refuse = (): never => { throw new Error("passkey"); };
const bytes = (value: string) => Buffer.from(value, "base64url");
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest();

function ceremony(type: string, clientDataJSON: Buffer, authenticatorData: Buffer, expected: Expected, flags: number) {
  let client: { type?: unknown; challenge?: unknown; origin?: unknown } | null;
  try { client = JSON.parse(clientDataJSON.toString("utf8")); } catch { return refuse(); }
  if (!client || typeof client !== "object") refuse();
  if (client!.type !== type || client!.challenge !== expected.challenge || client!.origin !== expected.origin) refuse();
  if (authenticatorData.length < 37 || !timingSafeEqual(authenticatorData.subarray(0, 32), sha256(expected.rpId))) refuse();
  if ((authenticatorData[32]! & flags) !== flags) refuse();
  return authenticatorData.readUInt32BE(33);
}
function publicKey(spki: string, algorithm: number): KeyObject {
  let key: KeyObject;
  try { key = createPublicKey({ key: bytes(spki), format: "der", type: "spki" }); } catch { return refuse(); }
  const matches = algorithm === -7 ? key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1" : algorithm === -257 && key.asymmetricKeyType === "rsa";
  return matches ? key : refuse();
}

export function verifyRegistration(input: { clientDataJSON: string; authenticatorData: string; publicKey: string; algorithm: number }, expected: Expected, now: number): Passkey {
  const data = bytes(input.authenticatorData), counter = ceremony("webauthn.create", bytes(input.clientDataJSON), data, expected, UP | UV | AT);
  publicKey(input.publicKey, input.algorithm);
  // Attested credential data: AAGUID (16) at 37, then the id's length (2) at 53 and the id itself.
  if (data.length < 55) refuse();
  const length = data.readUInt16BE(53);
  if (length < 1 || length > 1023 || data.length < 55 + length) refuse();
  return { id: data.subarray(55, 55 + length).toString("base64url"), publicKey: input.publicKey, algorithm: input.algorithm as -7 | -257, counter, created: now };
}

// Returns the counter to store. An authenticator that counts must move forward; one that never counts reports 0 every time.
export function verifyAssertion(input: { clientDataJSON: string; authenticatorData: string; signature: string }, expected: Expected, passkey: Passkey): number {
  const client = bytes(input.clientDataJSON), data = bytes(input.authenticatorData), counter = ceremony("webauthn.get", client, data, expected, UP | UV);
  let valid = false;
  try { valid = verify("sha256", Buffer.concat([data, sha256(client)]), publicKey(passkey.publicKey, passkey.algorithm), bytes(input.signature)); } catch { refuse(); }
  if (!valid || ((counter !== 0 || passkey.counter !== 0) && counter <= passkey.counter)) refuse();
  return counter;
}

// A passkey the browser made earlier and remembers (its credential id and public key), put on one more seat: what it owns is
// shown by an assertion of this ceremony's challenge: verifyAssertion checks the key's kind, the ceremony and the signature, as at sign-in.
// The id is not part of what is signed, which is no different from a registration: the attestation is "none". It is taken only
// in the one spelling and the length a registration stores (unpadded base64url with no stray bits, 1 to 1023 bytes), so two
// spellings of one id never pass a comparison of strings as two passkeys; the public key is held to one spelling as well.
export function verifyPossession(input: { id: string; clientDataJSON: string; authenticatorData: string; signature: string; publicKey: string; algorithm: number }, expected: Expected, now: number): Passkey {
  const id = bytes(input.id);
  if (id.length < 1 || id.length > 1023 || id.toString("base64url") !== input.id || bytes(input.publicKey).toString("base64url") !== input.publicKey) refuse();
  const passkey: Passkey = { id: input.id, publicKey: input.publicKey, algorithm: input.algorithm as -7 | -257, counter: 0, created: now };
  return { ...passkey, counter: verifyAssertion(input, expected, passkey) };
}

// Whether two stored passkeys are one credential: the same id and the same key, however each key string is spelled or encoded
// (a compressed or an uncompressed point, another DER). Both are parsed and their numbers compared (the JWK's x and y, or n and e):
// an exported DER keeps the form it was given on some runtimes. A key that does not parse is the same as nothing.
export function samePasskey(a: Passkey, b: Passkey): boolean {
  if (a.id !== b.id || a.algorithm !== b.algorithm) return false;
  try {
    const j = publicKey(a.publicKey, a.algorithm).export({ format: "jwk" }), k = publicKey(b.publicKey, b.algorithm).export({ format: "jwk" });
    const same = (x: unknown, y: unknown) => typeof x === "string" && x !== "" && x === y;
    return j.kty === k.kty && (j.kty === "EC" ? j.crv === k.crv && same(j.x, k.x) && same(j.y, k.y) : j.kty === "RSA" && same(j.n, k.n) && same(j.e, k.e));
  } catch { return false; }
}

export const rpIdOf = (origin: string) => new URL(origin).hostname;
