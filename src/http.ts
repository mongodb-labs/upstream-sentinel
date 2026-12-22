import { setTimeout as sleep } from "node:timers/promises";

const MAX_WAIT_MS = 90_000;

function waitFor(res: Response | undefined, attempt: number): number {
  const retryAfter = Number(res?.headers.get("retry-after"));
  if (retryAfter > 0) return retryAfter * 1000;
  if (res?.headers.get("x-ratelimit-remaining") === "0") {
    return Number(res.headers.get("x-ratelimit-reset")) * 1000 - Date.now() + 1000;
  }
  return 1000 * 2 ** attempt;
}

/** Retries network errors, 429, 5xx and GitHub's rate-limit 403s. */
export async function request(url: string, init: RequestInit = {}, attempts = 4): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let res: Response | undefined;
    let error: unknown;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
    } catch (e) {
      error = e;
    }
    const limited =
      res?.status === 403 && (res.headers.has("retry-after") || res.headers.get("x-ratelimit-remaining") === "0");
    if (res && res.status !== 429 && res.status < 500 && !limited) return res;

    const wait = waitFor(res, attempt);
    if (attempt + 1 >= attempts || wait > MAX_WAIT_MS) {
      if (res) return res;
      throw error;
    }
    await sleep(Math.max(wait, 0));
  }
}
