const RETRYABLE_STATUS = new Set([502, 503, 504]);
const MAX_READ_RETRIES = 2;
const READ_TIMEOUT_MS = 65_000;
const CONNECTION_EVENT = "customforge:api-connection";
let recoveringReadCount = 0;

function setRecovering(active: boolean) {
  recoveringReadCount = Math.max(0, recoveringReadCount + (active ? 1 : -1));
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(CONNECTION_EVENT, {
      detail: { active: recoveringReadCount > 0 },
    }));
  }
}

function retryDelay(response: Response | null, retry: number) {
  const backoff = Math.min(300 * 2 ** retry, 2000);
  const retryAfter = Number(response?.headers.get("Retry-After"));
  return Number.isFinite(retryAfter) && retryAfter > 0
    ? Math.min(Math.max(backoff, retryAfter * 1000), 5000)
    : backoff;
}

const wait = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

/** Retry only idempotent reads so writes and checkout requests are never replayed. */
export async function fetchWithReadRetry(
  url: string,
  init: RequestInit,
): Promise<Response> {
  let recovering = false;
  const markRecovering = (active: boolean) => {
    if (recovering === active) return;
    recovering = active;
    setRecovering(active);
  };
  try {
    for (let retry = 0; ; retry += 1) {
      const signal = init.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(READ_TIMEOUT_MS)])
        : AbortSignal.timeout(READ_TIMEOUT_MS);
      const slowRequestTimer = setTimeout(() => markRecovering(true), 2000);
      let response: Response;
      try {
        response = await fetch(url, { ...init, signal });
        clearTimeout(slowRequestTimer);
        if (!RETRYABLE_STATUS.has(response.status) || retry >= MAX_READ_RETRIES)
          return response;
        await response.body?.cancel().catch(() => {});
        markRecovering(true);
        await wait(retryDelay(response, retry));
      } catch (error) {
        clearTimeout(slowRequestTimer);
        if (init.signal?.aborted || retry >= MAX_READ_RETRIES) throw error;
        markRecovering(true);
        await wait(retryDelay(null, retry));
      }
    }
  } finally {
    markRecovering(false);
  }
}
