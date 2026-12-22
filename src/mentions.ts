import { gh, graphql } from "./github.ts";
import type { Mention, Target, TargetState } from "./types.ts";

/** Per feed. Keeps one target well inside the 1,000 requests/hour of the Actions token. */
const MAX_REQUESTS = 200;
const OVERLAP_MS = 60 * 60 * 1000;
const SEEN_DAYS = 180;

const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
const isUpper = (c: string | undefined) => c !== undefined && /\p{Lu}/u.test(c);
const isLower = (c: string | undefined) => c !== undefined && /\p{Ll}/u.test(c);

/**
 * Whole-word match that also splits identifiers, so "mongodb" is found in
 * "MongoDBSession" and "mongodb_uri" while "atlas" is not found in "atlassian".
 */
export function findKeyword(text: string, keyword: string): number {
  const pattern = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  for (const m of text.matchAll(new RegExp(pattern, "giu"))) {
    const before = text[m.index - 1];
    const after = text[m.index + m[0].length];
    const startsWord = !isWord(before) || (isLower(before) && isUpper(m[0][0]));
    const endsWord = !isWord(after) || isUpper(after);
    if (startsWord && endsWord) return m.index;
  }
  return -1;
}

export interface Item {
  key: string;
  type: Mention["type"];
  title: string;
  body: string;
  url: string;
  author: string;
  updatedAt: string;
}

/** Returns new matches and records them in `seen`. A known item is reported again only for a new keyword. */
export function matchItems(items: Item[], keywords: string[], seen: TargetState["seen"], now: string): Mention[] {
  const out: Mention[] = [];
  for (const item of items) {
    const text = `${item.type === "comment" ? "" : item.title}\n${item.body}`;
    const hits = keywords.map((k) => [k, findKeyword(text, k)] as const).filter(([, at]) => at >= 0);
    if (!hits.length) continue;
    const known = seen[item.key]?.keywords ?? [];
    const fresh = hits.filter(([k]) => !known.includes(k));
    seen[item.key] = { keywords: [...new Set([...known, ...hits.map(([k]) => k)])], at: now };
    if (!fresh.length) continue;
    const at = fresh[0]![1];
    const { body: _, ...rest } = item;
    out.push({
      ...rest,
      keywords: fresh.map(([k]) => k),
      snippet: text.slice(Math.max(0, at - 80), at + 160).replace(/\s+/g, " ").trim(),
      context: text.slice(Math.max(0, at - 700), at + 800),
    });
  }
  return out;
}

export function pruneSeen(seen: TargetState["seen"], now: Date): void {
  const cutoff = new Date(now.getTime() - SEEN_DAYS * 86_400_000).toISOString();
  for (const [key, entry] of Object.entries(seen)) if (entry.at < cutoff) delete seen[key];
}

interface Listed {
  id: number;
  updated_at: string;
}

/**
 * Pages by moving `since` forward rather than by page number, because items
 * updated mid-scan would shift page boundaries and get skipped.
 */
export async function listSince<T extends Listed>(
  fetchPage: (since: string, page: number) => Promise<T[]>,
  since: string,
  pageSize = 100,
): Promise<{ items: T[]; truncatedAt?: string }> {
  const items = new Map<number, T>();
  let cursor = since;
  let page = 1;
  for (let i = 0; i < MAX_REQUESTS; i++) {
    const batch = await fetchPage(cursor, page);
    for (const item of batch) items.set(item.id, item);
    if (batch.length < pageSize) return { items: [...items.values()] };
    const last = batch.at(-1)!.updated_at;
    if (last > cursor) {
      cursor = last;
      page = 1;
    } else {
      page++;
    }
  }
  return { items: [...items.values()], truncatedAt: cursor };
}

interface RestItem extends Listed {
  title?: string;
  body: string | null;
  html_url: string;
  user: { login: string } | null;
  pull_request?: unknown;
}

const DISCUSSIONS = `query($owner:String!,$name:String!,$after:String){
  repository(owner:$owner,name:$name){
    hasDiscussionsEnabled
    discussions(first:25,after:$after,orderBy:{field:UPDATED_AT,direction:DESC}){
      pageInfo{hasNextPage endCursor}
      nodes{id title body url updatedAt author{login}
        comments(last:50){nodes{id body url updatedAt author{login}
          replies(last:20){nodes{id body url updatedAt author{login}}}}}}
    }
  }
}`;

