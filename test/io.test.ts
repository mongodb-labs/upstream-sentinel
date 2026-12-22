import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTargets, parseConfig } from "../src/config.ts";
import { isSemverBreaking, versionsBetween } from "../src/npm.ts";
import { mdText, slackText } from "../src/render.ts";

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
