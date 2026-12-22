import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { delta, diffPackages } from "../src/apidiff.ts";

function pkg(files: Record<string, string>, manifest: object = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "apidiff-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "p", types: "index.d.ts", ...manifest }));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

test("separates incompatible changes from additive ones", () => {
  const before = pkg({
    "index.d.ts": `export { Moved } from "./a";
      export declare function gone(): void;
      export declare function same(): void;
      export interface Store { get(): string; }
      export interface Opts { a: string; }
      export declare class Client { private x; run(): void; }`,
    "a.d.ts": "export type Moved = string;",
  });
  const after = pkg({
    "index.d.ts": `/** New docs. */
      export declare function same(): void;
      export type Moved = string;
      export interface Store { get(): string; put(): void; }
      export interface Opts { a: string; b?: string; }
      export declare class Client { private y; run(): void; stop(): void; }
      export declare const extra: number;`,
  });
  const diff = diffPackages(before, after);
  assert.deepEqual(
    diff.changes.map((c) => [c.kind, c.name, c.details]),
    [
      ["removed", "gone", []],
      ["changed", "Store", ["added required put"]],
    ],
  );
  assert.equal(diff.added, 1);
});

test("ignores the order of union members", () => {
  const types = (body: string) => pkg({ "index.d.ts": `export declare function f(p?: ${body}): void; export type T = { a: ${body} };` });
  assert.deepEqual(diffPackages(types("Span<any | 1> | Trace"), types("Trace | Span<1 | any>")).changes, []);
  assert.equal(diffPackages(types("Span | Trace"), types("Span | Other")).changes.length, 2);
});

test("reports removed entry points and contract changes", () => {
  const files = { "index.d.ts": "export {};", "b.d.ts": "export {};" };
  const before = pkg(files, {
    engines: { node: ">=20" },
    exports: { ".": { types: "./index.d.ts", require: "./i.cjs" }, "./b": { types: "./b.d.ts" } },
  });
  const after = pkg(files, { engines: { node: ">=22" }, exports: { ".": { types: "./index.d.ts" } } });
  const diff = diffPackages(before, after);
  assert.deepEqual(diff.removedEntries, ["./b"]);
  assert.deepEqual(diff.contract, ['engines.node: ">=20" -> ">=22"', ". can no longer be loaded with require()"]);
});

test("delta shows the difference inside long declarations", () => {
  const pad = "x".repeat(300);
  const out = delta(`${pad}: string; ${pad}`, `${pad}: number; ${pad}`);
  assert.match(out, /string.* -> .*number/);
  assert.ok(out.length < 250);
});