interface GqlPost {
  id: string;
  body: string;
  url: string;
  updatedAt: string;
  author: { login: string } | null;
}
interface GqlDiscussion extends GqlPost {
  title: string;
  comments: { nodes: (GqlPost & { replies: { nodes: GqlPost[] } })[] };
}
interface GqlResult {
  repository: {
    hasDiscussionsEnabled: boolean;
    discussions: { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: GqlDiscussion[] };
  };
}

async function listDiscussions(repo: string, since: string): Promise<Item[]> {
  const [owner, name] = repo.split("/");
  const out: Item[] = [];
  let after: string | null = null;
  for (let i = 0; i < MAX_REQUESTS; i++) {
    const { repository }: GqlResult = await graphql<GqlResult>(DISCUSSIONS, { owner, name, after });
    if (!repository.hasDiscussionsEnabled) return [];
    for (const d of repository.discussions.nodes) {
      if (d.updatedAt < since) return out;
      const posts = d.comments.nodes.flatMap((c) => [c, ...c.replies.nodes]);
      const add = (p: GqlPost, type: Item["type"]) =>
        out.push({
          key: `d:${p.id}`,
          type,
          title: d.title,
          body: p.body,
          url: p.url,
          author: p.author?.login ?? "ghost",
          updatedAt: p.updatedAt,
        });
      add(d, "discussion");
      for (const p of posts) if (p.updatedAt >= since) add(p, "comment");
    }
    if (!repository.discussions.pageInfo.hasNextPage) return out;
    after = repository.discussions.pageInfo.endCursor;
  }
  throw new Error(`Too many discussions updated since ${since}`);
}

export async function scanMentions(
  target: Target,
  state: TargetState,
  startedAt: Date,
): Promise<{ mentions: Mention[]; checkpoint: string; truncated: boolean }> {
  const from = state.checkpoint
    ? Date.parse(state.checkpoint) - OVERLAP_MS
    : startedAt.getTime() - target.lookbackDays * 86_400_000;
  const since = new Date(from).toISOString().replace(/\.\d+Z$/, "Z");
  const base = `/repos/${target.upstream}`;
  const query = (s: string, page: number) =>
    `sort=updated&direction=asc&per_page=100&page=${page}&since=${encodeURIComponent(s)}`;

  const [issues, comments, reviewComments, discussions] = await Promise.all([
    listSince((s, p) => gh<RestItem[]>(`${base}/issues?state=all&${query(s, p)}`), since),
    listSince((s, p) => gh<RestItem[]>(`${base}/issues/comments?${query(s, p)}`), since),
    listSince((s, p) => gh<RestItem[]>(`${base}/pulls/comments?${query(s, p)}`), since),
    listDiscussions(target.upstream, since),
  ]);
  const toComment = (prefix: string) => (c: RestItem): Item => ({
    key: `${prefix}:${c.id}`,
    type: "comment",
    title: `Comment on #${/\/(\d+)#/.exec(c.html_url)?.[1] ?? "?"}`,
    body: c.body ?? "",
    url: c.html_url,
    author: c.user?.login ?? "ghost",
    updatedAt: c.updated_at,
  });

  const items: Item[] = [
    ...issues.items.map((i) => ({
      key: `i:${i.id}`,
      type: i.pull_request ? ("pull request" as const) : ("issue" as const),
      title: i.title ?? "",
      body: i.body ?? "",
      url: i.html_url,
      author: i.user?.login ?? "ghost",
      updatedAt: i.updated_at,
    })),
    ...comments.items.map(toComment("c")),
    ...reviewComments.items.map(toComment("r")),
    ...discussions,
  ];

  const checkpoint = [startedAt.toISOString(), issues.truncatedAt, comments.truncatedAt, reviewComments.truncatedAt]
    .filter((v): v is string => Boolean(v))
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0]!;
  return {
    mentions: matchItems(items, target.keywords, state.seen, startedAt.toISOString()),
    checkpoint,
    truncated: checkpoint !== startedAt.toISOString(),
  };
}
