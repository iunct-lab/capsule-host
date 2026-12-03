// The trips this browser has joined, as the top page lists them (localStorage `capsules`, src/client.ts).
export type Joined = { id: string; title: string; startsOn: string; endsOn: string; purgeAt: string; passkey?: string; made?: true };
// The ones past their deletion time: the host has deleted them or will at its next sweep, so this browser forgets them.
export function expiredIn(list: Joined[], now: number): string[] { return list.filter(t => !(+new Date(t.purgeAt) > now)).map(t => t.id); }
// A trip's row as this browser lists it after reading the trip: the title it opened, kept on this browser only (docs/ephemeral-trip-capsule.md §1.4).
// `passkey`: the credential ID of the passkey this browser last used on the seat, which forgetTrip tells the OS to drop; the host never returns it, so the previous row's is kept.
// Not opened (no key, or the wrong one): the title last opened here, else a fixed word, never the ciphertext. The dates are always the ones just read.
export function listedRow(prev: Joined | undefined, now: Joined, opened: boolean): Joined { return { ...now, title: opened ? now.title : prev?.title ?? "暗号化した旅行", ...(now.passkey ?? prev?.passkey ? { passkey: now.passkey ?? prev?.passkey } : {}), ...(prev?.made && (now.passkey ?? prev.passkey) === prev.passkey ? { made: true as const } : {}) }; }
// `made`: this browser made that passkey for this row's seat and has put it on no other seat since. Only such a passkey is ever
// told to the OS as gone (droppable): one that came any other way (a return by passkey, a check, the remembered passkey proved on
// this seat) may sit on seats this browser does not list, and the host never answers across trips.
// A row's passkey after the host took it: "made" for this seat, "kept" (the remembered one, proved here: from now on it is on more
// than one seat, so no row calls it made), or "used" (a return or a check, which says nothing new about where else it sits).
export function withPasskey(list: Joined[], trip: string, credentialId: string, how: "made" | "kept" | "used"): Joined[] {
  return (how === "kept" ? shared(list, credentialId) : list).map(({ made, ...t }) => t.id === trip
    ? { ...t, passkey: credentialId, ...(how === "made" || how === "used" && made && t.passkey === credentialId ? { made: true as const } : {}) }
    : { ...t, ...(made ? { made: true as const } : {}) });
}
// A passkey about to be put on one more seat: no row calls it made for its seat alone from here on. Said before the host is
// asked, since the host may take it and the answer be lost.
export function shared(list: Joined[], credentialId: string): Joined[] { return list.map(({ made, ...t }) => ({ ...t, ...(made && t.passkey !== credentialId ? { made: true as const } : {}) })); }
// The one rule for telling the OS to drop a passkey (src/client.ts forgetPasskeyInOs), asked when `trip`'s seat no longer takes
// `credentialId`: its row calls it made, no other row names it, and it is not the passkey this device remembers for new seats (`member-passkey`).
export function droppable(list: Joined[], trip: string, credentialId: string, remembered?: string): boolean {
  return remembered !== credentialId && list.some(t => t.id === trip && t.passkey === credentialId && t.made === true) && !list.some(t => t.id !== trip && t.passkey === credentialId);
}
