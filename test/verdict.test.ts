import assert from "node:assert/strict";
import { test } from "node:test";
import { usagesIn } from "../src/dependent.ts";
import { noteHits } from "../src/notes.ts";
import type { ReleaseScan, VerifyResult } from "../src/types.ts";
import { decide } from "../src/verdict.ts";

const release = (over: Partial<ReleaseScan> = {}): ReleaseScan => ({
  package: "p", baseline: "1.0.0", candidate: "1.1.0", versions: ["1.1.0"], upToDate: false, usages: [], notes: [],
  versionsWithoutNotes: [], semverBreaking: false, api: { changes: [], added: 0, contract: [], removedEntries: [] },
  verify: { index: 0, package: "p", dependent: "o/r", sha: "s", baseline: "1.0.0", candidate: "1.1.0", checks: ["test"] },
  ...over,
});
const checks = (baseline: "pass" | "fail", candidate: "pass" | "fail"): VerifyResult => ({
  peerConflict: false, checks: [{ name: "test", baseline, candidate }],
});
const verdict = (...args: Parameters<typeof decide>) => decide(...args).verdict;

test("verdicts follow the evidence", () => {
  assert.equal(verdict(release(), checks("pass", "pass"), []), "clean");
  assert.equal(verdict(release(), checks("pass", "fail"), []), "breaking");
  assert.equal(verdict(release(), checks("fail", "fail"), []), "unknown");
  assert.equal(verdict(release(), undefined, []), "unknown");
  assert.equal(verdict(release(), checks("pass", "pass"), ["API diff: x"]), "unknown");
  assert.equal(verdict(release({ semverBreaking: true }), undefined, []), "suspect");
});

test("a removed export is breaking only when it is imported from that entry point", () => {
  const api = { changes: [{ kind: "removed" as const, name: "Foo", entries: ["./sub"], details: [] }], added: 0, contract: [], removedEntries: [] };
  const uses = (text: string) => verdict(release({ api, usages: usagesIn(text, "a.ts", "p") }), checks("pass", "pass"), []);
  assert.equal(uses(`import { Foo as F } from "p/sub";`), "breaking");
  assert.equal(uses(`type X = import("p/sub").Foo;`), "breaking");
  assert.equal(uses(`import { Foo } from "p";`), "suspect");
  assert.equal(uses(`import { Foo } from "p-other/sub";`), "suspect");
});

test("unused changes are called unused only when that is certain", () => {
  const api = { changes: [{ kind: "changed" as const, name: "Foo", entries: ["."], details: ["x"] }], added: 0, contract: [], removedEntries: [] };
  const reason = (text: string, sha?: string) => decide(release({ api, sha, usages: usagesIn(text, "a.ts", "p") }), checks("pass", "pass"), []).reasons[0]!;
  assert.match(reason(`import { Bar } from "p";`, "s"), /none imported/);
  assert.doesNotMatch(reason(`import * as p from "p";`, "s"), /none imported/);
  assert.doesNotMatch(reason(""), /none imported/);
});

test("release note signals", () => {
  const body = "- Removed `x`\n- fix: typo\n- feat(core)!: new\n- A non-breaking tweak\n- y is no longer sent";
  assert.deepEqual(noteHits("1", body, "u").map((h) => h.line), ["Removed `x`", "feat(core)!: new", "y is no longer sent"]);
});
