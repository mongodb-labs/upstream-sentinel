import { readFileSync } from "node:fs";
import { parse } from "yaml";
import type { Mode, Target } from "./types.ts";

const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/;
const PACKAGE = /^(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._\/-]*$/;
const SCRIPT = /^[A-Za-z0-9_][A-Za-z0-9:._-]*$/;

function optional(value: unknown, pattern: RegExp, field: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new Error(`Invalid ${field}: ${JSON.stringify(value)}`);
  }
  return value;
}

/** Accepts owner/name or a github.com URL. */
function repo(value: unknown, field: string): string | undefined {
  const name =
    typeof value === "string"
      ? value.trim().replace(/^https:\/\/github\.com\//, "").replace(/(\.git)?\/?$/, "")
      : value;
  return optional(name, REPO, field);
}

export function toTarget(raw: Record<string, unknown>, defaults: Record<string, unknown> = {}): Target {
  const merged = { ...defaults, ...raw };
  const upstream = repo(merged.upstream, "upstream");
  if (!upstream) throw new Error("upstream is required");
  const pkg = optional(merged.package, PACKAGE, "package");
  const dependent = repo(merged.dependent, "dependent");
  if (dependent && !pkg) throw new Error(`${upstream}: dependent needs package to be set`);

  const keywords = (Array.isArray(merged.keywords) ? merged.keywords : [])
    .map((k) => String(k).trim())
    .filter(Boolean);
  if (!keywords.length && !pkg) throw new Error(`${upstream}: set keywords, package, or both`);

  const lookbackDays = Number(merged.lookback_days ?? 7);
  if (!(lookbackDays > 0 && lookbackDays <= 90)) throw new Error("lookback_days must be between 1 and 90");

  const checks = Array.isArray(merged.checks)
    ? merged.checks.map((c) => {
        const name = optional(c, SCRIPT, "check");
        if (!name) throw new Error("checks can't contain empty names");
        return name;
      })
    : undefined;

  return {
    id: [upstream, pkg ?? "", dependent ?? ""].join("|"),
    upstream,
    package: pkg,
    dependent,
    branch: optional(merged.branch, BRANCH, "branch"),
    checks,
    keywords,
    lookbackDays,
  };
}

export function parseConfig(text: string): Target[] {
  const doc = (parse(text) ?? {}) as { defaults?: Record<string, unknown>; targets?: Record<string, unknown>[] };
  if (!Array.isArray(doc.targets) || !doc.targets.length) throw new Error("Config has no targets");
  const targets = doc.targets.map((t) => toTarget(t, doc.defaults));
  if (new Set(targets.map((t) => t.id)).size !== targets.length) throw new Error("Config has duplicate targets");
  return targets;
}

/** Workflow inputs describe one ad-hoc target; without them the config file is used. */
export function loadTargets(env: NodeJS.ProcessEnv): { mode: Mode; targets: Target[] } {
  if (env.INPUT_UPSTREAM) {
    const target = toTarget({
      upstream: env.INPUT_UPSTREAM,
      package: env.INPUT_PACKAGE?.trim(),
      dependent: env.INPUT_DEPENDENT,
      keywords: (env.INPUT_KEYWORDS ?? "").split(","),
      lookback_days: env.INPUT_LOOKBACK_DAYS || undefined,
    });
    return { mode: "adhoc", targets: [target] };
  }
  if (env.INPUT_PACKAGE || env.INPUT_DEPENDENT || env.INPUT_KEYWORDS) {
    throw new Error("upstream is required when any other input is set");
  }
  return { mode: "scheduled", targets: parseConfig(readFileSync(env.WATCHER_CONFIG ?? "watcher.config.yml", "utf8")) };
}
