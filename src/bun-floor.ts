// The oldest bun the local Host and the build run on. 1.4.5 is the release that fixed Bun.serve, fetch, TLS and the HTTP parser,
// and the local Host answers through that Bun.serve. Imported first by src/main.ts and aws/build.ts, so an older bun stops
// before it serves or builds anything. `bun run typecheck` holds the same version (package.json; src/bun-floor.test.ts keeps them equal).
export const floor = "1.4.5";
export const tooOld = (version: string): string | null =>
  Bun.semver.order(version, floor) < 0 ? `bun ${floor} 以上が要ります（今は ${version}）` : null;

const refusal = tooOld(Bun.version);
if (refusal) { console.error(refusal); process.exit(1); }
