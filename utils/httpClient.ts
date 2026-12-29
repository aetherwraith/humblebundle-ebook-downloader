import { delay } from "@std/async/delay";
import { AuthError, retryOptions, userAgent } from "./constants.ts";
import { parseCookieInput } from "./generic.ts";
import { globalRateLimitCoordinator } from "./streamProgress.ts";
import { Options } from "../types/general.ts";

let defaultHttpTimeoutMs = 30_000;
let defaultHttpMaxAttempts = retryOptions.maxAttempts ?? 3;
let lastAuthTokenRaw: string | undefined;
let lastAuthTokenCookie = "";
const tokenChangeListeners = new Set<(authToken: string) => void>();

export function onAuthTokenChanged(fn: (authToken: string) => void): void {
  tokenChangeListeners.add(fn);
}

export function setDefaultHttpTimeoutSeconds(seconds?: number): void {
  if (seconds === undefined || isNaN(seconds)) return;
  defaultHttpTimeoutMs = seconds <= 0 ? 0 : Math.round(seconds * 1000);
}

export function setDefaultHttpRetries(retries?: number): void {
  if (retries === undefined || !Number.isFinite(retries) || retries < 1) {
    defaultHttpMaxAttempts = retryOptions.maxAttempts ?? 3;
    return;
  }
  defaultHttpMaxAttempts = Math.max(1, Math.floor(retries));
}

export function parseRetryAfterMs(
  headerVal: string | null,
): number | undefined {
  if (!headerVal) return undefined;
  const sec = Number(headerVal);
  if (!isNaN(sec) && sec > 0) {
    return Math.min(sec * 1000, 30_000);
  }
  const dateMs = Date.parse(headerVal);
  if (!isNaN(dateMs)) {
    const diff = dateMs - Date.now();
    if (diff > 0) return Math.min(diff, 30_000);
  }
  return undefined;
}

/**
 * Performs an HTTP fetch with automatic retries for transient network errors,
 * HTTP 429 Too Many Requests (coordinated across workers via `globalRateLimitCoordinator`),
 * and 5xx server errors.
 */
export async function fetchWithRetry(
  url: string | URL,
  init?: RequestInit,
  maxAttempts = defaultHttpMaxAttempts,
): Promise<Response> {
  const attempts = Math.max(1, maxAttempts);
  let attempt = 0;
  let lastError: unknown;
  while (attempt < attempts) {
    attempt++;
    await globalRateLimitCoordinator.waitIfPaused(init?.signal ?? undefined);
    try {
      const timeoutSignal = defaultHttpTimeoutMs > 0
        ? AbortSignal.timeout(defaultHttpTimeoutMs)
        : undefined;
      const signal = init?.signal && timeoutSignal
        ? AbortSignal.any([init.signal, timeoutSignal])
        : (init?.signal ?? timeoutSignal);
      const response = await fetch(url, { ...init, signal });
      if (
        (response.status === 429 || response.status >= 500) &&
        attempt < attempts
      ) {
        const retryAfter = parseRetryAfterMs(
          response.headers.get("retry-after"),
        );
        const baseWait = retryAfter ??
          Math.round(
            (retryOptions.minTimeout ?? 500) * Math.pow(2, attempt - 1) *
              (0.75 + Math.random() * 0.5),
          );
        await response.body?.cancel().catch(() => {});
        if (response.status === 429 || response.status === 503) {
          globalRateLimitCoordinator.notifyRateLimited(baseWait);
          await globalRateLimitCoordinator.waitIfPaused(
            init?.signal ?? undefined,
          );
        } else {
          await delay(baseWait, { signal: init?.signal ?? undefined });
        }
        continue;
      }
      return response;
    } catch (err) {
      if (init?.signal?.aborted) {
        throw err;
      }
      lastError = err;
      if (attempt >= attempts) {
        throw err;
      }
      const waitMs = Math.round(
        (retryOptions.minTimeout ?? 500) * Math.pow(2, attempt - 1) *
          (0.75 + Math.random() * 0.5),
      );
      await delay(waitMs, { signal: init?.signal ?? undefined });
    }
  }
  throw lastError ?? new Error(`Failed to fetch ${url}`);
}

function getMemoizedCookieHeader(authToken: string): string {
  if (authToken !== lastAuthTokenRaw) {
    if (lastAuthTokenRaw !== undefined) {
      for (const listener of tokenChangeListeners) {
        listener(authToken);
      }
    }
    lastAuthTokenRaw = authToken;
    lastAuthTokenCookie = parseCookieInput(authToken);
  }
  return lastAuthTokenCookie;
}

/**
 * Builds HTTP headers including user agent and parsed Humble Bundle session cookies.
 */
export function getRequestHeaders(options: Options): Headers {
  const headers = new Headers();
  headers.set("Accept", "application/json");
  headers.set("Accept-Charset", "utf-8");
  headers.set("User-Agent", userAgent);
  headers.set("Cookie", getMemoizedCookieHeader(options.authToken));
  return headers;
}

export function getHtmlHeaders(baseHeaders: Headers): Headers {
  const h = new Headers(baseHeaders);
  h.set(
    "Accept",
    "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  );
  return h;
}

export function getRscHeaders(baseHeaders: Headers): Headers {
  const h = new Headers(baseHeaders);
  h.set("RSC", "1");
  h.set("Accept", "text/x-component");
  return h;
}

/**
 * Throws `AuthError` if an HTTP response returned 401/403 or redirected to `/login`.
 */
export async function assertAuthenticatedResponse(
  response: Response,
  label: string,
): Promise<void> {
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => {});
    throw new AuthError(
      `${label} unauthorized: HTTP ${response.status} ${response.statusText}`,
    );
  }
  const nextRedirect = response.headers.get("x-nextjs-redirect") ?? "";
  if (
    (response.url && /\/login\b/i.test(response.url)) ||
    /\/login\b/i.test(nextRedirect)
  ) {
    await response.body?.cancel().catch(() => {});
    throw new AuthError(
      `${label} redirected to login — Humble Bundle session expired`,
    );
  }
}

/**
 * Awaits a shared in-flight Promise while letting an individual caller cancel its own
 * wait via `signal` without aborting the underlying shared fetch for sibling callers.
 */
export function waitWithCallerAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolvePromise, rejectPromise) => {
    if (signal.aborted) {
      rejectPromise(
        signal.reason ?? new DOMException("Aborted", "AbortError"),
      );
      return;
    }
    const onAbort = () =>
      rejectPromise(
        signal.reason ?? new DOMException("Aborted", "AbortError"),
      );
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(e);
      },
    );
  });
}
