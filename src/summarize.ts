import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { buildPrompt, parseReply, worthSummarizing } from "./ai.ts";
import { assess } from "./assess.ts";
import { readState } from "./state.ts";
import type { Scan, State } from "./types.ts";

const ATTEMPTS = 2;
const MODEL = "auto"; // Picks from the models the organization allows.
const MAX_CREDITS = "30"; // The lowest cap the CLI accepts, per call.

const FLAGS = [
  "--available-tools=", // none
  "--disable-builtin-mcps",
  "--no-custom-instructions",
  "--no-ask-user",
  "--no-auto-update",
  "--silent",
  "--max-ai-credits",
  MAX_CREDITS,
];

async function ask(prompt: string): Promise<string> {
  const cwd = mkdtempSync(join(tmpdir(), "summarize-"));
  try {
    const run = promisify(execFile)("copilot", ["-p", prompt, "--model", MODEL, ...FLAGS], {
      cwd,
      timeout: 120_000,
      maxBuffer: 1 << 20,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_TOKEN: process.env.GITHUB_TOKEN, NO_COLOR: "1" },
    });
    run.child.stdin?.end();
    return (await run).stdout;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const scan = JSON.parse(readFileSync("out/scan.json", "utf8")) as Scan;
const state: State = scan.mode === "scheduled" ? await readState() : { version: 1, targets: {} };
const replies: (string | null)[] = [];
for (const target of scan.targets) {
  const report = assess(target, state);
  let reply: string | null = null;
  if (!worthSummarizing(report)) console.log(`${target.target.id}: nothing new to summarize`);
  else {
    const prompt = buildPrompt(report);
    for (let attempt = 1; attempt <= ATTEMPTS && reply === null; attempt++) {
      try {
        const answer = await ask(prompt);
        parseReply(answer, target.mentions);
        reply = answer;
        console.log(`${target.target.id}: summarized from ${prompt.length} characters`);
      } catch (e) {
        // The error message of execFile repeats the whole prompt, so only the CLI's own output is logged.
        const { stderr, message } = e as { stderr?: string; message: string };
        const detail = (stderr ?? message).replace(/\s+/g, " ").trim().slice(0, 300);
        console.log(`::warning::AI summary attempt ${attempt} failed: ${detail || "no error output"}`);
      }
    }
  }
  replies.push(reply);
}
writeFileSync("out/summary.json", JSON.stringify(replies, null, 2));
