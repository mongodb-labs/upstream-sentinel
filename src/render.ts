import type { Mention, ReleaseScan, TargetScan, Verdict, VerifyResult } from "./types.ts";
import { usagesOf } from "./verdict.ts";

export interface TargetReport {
  scan: TargetScan;
  verdict?: Verdict;
  reasons: string[];
  verify?: VerifyResult;
  /** The verdict is new or differs from the last one reported for these versions. */
  verdictIsNews: boolean;
}

const ICON: Record<Verdict, string> = { breaking: "🔴", suspect: "🟡", clean: "🟢", unknown: "⚪" };
const MAX_MENTIONS = 8;
const MAX_REASONS = 6;
const MAX_TARGETS = 12;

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

function mentionLines(mentions: Mention[]): string[] {
  return mentions.flatMap((m) => [
    `- [${mdText(m.title, 150) || m.type}](${m.url}) (${m.type} by ${mdText(m.author)}, ${m.updatedAt.slice(0, 10)}): **${m.keywords.map((k) => mdText(k)).join(", ")}**`,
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
    if (release) out.push("### Release", "", ...releaseLines(r, release), "");
    if (target.keywords.length) {
      out.push(`### Mentions (${mentions.length} new)`, "", ...(mentions.length ? mentionLines(mentions) : ["None."]), "");
    }
    if (errors.length) out.push("### Errors", "", ...errors.map((e) => `- ${mdText(e)}`), "");
  }
  return `${out.join("\n")}\n`;
}
