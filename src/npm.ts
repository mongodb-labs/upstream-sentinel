import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import semver from "semver";
import { request } from "./http.ts";

interface Packument {
  "dist-tags": Record<string, string>;
  time: Record<string, string>;
  versions: Record<string, { dist: { tarball: string; integrity?: string } }>;
}

export async function fetchPackument(name: string): Promise<Packument> {
  const res = await request(`https://registry.npmjs.org/${name.replace("/", "%2F")}`);
  if (!res.ok) throw new Error(`npm registry returned ${res.status} for ${name}`);
  return (await res.json()) as Packument;
}

/** Stable versions in (baseline, candidate], ascending. */
export function versionsBetween(all: string[], baseline: string, candidate: string): string[] {
  return all
    .filter((v) => semver.gt(v, baseline) && semver.lte(v, candidate))
    .filter((v) => !semver.prerelease(v) || v === candidate)
    .sort(semver.compare);
}

/** Major bump, or minor bump on 0.x, or any bump on 0.0.x. */
export function isSemverBreaking(baseline: string, candidate: string): boolean {
  return !semver.satisfies(candidate, `^${baseline}`, { includePrerelease: true });
}

/** Downloads and unpacks without running npm, so no package code executes. Returns the package directory. */
export async function unpack(packument: Packument, name: string, version: string, root: string): Promise<string> {
  const dist = packument.versions[version]?.dist;
  if (!dist) throw new Error(`${name}@${version} is not on npm`);
  const res = await request(dist.tarball);
  if (!res.ok) throw new Error(`Downloading ${name}@${version} failed with ${res.status}`);
  const data = Buffer.from(await res.arrayBuffer());
  const expected = dist.integrity?.split(/\s+/).find((i) => i.startsWith("sha512-"));
  if (expected && `sha512-${createHash("sha512").update(data).digest("base64")}` !== expected) {
    throw new Error(`${name}@${version} failed its integrity check`);
  }
  // Laid out as an installed package so self-referencing imports resolve.
  const dir = join(root, version, "node_modules", name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const tgz = join(root, `${version}.tgz`);
  writeFileSync(tgz, data);
  execFileSync("tar", ["-xzf", tgz, "-C", dir, "--strip-components=1"]);
  rmSync(tgz);
  return dir;
}
