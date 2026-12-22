import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import type { Usage } from "./types.ts";

const SOURCE = /\.[mc]?[jt]sx?$/;

/** Anonymous clone, so only public repositories work and no credential reaches the checkout. */
export function clone(repo: string, dir: string, ref: { branch?: string; sha?: string } = {}): string {
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "credential.helper=", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_TERMINAL_PROMPT: "0" },
      timeout: 5 * 60_000,
    }).trim();
  git("init", "-q", dir);
  git("-C", dir, "fetch", "-q", "--depth=1", `https://github.com/${repo}.git`, ref.sha ?? ref.branch ?? "HEAD");
  git("-C", dir, "checkout", "-q", "--detach", "FETCH_HEAD");
  return git("-C", dir, "rev-parse", "HEAD");
}

/** Symlinks are skipped: a cloned repo could point them at files outside the checkout. */
function readRegular(path: string, maxBytes = 20_000_000): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size <= maxBytes ? readFileSync(path, "utf8") : undefined;
}

export interface DependentInfo {
  baseline: string;
  peerRange?: string;
  checks: string[];
}

export function inspect(dir: string, pkg: string, requested?: string[]): DependentInfo {
  const manifest = JSON.parse(readRegular(join(dir, "package.json")) ?? "{}");
  const lock = readRegular(join(dir, "package-lock.json"));
  if (!lock) throw new Error("no package-lock.json at the repo root; only npm lockfiles are supported");
  const baseline = JSON.parse(lock).packages?.[`node_modules/${pkg}`]?.version;
  if (typeof baseline !== "string") throw new Error(`${pkg} is not in package-lock.json`);

  const scripts: Record<string, string> = manifest.scripts ?? {};
  const missing = requested?.filter((c) => !scripts[c]) ?? [];
  if (missing.length) throw new Error(`package.json has no script named ${missing.join(", ")}`);
  const unit = scripts["test:unit"] ? "test:unit" : "test";
  const checks = requested ?? ["typecheck", "build", unit].filter((c) => scripts[c]);
  return { baseline, peerRange: manifest.peerDependencies?.[pkg], checks };
}

export function usagesIn(text: string, file: string, pkg: string): Usage[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true);
  const out: Usage[] = [];
  const entryOf = (node: ts.Node | undefined) => {
    if (!node || !ts.isStringLiteralLike(node)) return undefined;
    if (node.text === pkg) return ".";
    return node.text.startsWith(`${pkg}/`) ? `.${node.text.slice(pkg.length)}` : undefined;
  };
  const add = (entry: string, name: string, node: ts.Node) =>
    out.push({ entry, name, file, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 });

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const entry = entryOf(node.moduleSpecifier);
      if (entry) {
        const clause = node.importClause;
        const bindings = clause?.namedBindings;
        if (clause?.name) add(entry, "default", node);
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) add(entry, (el.propertyName ?? el.name).text, el);
        } else if (bindings || !clause) add(entry, "*", node);
      }
    } else if (ts.isExportDeclaration(node)) {
      const entry = entryOf(node.moduleSpecifier);
      if (entry) {
        if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const el of node.exportClause.elements) add(entry, (el.propertyName ?? el.name).text, el);
        } else add(entry, "*", node);
      }
    } else if (ts.isImportTypeNode(node)) {
      const entry = ts.isLiteralTypeNode(node.argument) ? entryOf(node.argument.literal) : undefined;
      if (entry) {
        const first = node.qualifier?.getText().split(".")[0];
        add(entry, first ?? "*", node);
      }
    } else if (ts.isCallExpression(node)) {
      const dynamic =
        node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require");
      const entry = dynamic ? entryOf(node.arguments[0]) : undefined;
      if (entry) add(entry, "*", node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

export function findUsages(dir: string, pkg: string): Usage[] {
  const files = execFileSync("git", ["-C", dir, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\0");
  return files
    .filter((f) => SOURCE.test(f))
    .flatMap((f) => {
      const text = readRegular(join(dir, f), 1_000_000);
      return text?.includes(pkg) ? usagesIn(text, f, pkg) : [];
    });
}
