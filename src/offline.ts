// A trip as this browser keeps it, to be read when the host is out of reach (docs/ephemeral-trip-capsule.md §1.4): the host's
// answer as it came, ciphertext and all, in IndexedDB (`trip:<id>`, src/client.ts). Apart from the screen so that the rules of
// what is kept, for how long and when it is let go can be tested.
export type Kept = { savedAt: number; view: unknown };
// As long as a seat nobody uses lasts on the host.
export const OFFLINE_DAYS = 30;

// A trip not sealed yet is not kept: its words would be left plain on the device.
export const keepable = (view: { sealed?: unknown }) => Boolean(view.sealed);
// Reading needs no Anthropic API key, sealed or not.
export function trimmed<T extends { assistWrapped?: unknown }>({ assistWrapped, ...view }: T) { return view; }
// Read within the last 30 days by this device's clock, and before the trip's deletion. A copy without either is not one.
export function usable(kept: Kept, now: number): boolean {
  const purgeAt = (kept.view as { spec?: { lifecycle?: { purgeAt?: string } } } | undefined)?.spec?.lifecycle?.purgeAt;
  return now - kept.savedAt <= OFFLINE_DAYS * 86400000 && now < Date.parse(purgeAt ?? "");
}
// What a read of the trip means for the kept copy: out of reach, it stands in; the host's word that the seat or the trip is gone
// lets it go; any other answer does neither.
export function afterRead(outcome: number | "network"): "kept" | "drop" | "neither" {
  return outcome === "network" ? "kept" : [401, 404, 410].includes(outcome) ? "drop" : "neither";
}
