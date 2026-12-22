import type { ApiChange, ReleaseScan, Usage, Verdict, VerifyResult } from "./types.ts";

export function usagesOf(change: ApiChange, usages: Usage[]): Usage[] {
  return usages.filter((u) => u.name === change.name && change.entries.includes(u.entry));
}

/** False when unsure: with no dependent, or when it imports the whole module. */
export function isUnused(change: ApiChange, r: ReleaseScan): boolean {
  if (!r.sha || usagesOf(change, r.usages).length) return false;
  return !r.usages.some((u) => u.name === "*" && change.entries.includes(u.entry));
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/**
 * First match wins: breaking, suspect, unknown, clean. Missing evidence never
 * hides a signal, and never lets a release pass as clean.
 */
export function decide(r: ReleaseScan, verify: VerifyResult | undefined, errors: string[]): { verdict: Verdict; reasons: string[] } {
  const breaking: string[] = [];
  const suspect: string[] = [];
  const gaps = [...errors];

  for (const c of verify?.checks ?? []) {
    if (c.baseline === "fail") gaps.push(`\`${c.name}\` already fails on ${r.baseline}, so it can't be compared`);
    else if (c.candidate === "fail") breaking.push(`\`${c.name}\` passes on ${r.baseline} and fails on ${r.candidate}`);
  }
  if (r.verify) {
    if (!verify) gaps.push("the verification job produced no result");
    else if (verify.error) gaps.push(verify.error);
    else if (!verify.checks.length) gaps.push("the dependent repo has no typecheck, build or test script to run");
  }

  if (r.api) {
    for (const entry of r.api.removedEntries) {
      const used = r.usages.some((u) => u.entry === entry);
      (used ? breaking : suspect).push(`entry point ${entry} was removed${used ? " and is imported here" : ""}`);
    }
    const removed = r.api.changes.filter((c) => c.kind === "removed");
    const changed = r.api.changes.filter((c) => c.kind === "changed");
    const usedRemoved = removed.filter((c) => usagesOf(c, r.usages).length);
    const usedChanged = changed.filter((c) => usagesOf(c, r.usages).length);
    if (usedRemoved.length) breaking.push(`removed exports used here: ${usedRemoved.map((c) => c.name).join(", ")}`);
    // A changed signature is often compatible; the dependent's own checks decide whether it breaks.
    if (usedChanged.length) suspect.push(`changed exports used here: ${usedChanged.map((c) => c.name).join(", ")}`);
    const others = r.api.changes.filter((c) => !usagesOf(c, r.usages).length);
    if (others.length) {
      const note = others.every((c) => isUnused(c, r)) ? ", none imported by the dependent repo" : "";
      suspect.push(`${count(others.length, "other export")} removed or changed${note}`);
    }
    suspect.push(...r.api.contract);
  }
  if (r.outsidePeerRange) suspect.push(`${r.candidate} is outside the supported peer range ${r.outsidePeerRange}`);
  if (verify?.peerConflict) suspect.push("npm reports a peer dependency conflict");
  if (r.semverBreaking) suspect.push(`${r.baseline} -> ${r.candidate} is a breaking bump under semver`);
  if (r.notes.length) suspect.push(`${count(r.notes.length, "release note")} flagged for a removal, rename or breaking change`);

  const incomplete = gaps.map((g) => `Not checked: ${g}`);
  const verdict: Verdict = breaking.length ? "breaking" : suspect.length ? "suspect" : gaps.length ? "unknown" : "clean";
  return { verdict, reasons: [...breaking, ...suspect, ...incomplete] };
}
