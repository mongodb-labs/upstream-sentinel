import { gh } from "./github.ts";
import type { NoteHit } from "./types.ts";

const SIGNALS =
  /(?<!non-|not |not a )\bbreaking\b|\b(removed?s?|renamed?s?|deprecated?s?|no longer|now requires?|drop(s|ped)? support|chang(es?|ed) (the )?default)\b|\b(feat|fix|refactor|chore)(\([^)]*\))?!:/i;
const MAX_PAGES = 5;
const MAX_BODY = 12_000;

interface Release {
  tag_name: string;
  body: string | null;
  html_url: string;
}

export function noteHits(version: string, body: string, url: string): NoteHit[] {
  return body
    .split(/\r?\n/)
    .map((line) => line.replace(/^[\s>*#-]+/, "").trim())
    .filter((line) => line && SIGNALS.test(line))
    .map((line) => ({ version, line: line.length > 240 ? `${line.slice(0, 237)}...` : line, url }));
}

export async function scanNotes(repo: string, pkg: string, versions: string[]) {
  const wanted = new Map(versions.flatMap((v) => [`${pkg}@${v}`, `v${v}`, v].map((tag) => [tag, v] as const)));
  const missing = new Set(versions);
  const notes: NoteHit[] = [];
  const noteBodies: { version: string; text: string }[] = [];
  for (let page = 1; page <= MAX_PAGES && missing.size; page++) {
    const releases = await gh<Release[]>(`/repos/${repo}/releases?per_page=100&page=${page}`);
    for (const r of releases) {
      const version = wanted.get(r.tag_name);
      if (!version || !missing.delete(version)) continue;
      notes.push(...noteHits(version, r.body ?? "", r.html_url));
      if (r.body) noteBodies.push({ version, text: r.body.slice(0, MAX_BODY) });
    }
    if (releases.length < 100) break;
  }
  return { notes, noteBodies, versionsWithoutNotes: [...missing] };
}
