import { existsSync, readFileSync } from "node:fs";
import type { TargetReport } from "./render.ts";
import { targetState } from "./state.ts";
import type { State, TargetScan, VerifyResult } from "./types.ts";
import { decide } from "./verdict.ts";

/** The file comes from a job that ran third-party code, so its shape is checked before use. */
function parseVerify(text: string): VerifyResult {
  const raw = JSON.parse(text);
  const status = (v: unknown) => (v === "pass" ? "pass" : "fail");
  return {
    peerConflict: raw.peerConflict === true,
    error: raw.error === undefined ? undefined : String(raw.error).slice(0, 500),
    checks: (Array.isArray(raw.checks) ? raw.checks : []).slice(0, 20).map((c: any) => ({
      name: String(c.name).slice(0, 80),
      baseline: status(c.baseline),
      candidate: status(c.candidate),
      output: c.output === undefined ? undefined : String(c.output).slice(0, 6000),
    })),
  };
}

export function assess(scan: TargetScan, state: State): TargetReport {
  const { release } = scan;
  if (!release || release.upToDate) return { scan, reasons: [], verdictIsNews: false };
  const file = `out/verify-${release.verify?.index}.json`;
  let verify: VerifyResult | undefined;
  if (release.verify && existsSync(file)) {
    try {
      verify = parseVerify(readFileSync(file, "utf8"));
    } catch {
      verify = { checks: [], peerConflict: false, error: "the verification result was unreadable" };
    }
  }
  const errors = scan.errors.filter((e) => !e.startsWith("mentions:"));
  const { verdict, reasons } = release.cached ?? decide(release, verify, errors);
  const last = targetState(state, scan.target.id).verdicts.findLast(
    (v) => v.baseline === release.baseline && v.candidate === release.candidate,
  );
  return { scan, verdict, reasons, verify, verdictIsNews: last?.verdict !== verdict };
}
