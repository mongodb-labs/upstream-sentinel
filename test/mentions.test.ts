import assert from "node:assert/strict";
import { test } from "node:test";
import { findKeyword, listSince, matchItems, type Item } from "../src/mentions.ts";

test("matches whole words and identifier parts", () => {
  for (const [text, keyword] of [
    ["use MongoDB here", "mongodb"],
    ["class MongoDBSession {}", "mongodb"],
    ["MONGODB_URI=x", "mongodb"],
    ["myMongoClient", "mongo"],
    ["a custom SessionStore.", "sessionstore"],
    ["a session\n  store", "session store"],
  ] as const) assert.ok(findKeyword(text, keyword) >= 0, `${keyword} in ${text}`);
  for (const [text, keyword] of [
    ["ask atlassian", "atlas"],
    ["mongodb only", "mongo"],
    ["humongous", "mongo"],
  ] as const) assert.equal(findKeyword(text, keyword), -1, `${keyword} in ${text}`);
});

test("reports a known item again only when a new keyword appears", () => {
  const item: Item = { key: "i:1", type: "issue", title: "Mongo", body: "", url: "u", author: "a", updatedAt: "t" };
  const seen = {};
  const run = (body: string) => matchItems([{ ...item, body }], ["mongo", "atlas"], seen, "2026-01-01").map((m) => m.keywords);
  assert.deepEqual(run(""), [["mongo"]]);
  assert.deepEqual(run("edited"), []);
  assert.deepEqual(run("on atlas"), [["atlas"]]);
});

test("listSince survives items moving between pages", async () => {
  const rows = [1, 2, 3, 4, 5].map((id) => ({ id, updated_at: `2026-01-0${id}` }));
  let calls = 0;
  const { items } = await listSince(async (since, page) => {
    if (calls++ === 1) rows[0]!.updated_at = "2026-01-09";
    const sorted = rows.filter((r) => r.updated_at >= since).sort((a, b) => a.updated_at.localeCompare(b.updated_at));
    return structuredClone(sorted.slice((page - 1) * 2, page * 2));
  }, "2026-01-01", 2);
  assert.deepEqual(items.map((i) => i.id).sort(), [1, 2, 3, 4, 5]);
});

test("listSince pages through identical timestamps", async () => {
  const rows = [1, 2, 3, 4, 5].map((id) => ({ id, updated_at: "2026-01-01" }));
  const { items } = await listSince(async (_, page) => rows.slice((page - 1) * 2, page * 2), "2026-01-01", 2);
  assert.equal(items.length, 5);
});
