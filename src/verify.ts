import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { clone } from "./dependent.ts";
import type { CheckResult, VerifyRequest, VerifyResult } from "./types.ts";

const TIMEOUT_MS = 10 * 60_000;
const OUTPUT_LINES = 40;

/**
 * Runs third-party code. The environment is rebuilt from scratch so it can't
 * reach GITHUB_ENV, GITHUB_PATH or any token of the job.
 */
function run(cwd: string, command: string, args: string[]): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, HOME: homedir(), LANG: "C.UTF-8", CI: "true", NO_COLOR: "1", HUSKY: "0" },
    });
    let output = "";
    const collect = (chunk: Buffer) => (output = (output + chunk.toString()).slice(-200_000));
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const killGroup = () => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {}
    };
    const timer = setTimeout(() => {
      output += `\nTimed out after ${TIMEOUT_MS / 60_000} minutes`;
      killGroup();
    }, TIMEOUT_MS);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ ok: false, output: e.message });
    });
    child.on("exit", () => killGroup());
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, output: stripVTControlCharacters(output) });
    });
  });
}

const tail = (text: string, lines = OUTPUT_LINES) => text.trim().split("\n").slice(-lines).join("\n").slice(-6000);

async function verify(req: VerifyRequest, dir: string): Promise<VerifyResult> {
  const result: VerifyResult = { checks: [], peerConflict: false };
  clone(req.dependent, dir, { sha: req.sha });
  if (!req.checks.length) return result;

  const flags = ["--ignore-scripts", "--no-audit", "--no-fund"];
  const install = await run(dir, "npm", ["ci", ...flags]);
  if (!install.ok) return { ...result, error: `npm ci failed: ${tail(install.output, 3)}` };

  const baseline = new Map<string, boolean>();
  for (const check of req.checks) {
    baseline.set(check, (await run(dir, "npm", ["run", check])).ok);
    console.log(`${req.baseline} ${check}: ${baseline.get(check) ? "pass" : "fail"}`);
  }

  const add = ["install", "--no-save", ...flags, `${req.package}@${req.candidate}`];
  let upgrade = await run(dir, "npm", add);
  if (!upgrade.ok && upgrade.output.includes("ERESOLVE")) {
    result.peerConflict = true;
    upgrade = await run(dir, "npm", [...add, "--legacy-peer-deps"]);
  }
  if (!upgrade.ok) return { ...result, error: `installing ${req.candidate} failed: ${tail(upgrade.output, 3)}` };
  const installed = JSON.parse(readFileSync(join(dir, "node_modules", req.package, "package.json"), "utf8")).version;
  if (installed !== req.candidate) return { ...result, error: `npm installed ${installed} instead of ${req.candidate}` };

  for (const check of req.checks) {
    let attempt = await run(dir, "npm", ["run", check]);
    // One retry, so a flaky test isn't reported as a breaking release.
    if (!attempt.ok && baseline.get(check)) attempt = await run(dir, "npm", ["run", check]);
    console.log(`${req.candidate} ${check}: ${attempt.ok ? "pass" : "fail"}`);
    const entry: CheckResult = {
      name: check,
      baseline: baseline.get(check) ? "pass" : "fail",
      candidate: attempt.ok ? "pass" : "fail",
    };
    if (!attempt.ok) entry.output = tail(attempt.output);
    result.checks.push(entry);
  }
  return result;
}

const req = JSON.parse(process.env.VERIFY_REQUEST ?? "null") as VerifyRequest | null;
if (!req) throw new Error("VERIFY_REQUEST is not set");
const dir = mkdtempSync(join(tmpdir(), "verify-"));
let result: VerifyResult;
try {
  result = await verify(req, dir);
} catch (e) {
  result = { checks: [], peerConflict: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 500) };
} finally {
  rmSync(dir, { recursive: true, force: true });
}
if (result.error) console.log(result.error);
mkdirSync("out", { recursive: true });
writeFileSync(`out/verify-${req.index}.json`, JSON.stringify(result, null, 2));
