import { expect, test } from "bun:test";
import { canInstall, canLinkManifest } from "./device";

test("canInstall: only where navigator.install exists and the page is not already the installed app", () => {
  expect(canInstall({ install: () => Promise.resolve() }, false)).toBe(true);
  expect(canInstall({ install: () => Promise.resolve() }, true)).toBe(false);
  expect(canInstall({}, false)).toBe(false);
  expect(canInstall({ install: "yes" }, false)).toBe(false);
});

test("canLinkManifest: everywhere but the installed app and Safari (the browser with navigator.standalone)", () => {
  expect(canLinkManifest({}, false)).toBe(true);
  expect(canLinkManifest({ install: () => Promise.resolve() }, false)).toBe(true);
  expect(canLinkManifest({ standalone: false }, false)).toBe(false);
  expect(canLinkManifest({ standalone: true }, false)).toBe(false);
  expect(canLinkManifest({}, true)).toBe(false);
});
