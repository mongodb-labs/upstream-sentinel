import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import semver from "semver";
import { diffPackages } from "./apidiff.ts";
import { loadTargets } from "./config.ts";
import { clone, findUsages, inspect } from "./dependent.ts";
import { scanMentions } from "./mentions.ts";
import { scanNotes } from "./notes.ts";
import { fetchPackument, isSemverBreaking, unpack, versionsBetween } from "./npm.ts";
import { readState, targetState } from "./state.ts";
import type { ReleaseScan, Scan, State, Target, TargetScan, TargetState } from "./types.ts";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 300);

async function scanRelease(
  target: Target,
  index: number,
  state: TargetState,
  work: string,
  errors: string[],
): Promise<ReleaseScan> {
  const pkg = target.package!;
  const packument = await fetchPackument(pkg);
  const candidate = packument["dist-tags"].latest;
  if (!candidate) throw new Error(`${pkg} has no latest version`);

  let baseline: string;
  let sha: string | undefined;
  let peerRange: string | undefined;
  let checks: string[] = [];
  let usages: ReleaseScan["usages"] = [];
  if (target.dependent) {
    const dir = join(work, "dependent");
    sha = clone(target.dependent, dir, { branch: target.branch });
    ({ baseline, peerRange, checks } = inspect(dir, pkg, target.checks));
    usages = findUsages(dir, pkg);
  } else {
    // With no dependent there is no lockfile, so compare with the last release evaluated.
    const stable = Object.keys(packument.versions).filter((v) => !semver.prerelease(v) && semver.lt(v, candidate));
    baseline = state.verdicts.at(-1)?.candidate ?? stable.sort(semver.compare).at(-1) ?? candidate;
  }

  const release: ReleaseScan = {
    package: pkg,
    baseline,
    candidate,
    publishedAt: packument.time[candidate],
    versions: versionsBetween(Object.keys(packument.versions), baseline, candidate),
    upToDate: semver.lte(candidate, baseline),
    sha,
    usages,
    notes: [],
    versionsWithoutNotes: [],
    semverBreaking: false,
  };
  if (release.upToDate) return release;

  release.semverBreaking = isSemverBreaking(baseline, candidate);
  if (peerRange && !semver.satisfies(candidate, peerRange)) release.outsidePeerRange = peerRange;
  release.cached = state.verdicts.find(
    (v) =>
      v.package === pkg &&
      v.baseline === baseline &&
      v.candidate === candidate &&
      v.sha === sha &&
      !v.reasons.some((r) => r.startsWith("Not checked:")),
  );

  try {
    Object.assign(release, await scanNotes(target.upstream, pkg, release.versions));
  } catch (e) {
    errors.push(`release notes: ${message(e)}`);
  }
  try {
    const root = join(work, "npm");
    const [before, after] = await Promise.all([
      unpack(packument, pkg, baseline, root),
      unpack(packument, pkg, candidate, root),
    ]);
    release.api = diffPackages(before, after);
  } catch (e) {
    errors.push(`API diff: ${message(e)}`);
  }
  if (target.dependent && sha && !release.cached) {
    release.verify = { index, package: pkg, dependent: target.dependent, sha, baseline, candidate, checks };
  }
  return release;
}

async function scanTarget(target: Target, index: number, state: State, startedAt: Date): Promise<TargetScan> {
  const result: TargetScan = { target, mentions: [], errors: [] };
  const previous = targetState(state, target.id);
  if (target.keywords.length) {
    try {
      const { mentions, checkpoint, truncated } = await scanMentions(target, structuredClone(previous), startedAt);
      Object.assign(result, { mentions, checkpoint });
      if (truncated) result.errors.push(`mentions: too many updates to read in one run, covered up to ${checkpoint}`);
    } catch (e) {
      result.errors.push(`mentions: ${message(e)}`);
    }
  }
  if (target.package) {
    const work = mkdtempSync(join(tmpdir(), "watcher-"));
    try {
      const errors: string[] = [];
      result.release = await scanRelease(target, index, previous, work, errors);
      result.errors.push(...errors);
    } catch (e) {
      result.errors.push(`release: ${message(e)}`);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  return result;
}

const { mode, targets } = loadTargets(process.env);
const startedAt = new Date();
const state: State = mode === "scheduled" ? await readState() : { version: 1, targets: {} };
const scan: Scan = {
  mode,
  requestId: process.env.INPUT_REQUEST_ID || undefined,
  notify: process.env.INPUT_NOTIFY !== "false",
  startedAt: startedAt.toISOString(),
  targets: [],
};
for (const [index, target] of targets.entries()) {
  console.log(`Scanning ${target.id}`);
  const result = await scanTarget(target, index, state, startedAt);
  for (const e of result.errors) console.log(`  error: ${e}`);
  console.log(`  ${result.mentions.length} mentions; ${result.release ? `${result.release.baseline} -> ${result.release.candidate}` : "no release data"}`);
  scan.targets.push(result);
}

mkdirSync("out", { recursive: true });
writeFileSync("out/scan.json", JSON.stringify(scan, null, 2));
const matrix = scan.targets.flatMap((t) => t.release?.verify ?? []);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify(matrix)}\n`);
