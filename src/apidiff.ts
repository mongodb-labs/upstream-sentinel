import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import type { ApiChange, ApiDiff } from "./types.ts";

interface Member {
  text: string;
  optional: boolean;
}
interface Shape {
  text: string;
  /** Type parameters and heritage; only set together with members. */
  header?: string;
  members?: Map<string, Member>;
  /** Consumers can implement or construct it, so a new required member can break them. */
  implementable: boolean;
}
type Surface = Map<string, Map<string, Shape>>;
type Manifest = Record<string, any>;

const DTS = /\.d\.[mc]?ts$/;
const printer = ts.createPrinter({ removeComments: true });

/** Prints on one line with union members sorted, because their order carries no meaning. */
function print(node: ts.Node): string {
  const source = node.getSourceFile();
  const text = (n: ts.Node) => printer.printNode(ts.EmitHint.Unspecified, n, source).replace(/\s+/g, " ").trim();
  const { transformed, dispose } = ts.transform(node, [
    (context) => (root) => {
      const visit = (n: ts.Node): ts.Node => {
        const visited = ts.visitEachChild(n, visit, context);
        if (!ts.isUnionTypeNode(visited)) return visited;
        const sorted = visited.types.map((t) => [text(t), t] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return ts.factory.createUnionTypeNode(sorted.map(([, t]) => t));
      };
      return visit(root);
    },
  ]);
  const out = text(transformed[0]!);
  dispose();
  return out;
}

function typesOf(value: unknown): string | undefined {
  if (typeof value === "string") return DTS.test(value) ? value : undefined;
  if (Array.isArray(value)) return value.map(typesOf).find(Boolean);
  if (!value || typeof value !== "object") return undefined;
  const conditions = value as Record<string, unknown>;
  for (const key of ["types", "import", "node", "default", "require"]) {
    const found = typesOf(conditions[key]);
    if (found) return found;
  }
  return undefined;
}

function exportMap(manifest: Manifest): Record<string, unknown> {
  const exp = manifest.exports;
  if (exp === undefined || exp === null) return { ".": { types: manifest.types ?? manifest.typings ?? "index.d.ts" } };
  if (typeof exp === "object" && !Array.isArray(exp) && Object.keys(exp).some((k) => k.startsWith("."))) return exp;
  return { ".": exp };
}

function entryPoints(dir: string, manifest: Manifest): Map<string, string> {
  const out = new Map<string, string>();
  for (const [entry, value] of Object.entries(exportMap(manifest))) {
    if (entry.includes("*")) continue;
    let types = typesOf(value) ?? (entry === "." ? (manifest.types ?? manifest.typings) : undefined);
    if (!types) {
      const js = JSON.stringify(value)?.match(/"(\.\/[^"]+)\.([mc]?)js"/);
      if (js) types = `${js[1]}.d.${js[2]}ts`;
    }
    if (types && existsSync(join(dir, types))) out.set(entry, join(dir, types));
  }
  return out;
}

const hasModifier = (node: ts.Node, kind: ts.SyntaxKind) =>
  ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some((m) => m.kind === kind));

function memberName(node: ts.Node): string {
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if (ts.isConstructSignatureDeclaration(node)) return "new()";
  if (ts.isCallSignatureDeclaration(node)) return "call()";
  if (ts.isIndexSignatureDeclaration(node)) return "[index]";
  const name = (node as ts.NamedDeclaration).name;
  return name ? name.getText() : print(node);
}

function shapeOf(declarations: readonly ts.Declaration[]): Shape {
  const text = declarations.map(print).sort().join("\n");
  const members = new Map<string, Member>();
  const headers: string[] = [];
  let implementable = false;
  for (const decl of declarations) {
    let nodes: readonly ts.Node[];
    if (ts.isInterfaceDeclaration(decl) || ts.isClassDeclaration(decl)) {
      nodes = decl.members;
      headers.push([...(decl.typeParameters ?? []), ...(decl.heritageClauses ?? [])].map(print).join(" "));
      implementable ||= ts.isInterfaceDeclaration(decl) || hasModifier(decl, ts.SyntaxKind.AbstractKeyword);
    } else if (ts.isEnumDeclaration(decl)) {
      nodes = decl.members;
    } else if (ts.isTypeAliasDeclaration(decl) && ts.isTypeLiteralNode(decl.type)) {
      nodes = decl.type.members;
      headers.push((decl.typeParameters ?? []).map(print).join(" "));
      implementable = true;
    } else {
      return { text, implementable: false };
    }
    for (const node of nodes) {
      if (hasModifier(node, ts.SyntaxKind.PrivateKeyword)) continue;
      const nodeName = (node as ts.NamedDeclaration).name;
      if (nodeName && ts.isPrivateIdentifier(nodeName)) continue;
      const name = memberName(node);
      const previous = members.get(name);
      members.set(name, {
        text: previous ? `${previous.text} ${print(node)}` : print(node),
        optional: Boolean((node as ts.PropertySignature).questionToken),
      });
    }
  }
  return { text, header: headers.sort().join("|"), members, implementable };
}

