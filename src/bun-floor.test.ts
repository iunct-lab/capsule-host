import { expect, test } from "bun:test";
import { floor, tooOld } from "./bun-floor";
import manifest from "../package.json";

test("a bun older than the floor is refused with the version it is, and the floor itself is not", () => {
  expect(tooOld("1.4.4")).toBe("bun 1.4.5 以上が要ります（今は 1.4.4）");
  expect(tooOld("1.3.99")).toBe("bun 1.4.5 以上が要ります（今は 1.3.99）");
  expect(tooOld("1.4.5")).toBeNull();
  expect(tooOld("1.5.0")).toBeNull();
});

test("the type check stops at the same version as the Host and the build", () => {
  expect(manifest.scripts.typecheck).toContain(`Bun.semver.order(Bun.version, "${floor}") < 0`);
  expect(manifest.scripts.typecheck).toContain(`bun ${floor} 以上が要ります`);
});
