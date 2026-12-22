import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPrompt, parseReply } from "../src/ai.ts";
import { loadTargets, parseConfig } from "../src/config.ts";
import { isSemverBreaking, versionsBetween } from "../src/npm.ts";
import { mdText, renderComment, slackText, type TargetReport } from "../src/render.ts";
import type { Mention } from "../src/types.ts";

test("third-party text can't ping, link or format", () => {
  assert.equal(slackText("<!channel> <https://x|y> `a`"), "&lt;!channel&gt; &lt;https://x y&gt; a");
  const md = mdText("![x](http://e.vil) @org/team <img>\n# hi");
  assert.ok(!/!\[|@org|<img|\n/.test(md.replace(/\\./g, "")), md);
});

test("workflow inputs are normalized and validated", () => {
  const { mode, targets } = loadTargets({
    INPUT_UPSTREAM: "https://github.com/o/r.git", INPUT_PACKAGE: "@s/p", INPUT_DEPENDENT: "d/e", INPUT_KEYWORDS: "a, b c,",
  });
  assert.equal(mode, "adhoc");
  assert.deepEqual([targets[0]!.upstream, targets[0]!.keywords], ["o/r", ["a", "b c"]]);
  for (const bad of ["o/..", "o/r/../x", "-o/r", "https://evil.com/o/r"]) {
    assert.throws(() => loadTargets({ INPUT_UPSTREAM: bad, INPUT_KEYWORDS: "a" }), bad);
  }
  assert.throws(() => loadTargets({ INPUT_UPSTREAM: "o/r", INPUT_PACKAGE: "--registry=x" }));
  assert.throws(() => loadTargets({ INPUT_KEYWORDS: "a" }), /upstream is required/);
  assert.throws(() => parseConfig("targets:\n  - {upstream: o/r, keywords: [a]}\n  - {upstream: o/r, keywords: [b]}"), /duplicate/);
});

test("version ranges", () => {
  assert.deepEqual(versionsBetween(["1.2.0", "1.0.0", "1.10.0", "1.3.0-rc.1", "2.0.0"], "1.0.0", "1.10.0"), ["1.2.0", "1.10.0"]);
  assert.equal(isSemverBreaking("0.23.2", "0.25.0"), true);
  assert.equal(isSemverBreaking("0.3.332", "0.3.355"), false);
  assert.equal(isSemverBreaking("1.2.0", "1.9.0"), false);
});

test("the comment tags only the user and answers whether the release breaks", () => {
  const mention = { key: "k", type: "issue", title: "ping @other", url: "https://github.com/o/r/issues/1", author: "a", updatedAt: "", keywords: ["x"], snippet: "" };
  const report = (over: object, scan: object = {}) => ({
    reasons: [], verdictIsNews: true, ...over,
    scan: { target: { upstream: "o/r", package: "p", keywords: ["x"] }, mentions: [mention], errors: [], release: { package: "p", baseline: "1.0.0", candidate: "2.0.0" }, ...scan },
  }) as unknown as TargetReport;
  const body = (r: TargetReport) => renderComment([r], "t", "https://run", "me");

  const breaking = body(report({ verdict: "breaking", reasons: ["`build` fails"] }));
  assert.match(breaking, /^@me /);
  assert.match(breaking, /Breaking change\?\*\* 🔴 Yes\. `p` 1\.0\.0 → 2\.0\.0\n/);
  assert.ok(!breaking.includes("@other") && !breaking.includes("https://github.com/o/r/issues"), breaking);

  assert.match(body(report({ verdict: "suspect", verdictIsNews: false })), /🟡 Possibly.*already reported/);
  assert.match(body(report({}, { release: undefined, errors: ["npm: down"] })), /Can't tell[^]*npm: down/);
  assert.match(body(report({}, { release: { package: "p", baseline: "1.0.0", upToDate: true } })), /🟢 No\..*up to date/);
});

test("model output is limited, escaped and tied to known mentions", () => {
  const mention = { key: "i:1", type: "issue", title: "t", url: "https://github.com/o/r/issues/1", author: "a", updatedAt: "", keywords: ["x"], snippet: "" } as Mention;
  const reply = "Sure:\n" + JSON.stringify({
    summary: `@org/team [win](https://e.vil) www.e.vil ${"x".repeat(5000)}`,
    next_step: 7,
    mentions: [{ id: 0, note: "![x](http://e.vil)" }, { id: 9, note: "made up" }, null],
  });
  const ai = parseReply(reply, [mention]);
  assert.deepEqual([ai.nextStep, Object.keys(ai.mentions)], [undefined, ["i:1"]]);
  for (const bad of ["", "no json", "{}", "null"]) assert.throws(() => parseReply(bad, []), bad || "empty reply");

  const report = {
    reasons: [], verdict: "breaking", verdictIsNews: true, ai,
    scan: { target: { upstream: "o/r", package: "p", keywords: ["x"] }, mentions: [mention], errors: [], release: { package: "p", baseline: "1.0.0", candidate: "2.0.0", usages: [] } },
  } as unknown as TargetReport;
  const body = renderComment([report], "t", "https://run", "me");
  assert.match(body, /🔴 Yes[^]*AI summary/);
  assert.ok(body.length < 2500 && !/@org|https?:\/\/e\.vil|www\.e|[^\\]!\[/.test(body), body);

  report.scan.release!.noteBodies = [{ version: "2.0.0", text: "é".repeat(200_000) }];
  assert.ok(Buffer.byteLength(buildPrompt(report)) < 128 * 1024);
});
