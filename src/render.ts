import type { AiSummary, Mention, ReleaseScan, TargetScan, Verdict, VerifyResult } from "./types.ts";
import { usagesOf } from "./verdict.ts";

export interface TargetReport {
  scan: TargetScan;
  verdict?: Verdict;
  reasons: string[];
  verify?: VerifyResult;
  /** The verdict is new or differs from the last one reported for these versions. */
  verdictIsNews: boolean;
  /** Absent when there was nothing new to summarize. */
  ai?: AiSummary | "unavailable";
}

const ICON: Record<Verdict, string> = { breaking: "🔴", suspect: "🟡", clean: "🟢", unknown: "⚪" };
const MAX_MENTIONS = 8;
const MAX_REASONS = 6;
const MAX_TARGETS = 12;
const MAX_AI = 900;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Neutralizes Slack control sequences (<!channel>, <@U1>, links) and formatting in third-party text. */
export function slackText(text: string, max = 200): string {
  return clip(text.replace(/[*_~`|]/g, " ").replace(/\s+/g, " ").trim(), max)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Keeps third-party text on one line and stops it from adding markup, links, images or @mentions. */
export function mdText(text: string, max = 400): string {
  return clip(text.replace(/\s+/g, " ").trim(), max)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/[\\`*_[\]|!#~]/g, "\\$&")
    .replace(/@/g, "@\u200b")
    .replace(/\bwww\./gi, "www\u200b.")
    .replace(/:\/\//g, ":\u200b//");
}

const section = (text: string) => ({ type: "section", text: { type: "mrkdwn", text: clip(text, 2900) } });

export function isNews(r: TargetReport): boolean {
  return r.verdictIsNews || r.scan.mentions.length > 0 || r.scan.errors.length > 0;
}

/** Reason lines are built here but can contain package-controlled names. */
const reasonLine = (r: string) => `• ${slackText(r.replaceAll("->", "→"), 300)}`;

export function renderSlack(reports: TargetReport[], title: string, runUrl: string): { text: string; blocks: unknown[] } {
  const blocks: unknown[] = [{ type: "header", text: { type: "plain_text", text: clip(title, 150) } }];
  const news = reports.filter(isNews);
  if (!news.length) blocks.push(section(`No new mentions or releases across ${reports.length} target(s).`));
  for (const r of news.slice(0, MAX_TARGETS)) {
    const { target, release, mentions, errors } = r.scan;
    const lines = [`*<https://github.com/${target.upstream}|${target.upstream}>*`];
    if (release && r.verdict && r.verdictIsNews) {
      const forRepo = target.dependent ? ` for ${target.dependent}` : "";
      lines.push(`${ICON[r.verdict]} *${r.verdict.toUpperCase()}*${forRepo}: ${release.package} ${release.baseline} → ${release.candidate}`);
      lines.push(...r.reasons.slice(0, MAX_REASONS).map(reasonLine));
      if (r.reasons.length > MAX_REASONS) lines.push(`• and ${r.reasons.length - MAX_REASONS} more in the full report`);
    }
    if (errors.length && !(r.verdict && r.verdictIsNews)) lines.push(...errors.map((e) => `⚠️ ${slackText(e)}`));
    blocks.push(section(lines.join("\n")));
    if (typeof r.ai === "object") blocks.push(section(`*AI summary:* ${slackText(r.ai.summary, MAX_AI)}`));
    if (mentions.length) {
      const shown = mentions.slice(0, MAX_MENTIONS).map(
        (m) => `• <${m.url}|${slackText(m.title, 90) || m.type}> (${m.type}, ${m.keywords.map((k) => slackText(k)).join(", ")})`,
      );
      if (mentions.length > MAX_MENTIONS) shown.push(`• and ${mentions.length - MAX_MENTIONS} more in the full report`);
      blocks.push(section([`*${mentions.length} new mention(s)*`, ...shown].join("\n")));
    }
    blocks.push({ type: "divider" });
  }
  if (news.length > MAX_TARGETS) blocks.push(section(`${news.length - MAX_TARGETS} more target(s) in the full report.`));
  blocks.push({
    type: "context",
    elements: [
      { type: "mrkdwn", text: `<${runUrl}|Full report>. Covers types, build and unit tests; runtime behaviour changes can be missed.` },
    ],
  });
  return { text: title, blocks };
}

/** Kept apart from the verdict and labelled, so it isn't mistaken for a check result. */
function aiLines(ai: TargetReport["ai"]): string[] {
  if (!ai) return [];
  if (ai === "unavailable") return ["_AI summary unavailable for this run._", ""];
  const out = [`**AI summary:** ${mdText(ai.summary, MAX_AI)}`, ""];
  if (ai.nextStep) out.push(`**Suggested next step (AI):** ${mdText(ai.nextStep, MAX_AI)}`, "");
  return out;
}

const aiNote = (r: TargetReport, m: Mention) => (typeof r.ai === "object" ? r.ai.mentions[m.key] : undefined);

const ANSWER: Record<Verdict, string> = {
  breaking: "Yes",
  suspect: "Possibly. No break is confirmed, but there are warning signs",
  clean: "No",
  unknown: "Can't tell, part of the analysis couldn't run",
};

function breakingAnswer(r: TargetReport): string {
  const { target, release } = r.scan;
  if (!target.package) return "Not checked, no package is set for this target";
  if (!release) return `⚪ ${ANSWER.unknown}`;
  if (release.upToDate) return `🟢 No. \`${release.package}\` is up to date at ${release.baseline}`;
  const repeat = r.verdictIsNews ? "" : " (already reported)";
  return `${ICON[r.verdict!]} ${ANSWER[r.verdict!]}. \`${release.package}\` ${release.baseline} → ${release.candidate}${repeat}`;
}

/** Links go through redirect.github.com so GitHub doesn't add a backlink to the upstream thread. */
const quietLink = (url: string) => url.replace(/^https:\/\/github\.com\//, "https://redirect.github.com/");

export function renderComment(reports: TargetReport[], title: string, runUrl: string, user: string): string {
  const out = [`@${user} **${mdText(title)}**`, ""];
  for (const r of reports.slice(0, MAX_TARGETS)) {
    const { target, mentions } = r.scan;
    out.push(`### ${target.upstream}${target.dependent ? ` → ${target.dependent}` : ""}`, "");
    out.push(`**Breaking change?** ${breakingAnswer(r)}`, "", ...aiLines(r.ai));
    out.push(...r.reasons.slice(0, MAX_REASONS).map((x) => `- ${mdText(x.replaceAll("->", "→"))}`));
    if (r.reasons.length > MAX_REASONS) out.push(`- and ${r.reasons.length - MAX_REASONS} more in the full report`);
    // The verdict's reasons already list every other error.
    const errors = r.scan.errors.filter((e) => !r.verdict || e.startsWith("mentions:"));
    out.push(...errors.map((e) => `- ⚠️ ${mdText(e)}`), "");
    if (target.keywords.length) {
      out.push(`**New mentions:** ${mentions.length}`, "");
      out.push(...mentions.slice(0, MAX_MENTIONS).map(
        (m) => `- [${mdText(m.title, 90) || m.type}](${quietLink(m.url)}) (${m.type}, ${m.keywords.map((k) => mdText(k)).join(", ")})${aiNote(r, m) ? `. AI: ${mdText(aiNote(r, m)!, 200)}` : ""}`,
      ));
      if (mentions.length > MAX_MENTIONS) out.push(`- and ${mentions.length - MAX_MENTIONS} more in the full report`);
      out.push("");
    }
  }
  if (reports.length > MAX_TARGETS) out.push(`${reports.length - MAX_TARGETS} more target(s) in the full report.`, "");
  out.push(`[Full report](${runUrl})`);
  return out.join("\n");
}

function mentionLines(r: TargetReport): string[] {
  return r.scan.mentions.flatMap((m) => [
    `- [${mdText(m.title, 150) || m.type}](${m.url}) (${m.type} by ${mdText(m.author)}, ${m.updatedAt.slice(0, 10)}): **${m.keywords.map((k) => mdText(k)).join(", ")}**`,
    ...(aiNote(r, m) ? [`  - AI: ${mdText(aiNote(r, m)!, 200)}`] : []),
    `  > ${mdText(m.snippet)}`,
  ]);
}

function releaseLines(r: TargetReport, release: ReleaseScan): string[] {
  const name = `\`${release.package}\``;
  if (release.upToDate) return [`${name} is up to date at ${release.baseline}.`];
  const out = [
    `${ICON[r.verdict!]} **${r.verdict!.toUpperCase()}**: ${name} ${release.baseline} → ${release.candidate} (${release.versions.length} release(s))`,
    "",
    ...r.reasons.map((x) => `- ${mdText(x)}`),
    "",
  ];
  if (r.verify?.checks.length) {
    out.push(`| Check | ${release.baseline} | ${release.candidate} |`, "|---|---|---|");
    out.push(...r.verify.checks.map((c) => `| ${mdText(c.name)} | ${c.baseline} | ${c.candidate} |`), "");
    for (const c of r.verify.checks.filter((x) => x.output)) {
      out.push(`Output of ${mdText(c.name)} on ${release.candidate}:`, "", ...c.output!.split("\n").map((l) => `    ${l}`), "");
    }
  }
  if (release.api?.changes.length) {
    const ranked = release.api.changes
      .map((c) => ({ c, used: usagesOf(c, release.usages) }))
      .sort((a, b) => b.used.length - a.used.length || a.c.kind.localeCompare(b.c.kind) * -1);
    out.push(`**API changes** (${ranked.length} removed or changed, ${release.api.added} added)`, "");
    for (const { c, used } of ranked.slice(0, 60)) {
      const where = used.length ? ` **used in** ${[...new Set(used.map((u) => `${u.file}:${u.line}`))].slice(0, 5).map((u) => mdText(u)).join(", ")}` : "";
      out.push(`- ${c.kind} ${mdText(c.name)} (${c.entries.map((e) => mdText(e)).join(", ")})${where}`);
      out.push(...c.details.slice(0, 8).map((d) => `  - ${mdText(d)}`));
    }
    if (ranked.length > 60) out.push(`- and ${ranked.length - 60} more in the report artifact`);
    out.push("");
  }
  if (release.notes.length) {
    out.push("**Release notes to read**", "");
    out.push(...release.notes.slice(0, 40).map((n) => `- [${n.version}](${n.url}): ${mdText(n.line)}`));
    if (release.notes.length > 40) out.push(`- and ${release.notes.length - 40} more in the report artifact`);
    out.push("");
  }
  if (release.versionsWithoutNotes.length) out.push(`No release notes found for ${release.versionsWithoutNotes.join(", ")}.`, "");
  return out;
}

export function renderMarkdown(reports: TargetReport[], title: string): string {
  const out = [`# ${mdText(title)}`, ""];
  for (const r of reports) {
    const { target, release, mentions, errors } = r.scan;
    out.push(`## ${target.upstream}${target.dependent ? ` → ${target.dependent}` : ""}`, "");
    out.push(...aiLines(r.ai));
    if (release) out.push("### Release", "", ...releaseLines(r, release), "");
    if (target.keywords.length) {
      out.push(`### Mentions (${mentions.length} new)`, "", ...(mentions.length ? mentionLines(r) : ["None."]), "");
    }
    if (errors.length) out.push("### Errors", "", ...errors.map((e) => `- ${mdText(e)}`), "");
  }
  return `${out.join("\n")}\n`;
}
