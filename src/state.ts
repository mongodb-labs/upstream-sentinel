import { gh, GitHubError } from "./github.ts";
import type { State, TargetState } from "./types.ts";

const BRANCH = "state";
const FILE = "state.json";
export const MAX_VERDICTS = 50;

const repo = () => {
  const name = process.env.GITHUB_REPOSITORY;
  if (!name) throw new Error("GITHUB_REPOSITORY is not set");
  return name;
};

async function orMissing<T>(promise: Promise<T>): Promise<T | undefined> {
  try {
    return await promise;
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return undefined;
    throw e;
  }
}

export async function readState(): Promise<State> {
  const file = await orMissing(gh<{ content: string }>(`/repos/${repo()}/contents/${FILE}?ref=${BRANCH}`));
  if (!file) return { version: 1, targets: {} };
  const state = JSON.parse(Buffer.from(file.content, "base64").toString("utf8")) as State;
  if (state.version !== 1) throw new Error(`Unsupported state version ${state.version}`);
  return state;
}

/** Commits through the API. The first write creates the branch with no parent, so it holds only state. */
export async function writeState(state: State, message: string): Promise<void> {
  const base = `/repos/${repo()}/git`;
  const ref = await orMissing(gh<{ object: { sha: string } }>(`${base}/ref/heads/${BRANCH}`));
  const tree = await gh<{ sha: string }>(`${base}/trees`, {
    method: "POST",
    body: { tree: [{ path: FILE, mode: "100644", type: "blob", content: `${JSON.stringify(state, null, 2)}\n` }] },
  });
  const commit = await gh<{ sha: string }>(`${base}/commits`, {
    method: "POST",
    body: { message, tree: tree.sha, parents: ref ? [ref.object.sha] : [] },
  });
  if (ref) await gh(`${base}/refs/heads/${BRANCH}`, { method: "PATCH", body: { sha: commit.sha } });
  else await gh(`${base}/refs`, { method: "POST", body: { ref: `refs/heads/${BRANCH}`, sha: commit.sha } });
}

export function targetState(state: State, id: string): TargetState {
  return (state.targets[id] ??= { seen: {}, verdicts: [] });
}
