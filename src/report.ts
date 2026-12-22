import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { gh } from "./github.ts";
import { request } from "./http.ts";
import { pruneSeen } from "./mentions.ts";
import { isNews, renderComment, renderMarkdown, renderSlack, type TargetReport } from "./render.ts";
import { MAX_VERDICTS, readState, targetState, writeState } from "./state.ts";
import type { Scan, State, TargetScan, VerifyResult } from "./types.ts";
import { decide } from "./verdict.ts";

const MAX_SUMMARY_BYTES = 1_000_000;

/** The file comes from a job that ran third-party code, so its shape is checked before use. */
function parseVerify(text: string): VerifyResult {
  const raw = JSON.parse(text);
  const status = (v: unknown) => (v === "pass" ? "pass" : "fail");
  return {
    peerConflict: raw.peerConflict === true,
    error: raw.error === undefined ? undefined : String(raw.error).slice(0, 500),
    checks: (Array.isArray(raw.checks) ? raw.checks : []).slice(0, 20).map((c: any) => ({
      name: String(c.name).slice(0, 80),
      baseline: status(c.baseline),
      candidate: status(c.candidate),
      output: c.output === undefined ? undefined : String(c.output).slice(0, 6000),
    })),
  };
}

function assess(scan: TargetScan, state: State): TargetReport {
  const { release } = scan;
  if (!release || release.upToDate) return { scan, reasons: [], verdictIsNews: false };
  const file = `out/verify-${release.verify?.index}.json`;
  let verify: VerifyResult | undefined;
  if (release.verify && existsSync(file)) {
    try {
      verify = parseVerify(readFileSync(file, "utf8"));
    } catch {
      verify = { checks: [], peerConflict: false, error: "the verification result was unreadable" };
    }
  }
  const errors = scan.errors.filter((e) => !e.startsWith("mentions:"));
  const { verdict, reasons } = release.cached ?? decide(release, verify, errors);
  const last = targetState(state, scan.target.id).verdicts.findLast(
    (v) => v.baseline === release.baseline && v.candidate === release.candidate,
  );
  return { scan, verdict, reasons, verify, verdictIsNews: last?.verdict !== verdict };
}

function advance(state: State, scan: Scan, reports: TargetReport[]): void {
  for (const r of reports) {
    const { target, release, mentions, checkpoint } = r.scan;
    const entry = targetState(state, target.id);
    if (checkpoint) entry.checkpoint = checkpoint;
    for (const m of mentions) {
      const known = entry.seen[m.key]?.keywords ?? [];
      entry.seen[m.key] = { keywords: [...new Set([...known, ...m.keywords])], at: scan.startedAt };
    }
    pruneSeen(entry.seen, new Date(scan.startedAt));
    if (release && r.verdict && !release.cached) {
      const { package: pkg, baseline, candidate, sha } = release;
      entry.verdicts = entry.verdicts.filter((v) => !(v.baseline === baseline && v.candidate === candidate && v.sha === sha));
      entry.verdicts.push({ package: pkg, baseline, candidate, sha, verdict: r.verdict, reasons: r.reasons, at: scan.startedAt });
      entry.verdicts = entry.verdicts.slice(-MAX_VERDICTS);
    }
  }
}

async function postToSlack(webhook: string, payload: unknown): Promise<void> {
  const res = await request(webhook, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Slack returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

const scan = JSON.parse(readFileSync("out/scan.json", "utf8")) as Scan;
const state: State = scan.mode === "scheduled" ? await readState() : { version: 1, targets: {} };
const reports = scan.targets.map((t) => assess(t, state));
const title = `Upstream watch ${scan.startedAt.slice(0, 10)}`;
const runUrl = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;

const markdown = renderMarkdown(reports, title);
writeFileSync("out/report.md", markdown);
writeFileSync("out/report.json", JSON.stringify({ ...scan, targets: reports }, null, 2));
if (process.env.GITHUB_STEP_SUMMARY) {
  const fits = Buffer.byteLength(markdown) <= MAX_SUMMARY_BYTES;
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, fits ? markdown : `# ${title}\n\nToo large to show here; see the report artifact.\n`);
}

const slack = renderSlack(reports, title, runUrl);
writeFileSync("out/slack.json", JSON.stringify(slack, null, 2));
const heartbeat = scan.mode === "scheduled" && new Date(scan.startedAt).getUTCDay() === 1;
if (!scan.notify) console.log("Slack: skipped, notify is off");
else if (!reports.some(isNews) && scan.mode === "scheduled" && !heartbeat) console.log("Slack: skipped, nothing new");
else if (!process.env.SLACK_WEBHOOK_URL) console.log("::notice::SLACK_WEBHOOK_URL is not set; the report is in the run summary only");
else {
  await postToSlack(process.env.SLACK_WEBHOOK_URL, slack);
  console.log("Slack: posted");
}

// Workflow runs can't be commented on, so the comment goes on the commit the run used.
const { NOTIFY_USER, GITHUB_REPOSITORY, GITHUB_SHA } = process.env;
if (NOTIFY_USER && GITHUB_REPOSITORY && GITHUB_SHA) {
  const comment = await gh<{ html_url: string }>(`/repos/${GITHUB_REPOSITORY}/commits/${GITHUB_SHA}/comments`, {
    method: "POST",
    body: { body: renderComment(reports, title, runUrl, NOTIFY_USER) },
  });
  console.log(`Comment: ${comment.html_url}`);
}

// Only after delivery: a failed post leaves state untouched, so the next run reports the same items again.
if (scan.mode === "scheduled") {
  advance(state, scan, reports);
  await writeState(state, `chore(state): record run ${process.env.GITHUB_RUN_ID ?? "local"}`);
  console.log("State: saved");
}
