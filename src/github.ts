import { request } from "./http.ts";

const API = "https://api.github.com";

function headers(): Record<string, string> {
  const token = process.env.GITHUB_TOKEN;
  return {
    accept: "application/vnd.github+json",
    "user-agent": "upstream-sentinel",
    "x-github-api-version": "2022-11-28",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

export class GitHubError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function gh<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await request(`${API}${path}`, {
    method: init.method ?? "GET",
    headers: headers(),
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 200);
    throw new GitHubError(res.status, `GitHub ${init.method ?? "GET"} ${path.split("?")[0]}: ${res.status} ${detail}`);
  }
  return (await res.json()) as T;
}

export async function graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const out = await gh<{ data?: T; errors?: { message: string }[] }>("/graphql", {
    method: "POST",
    body: { query, variables },
  });
  if (out.errors?.length || !out.data) {
    throw new Error(`GitHub GraphQL: ${out.errors?.map((e) => e.message).join("; ") ?? "no data"}`);
  }
  return out.data;
}
