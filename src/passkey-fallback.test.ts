import { describe, expect, test } from "bun:test";
import { FALLBACK_CAPABILITY, FALLBACK_NOTICE, FALLBACK_PATH, fallbackExtension, fallbackScreen, isFallbackError, isFallbackPage, refusedFallbackUrl } from "./passkey-fallback";

describe("passkey fallback", () => {
  test("a browser that supports the extension gets the fixed URL of this origin", () => {
    expect(fallbackExtension({ [FALLBACK_CAPABILITY]: true }, "https://host.example")).toEqual({ crossDeviceFallbackUrl: `https://host.example${FALLBACK_PATH}` });
  });

  test("a browser that does not support it, or cannot say, gets no extension", () => {
    expect(fallbackExtension({ [FALLBACK_CAPABILITY]: false }, "https://host.example")).toEqual({});
    expect(fallbackExtension({ conditionalGet: true }, "https://host.example")).toEqual({});
    expect(fallbackExtension({}, "https://host.example")).toEqual({});
    expect(fallbackExtension(undefined, "https://host.example")).toEqual({});
  });

  test("the fallback URL names no trip and no secret", () => {
    const here = new URL("https://host.example/c/trip0123abcd?x=1#k=linkSecret&t=tripSecret");
    const asked = fallbackExtension({ [FALLBACK_CAPABILITY]: true }, here.origin).crossDeviceFallbackUrl!;
    expect(asked.startsWith("https://host.example/")).toBe(true);
    for (const leak of ["trip0123abcd", "/c/", "#", "linkSecret", "tripSecret", "k="]) expect(asked).not.toContain(leak);
    // It is the page the host draws without a trip.
    const there = new URL(asked);
    expect(isFallbackPage(there)).toBe(true);
    expect(there.hash).toBe("");
  });

  test("only the extension's own refusal is a fallback error", () => {
    expect(isFallbackError(Object.assign(new Error("x"), { name: "WebAuthnOperationException", operationError: "cross-device-fallback" }))).toBe(true);
    expect(isFallbackError(Object.assign(new Error("x"), { name: "NotAllowedError" }))).toBe(false);
    expect(isFallbackError(Object.assign(new Error("x"), { name: "WebAuthnOperationException", operationError: "other" }))).toBe(false);
    expect(isFallbackError(Object.assign(new Error("x"), { operationError: "cross-device-fallback" }))).toBe(false);
    expect(isFallbackError(null)).toBe(false);
    expect(isFallbackError("cross-device-fallback")).toBe(false);
  });

  test("only the top path with the fixed query is the fallback page", () => {
    expect(isFallbackPage({ pathname: "/", search: "?passkey=elsewhere" })).toBe(true);
    expect(isFallbackPage({ pathname: "/", search: "" })).toBe(false);
    expect(isFallbackPage({ pathname: "/", search: "?passkey=other" })).toBe(false);
    expect(isFallbackPage({ pathname: "/c/abc", search: "?passkey=elsewhere" })).toBe(false);
  });

  test("the screen says the trip's passkey is missing and what to do", () => {
    const html = fallbackScreen();
    expect(html).toContain("<h1>この端末には、この旅行のパスキーがありません</h1>");
    expect(html).toContain("招待リンク");
    expect(html).toContain("オーナーに新しい招待を頼んでください");
    expect(html).not.toContain("creator-login");
  });

  test("a URL the browser will not take is told apart: only a SecurityError, and only when the extension was sent", () => {
    const sent = fallbackExtension({ [FALLBACK_CAPABILITY]: true }, "http://localhost:47840"), refusal = new DOMException("not https", "SecurityError");
    expect(refusedFallbackUrl(refusal, sent)).toBe(true);
    expect(refusedFallbackUrl(refusal, {})).toBe(false);
    expect(refusedFallbackUrl(new DOMException("cancelled", "NotAllowedError"), sent)).toBe(false);
    expect(refusedFallbackUrl(Object.assign(new Error("x"), { name: "WebAuthnOperationException", operationError: "cross-device-fallback" }), sent)).toBe(false);
    expect(refusedFallbackUrl(null, sent)).toBe(false);
  });

  test("the notice on the PC tells the phone's next step", () => {
    expect(FALLBACK_NOTICE).toBe("スマホに、この旅行のパスキーがありませんでした。スマホで開いた案内に沿って、届いた招待リンクをスマホで開いてください。");
  });
});