function readSurface(entries: Map<string, string>): Surface {
  const program = ts.createProgram([...entries.values()], {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ESNext,
    noLib: true,
    types: [],
  });
  const checker = program.getTypeChecker();
  const surface: Surface = new Map();
  for (const [entry, file] of entries) {
    const names = new Map<string, Shape>();
    const source = program.getSourceFile(file);
    const symbol = source && checker.getSymbolAtLocation(source);
    for (const exported of symbol ? checker.getExportsOfModule(symbol) : []) {
      const target =
        exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      const declarations = target.declarations ?? exported.declarations ?? [];
      names.set(exported.name, shapeOf(declarations));
    }
    surface.set(entry, names);
  }
  return surface;
}

const CONTEXT = 30;

/** Trims the shared start and end so long declarations show only the part that differs. */
export function delta(before: string, after: string): string {
  const shortest = Math.min(before.length, after.length);
  let start = 0;
  while (start < shortest && before[start] === after[start]) start++;
  let end = 0;
  while (end < shortest - start && before.at(-1 - end) === after.at(-1 - end)) end++;
  const from = Math.max(0, start - CONTEXT);
  const show = (text: string) => {
    const to = Math.min(text.length, text.length - end + CONTEXT);
    const part = text.slice(from, Math.min(to, from + 160));
    return `${from ? "..." : ""}${part}${from + part.length < text.length ? "..." : ""}`;
  };
  return `${show(before)} -> ${show(after)}`;
}

/** Returns what makes `after` potentially incompatible; empty when the change is additive. */
function compareShapes(before: Shape, after: Shape): string[] {
  if (before.text === after.text) return [];
  if (!before.members || !after.members) return [delta(before.text, after.text)];
  const details: string[] = [];
  if (before.header !== after.header) details.push("type parameters or base types changed");
  for (const [name, member] of before.members) {
    const next = after.members.get(name);
    if (!next) details.push(`removed ${name}`);
    else if (next.text !== member.text) details.push(`${name}: ${delta(member.text, next.text)}`);
  }
  if (after.implementable) {
    for (const [name, member] of after.members) {
      if (!before.members.has(name) && !member.optional) details.push(`added required ${name}`);
    }
  }
  return details;
}

function compareManifests(before: Manifest, after: Manifest): string[] {
  const out: string[] = [];
  const changed = (label: string, a: unknown, b: unknown) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) out.push(`${label}: ${JSON.stringify(a) ?? "unset"} -> ${JSON.stringify(b) ?? "unset"}`);
  };
  changed("engines.node", before.engines?.node, after.engines?.node);
  changed("type", before.type, after.type);
  const peersBefore = before.peerDependencies ?? {};
  const peersAfter = after.peerDependencies ?? {};
  for (const name of new Set([...Object.keys(peersBefore), ...Object.keys(peersAfter)])) {
    if (!(name in peersBefore) && after.peerDependenciesMeta?.[name]?.optional) continue;
    if (!(name in peersAfter)) continue;
    changed(`peer ${name}`, peersBefore[name], peersAfter[name]);
  }
  const bins = (m: Manifest) => (typeof m.bin === "string" ? [String(m.name)] : Object.keys(m.bin ?? {}));
  for (const bin of bins(before)) if (!bins(after).includes(bin)) out.push(`removed bin ${bin}`);
  const mapAfter = exportMap(after);
  for (const [entry, value] of Object.entries(exportMap(before))) {
    if (JSON.stringify(value)?.includes('"require"') && entry in mapAfter && !JSON.stringify(mapAfter[entry])?.includes('"require"')) {
      out.push(`${entry} can no longer be loaded with require()`);
    }
  }
  return out;
}

export function diffPackages(beforeDir: string, afterDir: string): ApiDiff {
  const before = JSON.parse(readFileSync(join(beforeDir, "package.json"), "utf8")) as Manifest;
  const after = JSON.parse(readFileSync(join(afterDir, "package.json"), "utf8")) as Manifest;
  const entriesBefore = entryPoints(beforeDir, before);
  if (!entriesBefore.size) throw new Error("The package ships no type declarations to compare");
  const surfaceBefore = readSurface(entriesBefore);
  const surfaceAfter = readSurface(entryPoints(afterDir, after));

  const mapAfter = exportMap(after);
  const removedEntries = Object.keys(exportMap(before)).filter((e) => !(e in mapAfter));
  const changes = new Map<string, ApiChange>();
  let added = 0;
  const record = (kind: ApiChange["kind"], entry: string, name: string, details: string[]) => {
    const key = JSON.stringify([kind, name, details]);
    const existing = changes.get(key);
    if (existing) existing.entries.push(entry);
    else changes.set(key, { kind, name, entries: [entry], details });
  };
  for (const [entry, names] of surfaceBefore) {
    if (removedEntries.includes(entry)) continue;
    const next = surfaceAfter.get(entry);
    if (!next) throw new Error(`No type declarations found for ${entry} in the new version`);
    for (const [name, shape] of names) {
      const other = next.get(name);
      if (!other) record("removed", entry, name, []);
      else {
        const details = compareShapes(shape, other);
        if (details.length) record("changed", entry, name, details);
      }
    }
    for (const name of next.keys()) if (!names.has(name)) added++;
  }
  return { changes: [...changes.values()], added, contract: compareManifests(before, after), removedEntries };
}
