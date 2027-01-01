import { newQueue } from "@henrygd/queue";
import { delay } from "@std/async/delay";
import { basename, resolve } from "@std/path";
import {
  MultiBarWrapper,
  progressDebug,
  SingleBarWrapper,
} from "./progressWrapper.ts";
import {
  AuthError,
  COMMAND_SCHEMA,
  COMMANDS,
  LegacyUnmigratedError,
  userAgent,
} from "./constants.ts";
import { readJsonFile, writeJsonFile } from "./fsStore.ts";
import {
  extractLastPathSegment,
  isMigratedPlatformKey,
  normalizeBundleKey,
  parseBundleKeys,
  safeDecodeURIComponent,
} from "./generic.ts";
import {
  assertAuthenticatedResponse,
  fetchWithRetry,
  getHtmlHeaders,
  getRequestHeaders,
  getRscHeaders,
  onAuthTokenChanged,
  parseRetryAfterMs,
  setDefaultHttpRetries,
  setDefaultHttpTimeoutSeconds,
  waitWithCallerAbort,
} from "./httpClient.ts";
import {
  CachedSignedMap,
  convertLibraryItemToBundle as mapLibraryItemToBundle,
  convertVaultItemsToTroves,
  enrichMigratedBundlesFromLegacy,
  extractInlineSignedUrls,
  HumbleChoiceMonth,
  HumbleChoiceProduct,
  isNextJsSoft404,
  mapSubscriptionProducts,
  mergeUnmigratedLegacyBundles,
  RawLibraryItem,
} from "./humbleMappers.ts";
import {
  encodeRfc3986Path,
  extractFlightBytesFromHtml,
  findObjectWithKeys,
  parseRscStream,
  resolveFlightRefs,
} from "./rscFlight.ts";
import type { LibraryStateStore } from "./sqliteCatalog.ts";
import { DownloadInfo, Options, Queues, Totals } from "../types/general.ts";
import { Trove } from "../types/trove.ts";
import { Bundle } from "../types/bundle.ts";

export {
  convertVaultItemsToTroves,
  extractInlineSignedUrls,
  fetchWithRetry,
  getRequestHeaders,
  isNextJsSoft404,
  mergeUnmigratedLegacyBundles,
  parseRetryAfterMs,
  setDefaultHttpRetries,
  setDefaultHttpTimeoutSeconds,
};
export type { HumbleChoiceMonth, HumbleChoiceProduct };

const BASE_URL = "https://www.humblebundle.com";
const LIBRARY_PATH = "/home/library";
const MAX_SIGNED_URL_CACHE_ENTRIES = 2000;
const MAX_REFRESHED_BUNDLES_CACHE = 500;
const REFRESHED_BUNDLE_TTL_MS = 30 * 60_000;
const textDecoder = new TextDecoder();

// Bounded + TTL cache of bundle detail refreshes keyed by gameKey (isolated from caller AbortSignals)
interface CachedBundleRefresh {
  promise: Promise<Bundle>;
  fetchedAtMs: number;
}
const refreshedBundlesCache = new Map<string, CachedBundleRefresh>();
const unmigratedLegacyKeys = new Set<string>();

// Next.js Server Action ID cache + scanned chunk URL registry (discards raw JS text after scanning!)
const nextActionIdCache = new Map<string, string>();
const scannedChunkUrls = new Set<string>();
const knownChunkPathsByRoute = new Map<string, string[]>();
const vaultSignedUrlsCache = new Map<string, Promise<CachedSignedMap>>();
const entitlementSignedUrlsCache = new Map<string, Promise<CachedSignedMap>>();

onAuthTokenChanged(() => {
  entitlementSignedUrlsCache.clear();
  vaultSignedUrlsCache.clear();
  refreshedBundlesCache.clear();
  unmigratedLegacyKeys.clear();
});

function extractScriptChunkPaths(text: string): string[] {
  const paths = new Set<string>();
  for (
    const m of text.matchAll(
      /(?:\/_next\/|(?<="))static\/chunks\/[^"'>\s\\]+\.js(?:\?[^"'>\s\\]*)?/g,
    )
  ) {
    const raw = m[0];
    paths.add(raw.startsWith("/_next/") ? raw : `/_next/${raw}`);
  }
  return [...paths];
}

function registerChunkPaths(routeKey: string, text: string): string[] {
  const paths = extractScriptChunkPaths(text);
  if (paths.length > 0) {
    const existing = knownChunkPathsByRoute.get(routeKey) ?? [];
    const merged = [...new Set([...existing, ...paths])];
    knownChunkPathsByRoute.set(routeKey, merged);
    return merged;
  }
  return knownChunkPathsByRoute.get(routeKey) ?? [];
}

let actionIdsLoadPromise: Promise<void> | undefined;
let actionIdsLoadedFolder: string | undefined;
let activeWebStateStore: LibraryStateStore | undefined;
const inFlightActionIdLookups = new Map<string, Promise<string>>();

/**
 * Binds the active SQLite `LibraryStateStore` so Next.js Server Action IDs persist
 * inside `library.db`'s `meta` table (`next_action_ids`) instead of a separate `actionIds.json`.
 */
export function setWebStateStore(store?: LibraryStateStore): void {
  activeWebStateStore = store;
  const resolvedStoreDir = store ? resolve(store.downloadFolder) : undefined;
  if (resolvedStoreDir && actionIdsLoadedFolder !== resolvedStoreDir) {
    actionIdsLoadPromise = undefined;
    actionIdsLoadedFolder = undefined;
  }
}

async function ensureActionIdsLoaded(options: Options): Promise<void> {
  if (!options.downloadFolder) return;
  const normFolder = resolve(options.downloadFolder);
  if (!actionIdsLoadPromise || actionIdsLoadedFolder !== normFolder) {
    const loadGen = actionCacheGeneration;
    actionIdsLoadedFolder = normFolder;
    actionIdsLoadPromise = (async () => {
      try {
        let saved: unknown;
        if (activeWebStateStore) {
          const rawMeta = activeWebStateStore.getMeta("next_action_ids");
          if (rawMeta) {
            saved = JSON.parse(rawMeta);
          }
        }
        if (!saved) {
          saved = await readJsonFile(normFolder, "actionIds.json");
        }
        if (
          actionCacheGeneration === loadGen &&
          saved &&
          typeof saved === "object" &&
          !Array.isArray(saved)
        ) {
          for (
            const [k, v] of Object.entries(saved as Record<string, unknown>)
          ) {
            if (typeof v === "string" && v && !nextActionIdCache.has(k)) {
              nextActionIdCache.set(k, v);
            }
          }
        }
      } catch {
        // Ignore unreadable or missing action IDs cache
      }
    })();
  }
  await actionIdsLoadPromise;
}

async function persistActionIds(options: Options): Promise<void> {
  if (
    !options.downloadFolder || options.dryRun || nextActionIdCache.size === 0
  ) {
    return;
  }
  const obj = Object.fromEntries(nextActionIdCache.entries());
  if (activeWebStateStore) {
    try {
      activeWebStateStore.setMeta("next_action_ids", JSON.stringify(obj));
      return;
    } catch {
      // Fall back to actionIds.json if DB closed
    }
  }
  await writeJsonFile(options.downloadFolder, "actionIds.json", obj).catch(
    () => {},
  );
}

let inFlight409Invalidation: Promise<void> | undefined;
let actionCacheGeneration = 0;
const invalidatedActionIds = new Set<string>();

function invalidateActionCachesOn409(
  options: Options,
  actionName?: string,
  staleActionId?: string,
): Promise<void> {
  if (
    staleActionId &&
    (invalidatedActionIds.has(staleActionId) ||
      (actionName &&
        nextActionIdCache.has(actionName) &&
        nextActionIdCache.get(actionName) !== staleActionId))
  ) {
    return inFlight409Invalidation ?? Promise.resolve();
  }
  if (inFlight409Invalidation) return inFlight409Invalidation;
  if (invalidatedActionIds.size > 32) invalidatedActionIds.clear();
  if (staleActionId) invalidatedActionIds.add(staleActionId);
  actionCacheGeneration++;
  inFlight409Invalidation = (async () => {
    try {
      nextActionIdCache.clear();
      scannedChunkUrls.clear();
      knownChunkPathsByRoute.clear();
      inFlightActionIdLookups.clear();
      actionIdsLoadPromise = Promise.resolve();
      if (activeWebStateStore && !options.dryRun) {
        try {
          activeWebStateStore.setMeta("next_action_ids", "{}");
        } catch {
          // ignore
        }
      } else if (options.downloadFolder && !options.dryRun) {
        await writeJsonFile(options.downloadFolder, "actionIds.json", {}).catch(
          () => {},
        );
      }
    } finally {
      inFlight409Invalidation = undefined;
    }
  })();
  return inFlight409Invalidation;
}

/**
 * Dynamically discovers a Next.js Server Action ID (`createServerReference`) from the page's client chunks.
 * Discards raw JS text immediately after scanning to avoid retaining 10-30 MB in memory.
 */
async function resolveNextActionId(
  actionName: string,
  pagePath: string,
  options: Options,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  await ensureActionIdsLoaded(options);
  const cached = nextActionIdCache.get(actionName);
  if (cached) return cached;

  const routeKey = pagePath.startsWith("/home/library/")
    ? "/home/library/[id]"
    : pagePath;
  const lookupKey = `${routeKey}::${actionName}`;

  const inFlight = inFlightActionIdLookups.get(lookupKey);
  if (inFlight) return waitWithCallerAbort(inFlight, signal);

  const lookupPromise = (async () => {
    for (let genRetry = 0; genRetry < 2; genRetry++) {
      const startGen = actionCacheGeneration;
      const scanChunks = async (
        paths: string[],
      ): Promise<string | undefined> => {
        const BATCH_SIZE = 6;
        let discoveredNew = false;
        const unscanned = paths.filter((p) => !scannedChunkUrls.has(p));
        for (let i = 0; i < unscanned.length; i += BATCH_SIZE) {
          if (actionCacheGeneration !== startGen) return undefined;
          const batch = unscanned.slice(i, i + BATCH_SIZE);
          const texts = await Promise.all(
            batch.map(async (chPath) => {
              try {
                const r = await fetchWithRetry(`${BASE_URL}${chPath}`, {
                  headers: { "User-Agent": userAgent },
                });
                if (r.ok) {
                  const js = await r.text();
                  scannedChunkUrls.add(chPath);
                  return js;
                }
                await r.body?.cancel().catch(() => {});
              } catch {
                // ignore transient chunk fetch failure
              }
              return "";
            }),
          );
          if (actionCacheGeneration !== startGen) return undefined;

          for (const js of texts) {
            if (!js) continue;
            for (
              const m of js.matchAll(
                /createServerReference\)?\(\s*["']([a-f0-9]+)["']\s*,[\s\S]{0,200}?,\s*["']([^"']+)["']\s*\)/g,
              )
            ) {
              if (nextActionIdCache.get(m[2]) !== m[1]) {
                nextActionIdCache.set(m[2], m[1]);
                discoveredNew = true;
              }
            }
            const cachedAfterScan = nextActionIdCache.get(actionName);
            if (cachedAfterScan) {
              if (discoveredNew) await persistActionIds(options);
              return cachedAfterScan;
            }
          }
        }
        if (discoveredNew) {
          await persistActionIds(options);
        }
        return nextActionIdCache.get(actionName);
      };

      const initialPaths = knownChunkPathsByRoute.get(routeKey) ?? [];
      if (initialPaths.length > 0) {
        const found = await scanChunks(initialPaths);
        if (found) return found;
        if (actionCacheGeneration !== startGen) continue;
      }

      const pageResp = await fetchWithRetry(`${BASE_URL}${pagePath}`, {
        headers: getHtmlHeaders(getRequestHeaders(options)),
      });
      await assertAuthenticatedResponse(
        pageResp,
        `Page ${pagePath} for ${actionName}`,
      );
      if (!pageResp.ok) {
        await pageResp.body?.cancel().catch(() => {});
        throw new Error(
          `Failed to load ${pagePath} to discover ${actionName}: HTTP ${pageResp.status}`,
        );
      }
      const html = await pageResp.text();
      if (actionCacheGeneration !== startGen) continue;
      const allPaths = registerChunkPaths(routeKey, html);
      if (allPaths.length > 0) {
        const found = await scanChunks(allPaths);
        if (found) return found;
        if (actionCacheGeneration !== startGen) continue;
      }
      break;
    }

    throw new Error(
      `Could not locate Next.js Server Action "${actionName}" in ${pagePath} client bundles`,
    );
  })().finally(() => {
    if (inFlightActionIdLookups.get(lookupKey) === lookupPromise) {
      inFlightActionIdLookups.delete(lookupKey);
    }
  });

  inFlightActionIdLookups.set(lookupKey, lookupPromise);
  return waitWithCallerAbort(lookupPromise, signal);
}

async function executeServerActionRsc(
  actionName: string,
  pagePath: string,
  buildRequest: () => { body: BodyInit; contentType?: string },
  options: Options,
  errorLabel: string,
  signal?: AbortSignal,
): Promise<Map<string, unknown>> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const actionId = await resolveNextActionId(
      actionName,
      pagePath,
      options,
      signal,
    );
    const { body, contentType } = buildRequest();
    const headers = getRequestHeaders(options);
    headers.set("Accept", "text/x-component");
    if (contentType) headers.set("Content-Type", contentType);
    headers.set("Next-Action", actionId);
    headers.set("Origin", BASE_URL);
    headers.set("Referer", `${BASE_URL}${pagePath}`);

    const resp = await fetchWithRetry(`${BASE_URL}${pagePath}`, {
      method: "POST",
      headers,
      body,
      signal,
    });

    if (resp.status === 409 && attempt === 0) {
      await resp.body?.cancel().catch(() => {});
      await invalidateActionCachesOn409(options, actionName, actionId);
      continue;
    }

    await assertAuthenticatedResponse(resp, errorLabel);

    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(
        `${errorLabel} failed: HTTP ${resp.status} ${resp.statusText}`,
      );
    }

    const bytes = new Uint8Array(await resp.arrayBuffer());
    return parseRscStream(bytes);
  }

  throw new Error(`${errorLabel} failed after retry`);
}

async function invokeNextServerAction<T = unknown>(
  actionName: string,
  pagePath: string,
  args: unknown[],
  options: Options,
  signal?: AbortSignal,
): Promise<T> {
  const rows = await executeServerActionRsc(
    actionName,
    pagePath,
    () => ({
      body: JSON.stringify(args),
      contentType: "text/plain;charset=UTF-8",
    }),
    options,
    `Server Action ${actionName}`,
    signal,
  );
  if (rows.has("1")) {
    return resolveFlightRefs(rows.get("1"), rows) as T;
  }
  for (const [id, val] of rows) {
    if (id !== "0" && val && typeof val === "object") {
      return resolveFlightRefs(val, rows) as T;
    }
  }
  throw new Error(`Empty response from Server Action ${actionName}`);
}

function encodeLibraryKeyPath(gameKey: string): string {
  if (/^group\//i.test(gameKey)) {
    return `/home/library/group/${encodeURIComponent(gameKey.slice(6))}`;
  }
  return `/home/library/${encodeURIComponent(gameKey)}`;
}

interface RawUserLibraryProps {
  vaultItems?: RawLibraryItem[];
  bundleItems?: RawLibraryItem[];
}

async function decodeRscOrHtmlResponse(
  response: Response,
  routePath: string,
): Promise<Uint8Array> {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/x-component")) {
    const flightBytes = new Uint8Array(await response.arrayBuffer());
    if (!knownChunkPathsByRoute.has(routePath)) {
      registerChunkPaths(routePath, textDecoder.decode(flightBytes));
    }
    return flightBytes;
  }
  const html = await response.text();
  registerChunkPaths(routePath, html);
  return extractFlightBytesFromHtml(html);
}

async function fetchUserLibraryProps(
  options: Options,
): Promise<RawUserLibraryProps> {
  const headers = getRscHeaders(getRequestHeaders(options));
  const response = await fetchWithRetry(`${BASE_URL}${LIBRARY_PATH}`, {
    headers,
  });
  await assertAuthenticatedResponse(response, "Humble Library");
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(
      `Failed to fetch Humble Library: HTTP ${response.status} ${response.statusText}. Please verify your cookie.txt / auth token.`,
    );
  }

  const flightBytes = await decodeRscOrHtmlResponse(response, LIBRARY_PATH);
  const rows = parseRscStream(flightBytes);
  for (const [, rowVal] of rows) {
    const found = findObjectWithKeys(rowVal, ["vaultItems", "bundleItems"]);
    if (found) {
      return resolveFlightRefs(found, rows) as RawUserLibraryProps;
    }
  }

  const statusResp = await fetchWithRetry(
    `${BASE_URL}/api/auth/session-status`,
    { headers: getRequestHeaders(options) },
  ).catch(() => undefined);
  if (statusResp?.ok) {
    const statusJson = await statusResp.json().catch(() => ({}));
    if (statusJson?.status === "anonymous") {
      throw new AuthError(
        "Humble Bundle session is anonymous or expired. Please log in at https://www.humblebundle.com/home/library and export fresh cookies to cookie.txt.",
      );
    }
  } else {
    await statusResp?.body?.cancel().catch(() => {});
  }

  throw new AuthError(
    "Unable to locate UserLibrary data on /home/library. Your session cookies may have expired.",
  );
}

/**
 * Checks whether the current `options.authToken` represents an authenticated Humble Bundle session.
 */
export async function checkAuthStatus(
  options: Options,
): Promise<{ authenticated: boolean; email?: string; reason?: string }> {
  try {
    const resp = await fetchWithRetry(
      `${BASE_URL}/api/auth/session-status`,
      { headers: getRequestHeaders(options) },
    );
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      return {
        authenticated: false,
        reason: `HTTP ${resp.status} ${resp.statusText}`,
      };
    }
    const json = await resp.json().catch(() => null);
    if (!json || typeof json !== "object") {
      return {
        authenticated: false,
        reason: "Non-JSON response from session-status endpoint",
      };
    }
    const isAuthenticated = json.status === "authenticated" ||
      json.authenticated === true ||
      typeof json.email === "string";
    if (!isAuthenticated || json.status === "anonymous") {
      return {
        authenticated: false,
        reason: "Session is anonymous or expired",
      };
    }
    return {
      authenticated: true,
      email: typeof json.email === "string" ? json.email : undefined,
    };
  } catch (err) {
    return {
      authenticated: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

function seedInlineSignedUrlsCache(
  entitlementId: string | undefined,
  rawSignedUrls: unknown,
): void {
  if (!entitlementId || !rawSignedUrls) return;
  const extracted = extractInlineSignedUrls(rawSignedUrls);
  if (!extracted) return;
  if (entitlementSignedUrlsCache.size >= MAX_SIGNED_URL_CACHE_ENTRIES) {
    const oldest = entitlementSignedUrlsCache.keys().next().value;
    if (oldest) entitlementSignedUrlsCache.delete(oldest);
  }
  entitlementSignedUrlsCache.set(entitlementId, Promise.resolve(extracted));
}

export function convertLibraryItemToBundle(
  gameKey: string,
  item: RawLibraryItem,
): Bundle {
  return mapLibraryItemToBundle(gameKey, item, (entId, rawSigned) => {
    seedInlineSignedUrlsCache(entId, rawSigned);
  });
}

/**
 * Fetches order details for an individual bundle (`productEntitlementId` on `/home/library/<id>`
 * or `group/<id>` on `/home/library/group/<id>`).
 */
export async function fetchBundleDetails(
  baseUrl: string,
  gameKey: string,
  headers: Headers,
  signal?: AbortSignal,
): Promise<Bundle> {
  const itemPath = encodeLibraryKeyPath(gameKey);
  const maxParseAttempts = 4;

  for (let attempt = 1; attempt <= maxParseAttempts; attempt++) {
    const reqHeaders = attempt === 1 || attempt === 3
      ? getRscHeaders(headers)
      : getHtmlHeaders(headers);
    const response = await fetchWithRetry(
      `${baseUrl}${itemPath}`,
      { headers: reqHeaders, signal },
    );
    await assertAuthenticatedResponse(response, `Bundle ${gameKey}`);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(
        `Failed to fetch bundle details for ${gameKey}: HTTP ${response.status} ${response.statusText}`,
      );
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      return await response.json();
    }

    const flightBytes = await decodeRscOrHtmlResponse(
      response,
      "/home/library/[id]",
    );
    const rows = parseRscStream(flightBytes);
    for (const [, rowVal] of rows) {
      const found = findObjectWithKeys(rowVal, ["userLibraryItem"]);
      if (found?.userLibraryItem) {
        const resolvedItem = resolveFlightRefs(
          found.userLibraryItem,
          rows,
        ) as RawLibraryItem | undefined;
        if (resolvedItem && typeof resolvedItem === "object") {
          return convertLibraryItemToBundle(gameKey, resolvedItem);
        }
      }
    }

    if (isNextJsSoft404(rows)) {
      throw new Error(
        `Failed to fetch bundle details for ${gameKey}: HTTP 404 Not Found`,
      );
    }

    if (attempt < maxParseAttempts) {
      await delay(600 * Math.pow(2, attempt - 1), { signal });
    }
  }

  throw new Error(
    `Could not parse bundle details for ${gameKey} from ${itemPath}`,
  );
}

interface SignedUrlActionResult {
  ok: boolean;
  code?: string;
  data?: {
    signedUrls: Record<string, Record<string, Record<string, string>>>;
    expiresAt?: string;
  };
}

interface SignedBatchCallbacks {
  resolve: (val: CachedSignedMap) => void;
  reject: (err: unknown) => void;
}

interface PendingSignedBatch {
  options: Options;
  items: Map<string, SignedBatchCallbacks[]>;
  timer: ReturnType<typeof setTimeout>;
}

const pendingEntitlementBatches = new Map<string, PendingSignedBatch>();

function parseSignedBatchResult(
  res: SignedUrlActionResult | undefined,
  formatError: (res?: SignedUrlActionResult) => string,
): CachedSignedMap {
  if (!res?.ok || !res.data?.signedUrls) {
    throw new Error(formatError(res));
  }
  const now = Date.now();
  const parsedExp = res.data.expiresAt ? Date.parse(res.data.expiresAt) : NaN;
  // Never inflate a server-returned near-expiry/past timestamp into a fake 6-min fresh window
  const expiresAtMs = Number.isFinite(parsedExp) ? parsedExp : now + 3600_000;
  return {
    signedUrls: res.data.signedUrls,
    expiresAtMs,
  };
}

function flushSignedBatch(
  batch: PendingSignedBatch,
  actionName: string,
  pagePath: string,
  formatError: (res?: SignedUrlActionResult) => string,
): void {
  const entries = [...batch.items.entries()];
  const ids = entries.map(([id]) => id);
  invokeNextServerAction<SignedUrlActionResult>(
    actionName,
    pagePath,
    [ids],
    batch.options,
  )
    .then((res) => {
      const sharedMap = parseSignedBatchResult(res, formatError);
      for (const [, callbacks] of entries) {
        for (const cb of callbacks) cb.resolve(sharedMap);
      }
    })
    .catch(async (err) => {
      if (ids.length > 1 && !(err instanceof AuthError)) {
        await Promise.all(
          entries.map(async ([singleId, callbacks]) => {
            try {
              const singleRes = await invokeNextServerAction<
                SignedUrlActionResult
              >(actionName, pagePath, [[singleId]], batch.options);
              const singleMap = parseSignedBatchResult(singleRes, formatError);
              for (const cb of callbacks) cb.resolve(singleMap);
            } catch (singleErr) {
              for (const cb of callbacks) cb.reject(singleErr);
            }
          }),
        );
        return;
      }
      for (const [, callbacks] of entries) {
        for (const cb of callbacks) cb.reject(err);
      }
    });
}

function createBatchTimer(fn: () => void): ReturnType<typeof setTimeout> {
  // Keep this 15 ms batch flush timer ref'd: callers await the Promise resolved by `fn()`,
  // so unref'ing it lets Deno exit immediately with code 0 when < 25 items are queued and
  // no other ref'd handles exist on the event loop.
  return setTimeout(fn, 15);
}

function enqueueSignedBatchItem(
  batch: PendingSignedBatch,
  id: string,
  resolve: (val: CachedSignedMap) => void,
  reject: (err: unknown) => void,
  onFlush: () => void,
): void {
  const list = batch.items.get(id) ?? [];
  list.push({ resolve, reject });
  batch.items.set(id, list);

  if (batch.items.size >= 25) {
    clearTimeout(batch.timer);
    onFlush();
  }
}

function getOrRefreshCachedSignedMap(
  cache: Map<string, Promise<CachedSignedMap>>,
  key: string,
  forceRefresh: boolean,
  startFetch: () => Promise<CachedSignedMap>,
  signal?: AbortSignal,
): Promise<CachedSignedMap> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException("Aborted", "AbortError"),
    );
  }
  if (forceRefresh) {
    cache.delete(key);
  } else {
    const existing = cache.get(key);
    if (existing) {
      return waitWithCallerAbort(
        existing.then((cached) => {
          if (cached.expiresAtMs > Date.now() + 5 * 60_000) {
            return cached;
          }
          if (cache.get(key) !== existing) {
            return getOrRefreshCachedSignedMap(
              cache,
              key,
              false,
              startFetch,
              signal,
            );
          }
          cache.delete(key);
          return getOrRefreshCachedSignedMap(
            cache,
            key,
            true,
            startFetch,
            signal,
          );
        }),
        signal,
      );
    }
  }
  if (cache.size >= MAX_SIGNED_URL_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  const promise = startFetch();
  cache.set(key, promise);
  promise.catch(() => {
    if (cache.get(key) === promise) {
      cache.delete(key);
    }
  });
  return waitWithCallerAbort(promise, signal);
}

function fetchEntitlementSignedMap(
  entitlementId: string,
  gameKey: string,
  options: Options,
  forceRefresh = false,
  signal?: AbortSignal,
): Promise<CachedSignedMap> {
  return getOrRefreshCachedSignedMap(
    entitlementSignedUrlsCache,
    entitlementId,
    forceRefresh,
    () =>
      new Promise<CachedSignedMap>((resolvePromise, rejectPromise) => {
        const flush = (b: PendingSignedBatch) => {
          pendingEntitlementBatches.delete(gameKey);
          flushSignedBatch(
            b,
            "getSignedUrlsForEntitlements",
            encodeLibraryKeyPath(gameKey),
            (res) =>
              `Unable to sign bundle download URLs (${
                res?.code ?? "unknown error"
              })`,
          );
        };

        let batch = pendingEntitlementBatches.get(gameKey);
        if (!batch) {
          const newBatch: PendingSignedBatch = {
            options,
            items: new Map(),
            timer: createBatchTimer(() => flush(newBatch)),
          };
          pendingEntitlementBatches.set(gameKey, newBatch);
          batch = newBatch;
        }

        enqueueSignedBatchItem(
          batch,
          entitlementId,
          resolvePromise,
          rejectPromise,
          () => flush(batch!),
        );
      }),
    signal,
  );
}

function lookupSignedUrlInMap(
  signedUrls: Record<string, Record<string, Record<string, string>>>,
  subproductMachineName: string,
  downloadKey: string | undefined,
  relFilename: string,
): string | undefined {
  const encodedRel = encodeRfc3986Path(relFilename);
  const candidates = [encodedRel, relFilename];

  const tryDownloadGroup = (
    dlGroup: Record<string, Record<string, string>> | undefined,
  ): string | undefined => {
    if (!dlGroup) return undefined;
    if (downloadKey && dlGroup[downloadKey]) {
      for (const c of candidates) {
        if (dlGroup[downloadKey][c]) return dlGroup[downloadKey][c];
      }
    }
    for (const files of Object.values(dlGroup)) {
      for (const c of candidates) {
        if (files?.[c]) return files[c];
      }
    }
    return undefined;
  };

  const direct = tryDownloadGroup(signedUrls[subproductMachineName]);
  if (direct) return direct;

  if (downloadKey) {
    for (const dlGroup of Object.values(signedUrls)) {
      const files = dlGroup?.[downloadKey];
      if (files) {
        for (const c of candidates) {
          if (files[c]) return files[c];
        }
      }
    }
  }

  const entries = Object.values(signedUrls);
  if (entries.length === 1) {
    return tryDownloadGroup(entries[0]);
  }
  return undefined;
}

/**
 * Signs or refreshes a bundle item's download URL via `getSignedUrlsForEntitlements`,
 * falling back to single-item signing or re-querying bundle details when needed.
 */
export async function refreshDownloadUrl(
  download: DownloadInfo,
  options: Options,
  forceRefresh = false,
  signal?: AbortSignal,
): Promise<URL> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  const relFile = download.webFilename ?? download.fileName;

  if (download.entitlementId) {
    const cachedMap = await fetchEntitlementSignedMap(
      download.entitlementId,
      download.gameKey,
      options,
      forceRefresh,
      signal,
    );
    const signed = lookupSignedUrlInMap(
      cachedMap.signedUrls,
      download.machineName,
      download.downloadKey,
      relFile,
    );
    if (signed) {
      return new URL(signed);
    }
    // Single-item retry if a multi-item batch returned keys under an unexpected subproduct alias
    if (Object.keys(cachedMap.signedUrls).length > 1) {
      try {
        const singleRes = await invokeNextServerAction<SignedUrlActionResult>(
          "getSignedUrlsForEntitlements",
          encodeLibraryKeyPath(download.gameKey),
          [[download.entitlementId]],
          options,
          signal,
        );
        const singleMap = parseSignedBatchResult(
          singleRes,
          (r) => `Unable to sign single entitlement (${r?.code ?? "unknown"})`,
        );
        const singleSigned = lookupSignedUrlInMap(
          singleMap.signedUrls,
          download.machineName,
          download.downloadKey,
          relFile,
        );
        if (singleSigned) return new URL(singleSigned);
      } catch (err) {
        if (err instanceof AuthError) throw err;
      }
    }
  }

  const isLegacyKey = !isMigratedPlatformKey(download.gameKey);
  if (isLegacyKey && unmigratedLegacyKeys.has(download.gameKey)) {
    throw new LegacyUnmigratedError(download.bundle, download.gameKey);
  }

  const nowMs = Date.now();
  const cachedBundle = refreshedBundlesCache.get(download.gameKey);
  let bundlePromise: Promise<Bundle>;
  if (
    !cachedBundle ||
    forceRefresh ||
    nowMs - cachedBundle.fetchedAtMs > REFRESHED_BUNDLE_TTL_MS
  ) {
    if (refreshedBundlesCache.size >= MAX_REFRESHED_BUNDLES_CACHE) {
      const oldest = refreshedBundlesCache.keys().next().value;
      if (oldest) refreshedBundlesCache.delete(oldest);
    }
    // Isolate shared bundle refresh from any single caller's AbortSignal
    const created = fetchBundleDetails(
      BASE_URL,
      download.gameKey,
      getRequestHeaders(options),
    ).catch((err) => {
      if (refreshedBundlesCache.get(download.gameKey)?.promise === created) {
        refreshedBundlesCache.delete(download.gameKey);
      }
      if (
        isLegacyKey &&
        err instanceof Error &&
        (err.message.includes("HTTP 404") ||
          err.message.includes("Could not parse bundle details"))
      ) {
        unmigratedLegacyKeys.add(download.gameKey);
        throw new LegacyUnmigratedError(download.bundle, download.gameKey);
      }
      throw err;
    });
    bundlePromise = created;
    refreshedBundlesCache.set(download.gameKey, {
      promise: created,
      fetchedAtMs: nowMs,
    });
  } else {
    bundlePromise = cachedBundle.promise;
  }

  const bundleDetails: Bundle = await waitWithCallerAbort(
    bundlePromise,
    signal,
  );

  let fallbackUrl: URL | undefined;
  for (const subProduct of bundleDetails.subproducts) {
    if (subProduct.machine_name === download.machineName) {
      if (
        subProduct.entitlement_id &&
        subProduct.entitlement_id !== download.entitlementId
      ) {
        const cachedMap = await fetchEntitlementSignedMap(
          subProduct.entitlement_id,
          download.gameKey,
          options,
          forceRefresh,
          signal,
        );
        const signed = lookupSignedUrlInMap(
          cachedMap.signedUrls,
          subProduct.machine_name,
          download.downloadKey,
          relFile,
        );
        if (signed) return new URL(signed);
      }

      // Use extractLastPathSegment so `#` and `?` in migrated filenames (e.g. `Issue #1.cbz`) never truncate
      const expectedWebBase = download.webFilename
        ? extractLastPathSegment(download.webFilename)
        : download.fileName;

      for (const dl of subProduct.downloads) {
        for (const struct of dl.download_struct) {
          if (!struct.url) continue;
          const targetUrlStr = options.torrent && struct.url.bittorrent
            ? struct.url.bittorrent
            : struct.url.web;
          if (!/^https?:\/\//i.test(targetUrlStr)) continue;
          const parsedUrl = new URL(targetUrlStr);
          const urlBase = safeDecodeURIComponent(basename(parsedUrl.pathname));
          if (urlBase === expectedWebBase || urlBase === download.fileName) {
            return parsedUrl;
          }
          if ((struct.name ?? download.fileName) === download.structName) {
            fallbackUrl = parsedUrl;
          }
        }
      }
    }
  }
  if (fallbackUrl) return fallbackUrl;
  throw new Error(`Could not find updated URL for ${download.fileName}`);
}

interface FilterUserLibraryResponse {
  results?: RawLibraryItem[];
  pagination?: {
    page: number;
    totalPages: number;
    totalDocs: number;
  };
  success?: boolean;
  error?: string;
}

const FILTER_LIBRARY_PAGE_LIMIT = 2000;

async function fetchFilteredLibraryPage(
  page: number,
  options: Options,
): Promise<FilterUserLibraryResponse> {
  const rows = await executeServerActionRsc(
    "filterUserLibrary",
    LIBRARY_PATH,
    () => {
      const fd = new FormData();
      fd.append("_1_requestId", String(page));
      fd.append("_1_query", "");
      fd.append("_1_sort", "mostRecent");
      fd.append("_1_cursor", String(FILTER_LIBRARY_PAGE_LIMIT * page));
      fd.append("_1_page", String(page));
      fd.append("_1_limit", String(FILTER_LIBRARY_PAGE_LIMIT));
      fd.append("_1_hideRevealed", "false");
      fd.append("_1_hideExpired", "false");
      fd.append("_1_dateExpires", "");
      fd.append(
        "0",
        JSON.stringify([
          {
            results: [],
            pagination: { page: 1, totalPages: 1, totalDocs: 0 },
            success: true,
          },
          "$K1",
        ]),
      );
      return { body: fd };
    },
    options,
    `filterUserLibrary on page ${page}`,
  );
  for (const id of ["1", "0", "2"]) {
    if (rows.has(id)) {
      const val = resolveFlightRefs(rows.get(id), rows) as
        | FilterUserLibraryResponse
        | undefined;
      if (val && typeof val === "object" && "pagination" in val) {
        return val;
      }
    }
  }
  // Throw on unparseable RSC so fetchAllLibraryItems never treats a broken page as empty/complete!
  throw new Error(`Unparseable filterUserLibrary response on page ${page}`);
}

async function fetchAllLibraryItems(
  options: Options,
): Promise<{ items: RawLibraryItem[]; complete: boolean }> {
  const firstPage = await fetchFilteredLibraryPage(1, options);
  if (!firstPage.success || !firstPage.results) {
    return { items: [], complete: false };
  }
  const totalPages = firstPage.pagination?.totalPages ?? 1;
  if (totalPages <= 1) {
    return { items: firstPage.results, complete: true };
  }

  const allItems: RawLibraryItem[] = [...firstPage.results];
  const failedPages: number[] = [];
  let authErr: AuthError | undefined;
  const pageQueue = newQueue(5);
  for (let p = 2; p <= totalPages; p++) {
    const pageNum = p;
    pageQueue.add(async () => {
      if (authErr) return;
      try {
        const res = await fetchFilteredLibraryPage(pageNum, options);
        if (!res.success || !Array.isArray(res.results)) {
          failedPages.push(pageNum);
          return;
        }
        allItems.push(...res.results);
      } catch (err) {
        if (err instanceof AuthError) {
          authErr = err;
          return;
        }
        failedPages.push(pageNum);
      }
    })?.catch(() => {});
  }
  await pageQueue.done();
  if (authErr) throw authErr;
  let stillFailed = 0;
  for (const pageNum of failedPages) {
    try {
      const retried = await fetchFilteredLibraryPage(pageNum, options);
      if (!retried.success || !Array.isArray(retried.results)) {
        stillFailed++;
      } else {
        allItems.push(...retried.results);
      }
    } catch (err) {
      if (err instanceof AuthError) throw err;
      stillFailed++;
    }
  }
  return { items: allItems, complete: stillFailed === 0 };
}

const OFFLINE_CACHEABLE_COMMANDS = new Set<string>(
  Object.entries(COMMAND_SCHEMA)
    .filter(([, s]) => s.offlineCacheable)
    .map(([cmd]) => cmd),
);

/**
 * Fetches all purchased bundles from the Humble Bundle account (`/home/library` + `filterUserLibrary`).
 * Uses `LibraryStateStore` (`library.db`) as the primary cache with crash-safe per-bundle WAL commits,
 * and preserves unmigrated legacy orders (`is_legacy = 1`) until Humble migrates them.
 */
export async function getAllBundles(
  options: Options,
  totals: Totals,
  queues: Queues,
  progress: MultiBarWrapper,
  preloadedDiskBundles?: Bundle[],
  signal?: AbortSignal,
  stateStore?: LibraryStateStore,
): Promise<Bundle[]> {
  if (stateStore) {
    setWebStateStore(stateStore);
  }
  const targetBundleKeys = parseBundleKeys(options.bundleKey);
  const rawRequestedKeys = (options.bundleKey ?? [])
    .flatMap((entry) => entry.split(","))
    .map((part) => normalizeBundleKey(part))
    .filter(Boolean);

  // Fast targeted SQLite load when `-k` is passed (avoids deserializing 1,000+ raw_json blobs!)
  const existingDiskBundles: Bundle[] = preloadedDiskBundles !== undefined
    ? preloadedDiskBundles
    : stateStore
    ? (targetBundleKeys && !options.forceUpdate
      ? stateStore.loadBundlesByKeys(targetBundleKeys)
      : stateStore.loadBundles())
    : [];

  function sortBundlesByCreatedDesc(bundles: Bundle[]): Bundle[] {
    const times = new Map<Bundle, number>();
    for (const b of bundles) {
      times.set(b, Date.parse(b.created) || 0);
    }
    return bundles.sort((a, b) => (times.get(b) ?? 0) - (times.get(a) ?? 0));
  }

  const cmd = options.command?.toLowerCase() ?? COMMANDS.ebooks;
  const offlineBundles = targetBundleKeys
    ? existingDiskBundles.filter((b) =>
      b.gamekey && targetBundleKeys.has(b.gamekey.toLowerCase())
    )
    : existingDiskBundles;
  const offlineKeySet = new Set(
    offlineBundles.map((b) => b.gamekey.toLowerCase()),
  );
  const hasAllRequestedOffline = rawRequestedKeys.length === 0 ||
    rawRequestedKeys.every((rawKey) => {
      const lower = rawKey.toLowerCase();
      if (offlineKeySet.has(lower)) return true;
      if (lower.startsWith("group/")) {
        return offlineKeySet.has(lower.slice(6));
      }
      if (isMigratedPlatformKey(lower)) {
        return offlineKeySet.has(`group/${lower}`);
      }
      return false;
    });
  if (
    !options.update &&
    !options.forceUpdate &&
    offlineBundles.length > 0 &&
    hasAllRequestedOffline &&
    (!options.authToken || OFFLINE_CACHEABLE_COMMANDS.has(cmd))
  ) {
    totals.bundles = offlineBundles.length;
    progressDebug(
      progress,
      `Using ${offlineBundles.length} cached bundles from library.db`,
    );
    return sortBundlesByCreatedDesc(offlineBundles);
  }

  const legacyPoolMap = new Map<string, Bundle>();
  if (stateStore && !targetBundleKeys) {
    for (const b of stateStore.loadLegacyBundles()) {
      if (b?.gamekey && !isMigratedPlatformKey(b.gamekey)) {
        legacyPoolMap.set(b.gamekey, b);
      }
    }
  }
  for (const b of existingDiskBundles) {
    if (b?.gamekey && !isMigratedPlatformKey(b.gamekey)) {
      if (!legacyPoolMap.has(b.gamekey)) {
        legacyPoolMap.set(b.gamekey, b);
      }
    }
  }
  const legacyPool = [...legacyPoolMap.values()];

  const priorMigratedByKey = new Map<string, Bundle>();
  for (const b of existingDiskBundles) {
    if (b?.gamekey && isMigratedPlatformKey(b.gamekey)) {
      priorMigratedByKey.set(b.gamekey.toLowerCase(), b);
    }
  }
  const cachedBundles: Bundle[] = options.forceUpdate
    ? []
    : [...priorMigratedByKey.values()];
  const allTargetsAreExplicitUuids = rawRequestedKeys.length > 0 &&
    rawRequestedKeys.every((k) => isMigratedPlatformKey(k));

  const allLiveBundleIds = new Set<string>();
  const downloadableBundleIds = new Set<string>();
  const allLiveTitlesLower = new Set<string>();
  const liveTitleById = new Map<string, string>();
  const liveMetaUpdatedAtById = new Map<string, number>();
  let isCompleteLiveCatalog = false;

  if (allTargetsAreExplicitUuids) {
    for (const k of rawRequestedKeys) {
      // Reuse canonical cached key (`group/<uuid>`) when targeting a known Choice group by bare UUID
      const groupAlias = `group/${k.toLowerCase()}`;
      const canonicalId = !k.toLowerCase().startsWith("group/") &&
          priorMigratedByKey.has(groupAlias)
        ? priorMigratedByKey.get(groupAlias)!.gamekey
        : k;
      allLiveBundleIds.add(canonicalId);
      downloadableBundleIds.add(canonicalId);
    }
  } else {
    let allItems: RawLibraryItem[] = [];
    try {
      progressDebug(
        progress,
        "Scanning full Humble library via filterUserLibrary...",
      );
      const res = await fetchAllLibraryItems(options);
      allItems = res.items;
      isCompleteLiveCatalog = res.complete && allItems.length > 0;
    } catch (err) {
      if (err instanceof AuthError) throw err;
      allItems = [];
      isCompleteLiveCatalog = false;
    }

    if (allItems.length > 0) {
      for (const item of allItems) {
        const id = item.itemType === "entitlement-group"
          ? `group/${item.id}`
          : item.productEntitlementId;
        if (!id) continue;
        allLiveBundleIds.add(id);
        const bundleTitle = item.subTitle || item.title;
        if (bundleTitle) {
          const lower = bundleTitle.trim().toLowerCase();
          allLiveTitlesLower.add(lower);
          liveTitleById.set(id, lower);
        }
        const metaTs = Date.parse(
          (item as unknown as { updatedAt?: string }).updatedAt ||
            item.choiceDate ||
            item.releaseDate ||
            "",
        );
        if (Number.isFinite(metaTs)) {
          const lk = id.toLowerCase();
          const prevTs = liveMetaUpdatedAtById.get(lk) ?? -Infinity;
          if (metaTs > prevTs) {
            liveMetaUpdatedAtById.set(lk, metaTs);
          }
        }
        if (
          item.type === "download_drm_free" ||
          item.deliveryMethods?.includes("download") ||
          (item.entitlements?.downloads?.length ?? 0) > 0
        ) {
          downloadableBundleIds.add(id);
        }
      }
    } else {
      isCompleteLiveCatalog = false;
      let libProps: RawUserLibraryProps;
      try {
        libProps = await fetchUserLibraryProps(options);
      } catch (err) {
        if (offlineBundles.length > 0 && !options.update) {
          progressDebug(
            progress,
            `Network error fetching library (${
              err instanceof Error ? err.message : String(err)
            }); falling back to cached catalog`,
          );
          totals.bundles = offlineBundles.length;
          return sortBundlesByCreatedDesc(offlineBundles);
        }
        throw err;
      }

      for (const b of libProps.bundleItems ?? []) {
        const id = b.type === "entitlement-group" && b.id
          ? `group/${b.id}`
          : (b.productEntitlementId ?? b.id);
        if (!id) continue;
        allLiveBundleIds.add(id);
        if (b.title) {
          const lower = b.title.trim().toLowerCase();
          allLiveTitlesLower.add(lower);
          liveTitleById.set(id, lower);
        }
        if (
          b.type === "download_drm_free" ||
          b.deliveryMethods?.includes("download") ||
          (b.entitlements?.downloads?.length ?? 0) > 0
        ) {
          downloadableBundleIds.add(id);
        }
      }
    }
  }

  const needsKeyOnlyBundles = cmd === COMMANDS.bundles ||
    cmd === COMMANDS.details ||
    cmd === COMMANDS.search ||
    cmd === COMMANDS.unclaimed ||
    Boolean(options.externalLinks);
  const cachedByKeyLower = new Map<string, Bundle>();
  for (const b of cachedBundles) {
    cachedByKeyLower.set(b.gamekey.toLowerCase(), b);
  }
  const allLiveBundleIdsLower = new Set(
    [...allLiveBundleIds].map((id) => id.toLowerCase()),
  );

  const idsToFetch = [...allLiveBundleIds].filter((id) => {
    const lowerId = id.toLowerCase();
    if (targetBundleKeys && !targetBundleKeys.has(lowerId)) {
      return false;
    }
    const existing = cachedByKeyLower.get(lowerId);
    if (existing) {
      if (options.update && targetBundleKeys?.has(lowerId)) {
        return true;
      }
      if (options.update) {
        const liveUpdatedMs = liveMetaUpdatedAtById.get(lowerId);
        const parsedUpdated = existing.updated_at
          ? Date.parse(existing.updated_at)
          : NaN;
        const cachedAnchorMs = Number.isFinite(parsedUpdated)
          ? parsedUpdated
          : Math.max(
            Date.parse(existing.synced_at || "") || 0,
            Date.parse(existing.created || "") || 0,
          );
        if (
          liveUpdatedMs !== undefined &&
          liveUpdatedMs > cachedAnchorMs + 60_000
        ) {
          return true;
        }
      }
      return false;
    }
    if (!needsKeyOnlyBundles && !downloadableBundleIds.has(id)) {
      return false;
    }
    return true;
  });
  const idsToFetchLower = new Set<string>();
  for (const id of idsToFetch) {
    const l = id.toLowerCase();
    idsToFetchLower.add(l);
    if (!l.startsWith("group/")) idsToFetchLower.add(`group/${l}`);
  }

  const liveBundlesByKey = new Map<string, Bundle>();
  for (const b of cachedBundles) {
    const lowerKey = b.gamekey.toLowerCase();
    if (idsToFetchLower.has(lowerKey)) continue;
    if (targetBundleKeys && !targetBundleKeys.has(lowerKey)) continue;
    if (isCompleteLiveCatalog && !allLiveBundleIdsLower.has(lowerKey)) {
      continue;
    }
    liveBundlesByKey.set(lowerKey, b);
  }

  if (idsToFetch.length > 0) {
    const headers = getRequestHeaders(options);
    const progressBar: SingleBarWrapper = progress.create(
      idsToFetch.length,
      0,
      {
        file: "Bundles",
      },
    );

    let authErrorCaught: AuthError | undefined;
    for (const bundleId of idsToFetch) {
      queues.orderInfo.add(async () => {
        if (signal?.aborted || authErrorCaught) return;
        try {
          let bundleDetails: Bundle;
          try {
            bundleDetails = await fetchBundleDetails(
              BASE_URL,
              bundleId,
              headers,
              signal,
            );
          } catch (fetchErr) {
            if (
              allTargetsAreExplicitUuids &&
              !bundleId.startsWith("group/") &&
              fetchErr instanceof Error &&
              fetchErr.message.includes("HTTP 404")
            ) {
              bundleDetails = await fetchBundleDetails(
                BASE_URL,
                `group/${bundleId}`,
                headers,
                signal,
              );
            } else {
              throw fetchErr;
            }
          }
          const liveTs = liveMetaUpdatedAtById.get(bundleId.toLowerCase());
          if (liveTs !== undefined) {
            bundleDetails.updated_at = new Date(liveTs).toISOString();
          }
          bundleDetails.synced_at = new Date().toISOString();
          liveBundlesByKey.set(
            bundleDetails.gamekey.toLowerCase(),
            bundleDetails,
          );
          if (!options.dryRun && stateStore) {
            try {
              stateStore.upsertBundle(bundleDetails);
            } catch {
              // Final batch sync will retry
            }
          }
        } catch (err) {
          if (signal?.aborted) return;
          if (err instanceof AuthError) {
            authErrorCaught = err;
            return;
          }
          const priorCached = priorMigratedByKey.get(bundleId.toLowerCase());
          if (priorCached) {
            liveBundlesByKey.set(
              priorCached.gamekey.toLowerCase(),
              priorCached,
            );
          }
          const failedTitle = liveTitleById.get(bundleId);
          if (failedTitle && !priorCached) {
            allLiveTitlesLower.delete(failedTitle);
          }
          progress.log(
            `Warning: Skipping bundle ${bundleId}${
              failedTitle ? ` ("${failedTitle}")` : ""
            } after retries: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        } finally {
          progressBar.increment();
        }
      })?.catch(() => {});
    }

    await queues.orderInfo.done();
    progressBar.stop();
    progress.remove(progressBar);
    if (authErrorCaught) {
      throw authErrorCaught;
    }
  }

  const liveBundles = [...liveBundlesByKey.values()];
  const enrichedMutated = enrichMigratedBundlesFromLegacy(
    liveBundles,
    legacyPool,
  );

  const allRetainedLegacy = allTargetsAreExplicitUuids
    ? []
    : mergeUnmigratedLegacyBundles(
      liveBundles,
      legacyPool,
      allLiveTitlesLower,
    );
  const filteredLegacy = targetBundleKeys
    ? allRetainedLegacy.filter((b) =>
      targetBundleKeys.has(b.gamekey.toLowerCase())
    )
    : allRetainedLegacy;

  if (filteredLegacy.length > 0 && !targetBundleKeys) {
    progress.log(
      `Preserved ${filteredLegacy.length} unmigrated legacy bundle(s) from local cache alongside ${
        Math.max(allLiveBundleIds.size, liveBundles.length)
      } migrated Humble library bundles`,
    );
  }

  totals.bundles = targetBundleKeys
    ? liveBundles.length + filteredLegacy.length
    : Math.max(allLiveBundleIds.size, liveBundles.length) +
      filteredLegacy.length;

  const combinedBundles = [...liveBundles, ...filteredLegacy];
  const needsPruneOrPersist = idsToFetch.length > 0 ||
    enrichedMutated ||
    (isCompleteLiveCatalog &&
      !targetBundleKeys &&
      liveBundles.length !== cachedBundles.length);

  if (!options.dryRun && stateStore && needsPruneOrPersist) {
    stateStore.syncBundles(combinedBundles, {
      pruneMissing: !targetBundleKeys && isCompleteLiveCatalog,
    });
  }

  return sortBundlesByCreatedDesc(combinedBundles);
}

/**
 * Retrieves all items in the Humble Vault (formerly Humble Trove) catalog from `/home/library`.
 */
export async function getAllTroves(
  options: Options,
  stateStore?: LibraryStateStore,
): Promise<Trove[]> {
  if (stateStore) setWebStateStore(stateStore);
  const cachedTroves = stateStore
    ? stateStore.loadTroves(false)
    : await readJsonFile<Trove[]>(options.downloadFolder, "troves.json");
  const hasCached = Array.isArray(cachedTroves) && cachedTroves.length > 0;
  if (!options.update && !options.forceUpdate) {
    const cmd = options.command?.toLowerCase() ?? COMMANDS.trove;
    if (
      hasCached && (!options.authToken || OFFLINE_CACHEABLE_COMMANDS.has(cmd))
    ) {
      return cachedTroves;
    }
  }

  try {
    const libProps = await fetchUserLibraryProps(options);
    return convertVaultItemsToTroves(libProps.vaultItems ?? []);
  } catch (err) {
    if (err instanceof AuthError) throw err;
    if (hasCached && !options.update && !options.forceUpdate) {
      return cachedTroves;
    }
    throw err;
  }
}

const pendingVaultBatches: PendingSignedBatch[] = [];

function fetchVaultSignedMapBatched(
  subProductId: string,
  options: Options,
  forceRefresh = false,
  signal?: AbortSignal,
): Promise<CachedSignedMap> {
  return getOrRefreshCachedSignedMap(
    vaultSignedUrlsCache,
    subProductId,
    forceRefresh,
    () =>
      new Promise<CachedSignedMap>((resolvePromise, rejectPromise) => {
        const flush = (b: PendingSignedBatch) => {
          const idx = pendingVaultBatches.indexOf(b);
          if (idx !== -1) pendingVaultBatches.splice(idx, 1);
          flushSignedBatch(
            b,
            "getVaultSignedUrls",
            LIBRARY_PATH,
            (res) =>
              res?.code === "denied"
                ? `Humble Vault access denied (${res.code})`
                : `Failed to sign Vault URL (${res?.code ?? "unknown error"})`,
          );
        };

        let batch = pendingVaultBatches.find((b) => b.items.size < 25);
        if (!batch) {
          const newBatch: PendingSignedBatch = {
            options,
            items: new Map(),
            timer: createBatchTimer(() => flush(newBatch)),
          };
          pendingVaultBatches.push(newBatch);
          batch = newBatch;
        }

        enqueueSignedBatchItem(
          batch,
          subProductId,
          resolvePromise,
          rejectPromise,
          () => flush(batch!),
        );
      }),
    signal,
  );
}

export async function getTroveURL(
  machine_name: string,
  web: string,
  options: Options,
  subProductId?: string,
  forceRefresh = false,
  signal?: AbortSignal,
): Promise<URL> {
  const resolvedSubProductId = subProductId ||
    machine_name.replace(
      /_(windows|win|linux|mac|osx|trove)(_[A-Za-z0-9]+)?$/i,
      "",
    );

  const cachedMap = await fetchVaultSignedMapBatched(
    resolvedSubProductId,
    options,
    forceRefresh,
    signal,
  );
  const signed = lookupSignedUrlInMap(
    cachedMap.signedUrls,
    resolvedSubProductId,
    machine_name,
    web,
  );
  if (signed) return new URL(signed);

  // Single-item retry if a multi-item Vault batch returned keys under a different subProductId alias
  if (Object.keys(cachedMap.signedUrls).length > 1) {
    try {
      const singleRes = await invokeNextServerAction<SignedUrlActionResult>(
        "getVaultSignedUrls",
        LIBRARY_PATH,
        [[resolvedSubProductId]],
        options,
        signal,
      );
      const singleMap = parseSignedBatchResult(
        singleRes,
        (res) => `Failed to sign Vault URL (${res?.code ?? "unknown error"})`,
      );
      const singleSigned = lookupSignedUrlInMap(
        singleMap.signedUrls,
        resolvedSubProductId,
        machine_name,
        web,
      );
      if (singleSigned) return new URL(singleSigned);
    } catch (err) {
      if (err instanceof AuthError) throw err;
    }
  }

  throw new Error(
    `Could not find signed Vault URL for ${web} (${machine_name})`,
  );
}

/**
 * Fetches the Humble Choice lineup for `"home"` (current month) or a specific
 * month slug (e.g. `"november-2026"`) from `/membership/<period>` by parsing
 * `subscriptionProducts` from the Next.js Flight payload.
 */
export async function fetchHumbleChoices(
  options: Options,
  period = "home",
  baseUrl = BASE_URL,
  signal?: AbortSignal,
): Promise<HumbleChoiceMonth> {
  const cleanPeriod = period.trim().replace(/^\/+|\/+$/g, "") || "home";
  const pagePath = `/membership/${encodeURIComponent(cleanPeriod)}`;
  const targetUrl = `${baseUrl}${pagePath}`;
  const baseHeaders = getRequestHeaders(options);

  for (let attempt = 0; attempt < 2; attempt++) {
    const headers = attempt === 0
      ? getRscHeaders(baseHeaders)
      : getHtmlHeaders(baseHeaders);
    const response = await fetchWithRetry(targetUrl, { headers, signal });
    await assertAuthenticatedResponse(
      response,
      `Humble Choice (${cleanPeriod})`,
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(
        `Failed to fetch Humble Choice (${cleanPeriod}): HTTP ${response.status} ${response.statusText}`,
      );
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const json = await response.json();
      const rawProducts = Array.isArray(json?.subscriptionProducts)
        ? json.subscriptionProducts
        : [];
      return {
        period: cleanPeriod,
        url: targetUrl,
        products: mapSubscriptionProducts(rawProducts),
      };
    }

    const flightBytes = await decodeRscOrHtmlResponse(response, pagePath);
    const rows = parseRscStream(flightBytes);
    for (const [, rowVal] of rows) {
      const found = findObjectWithKeys(rowVal, ["subscriptionProducts"]);
      if (found?.subscriptionProducts) {
        const resolved = resolveFlightRefs(found.subscriptionProducts, rows);
        if (Array.isArray(resolved)) {
          return {
            period: cleanPeriod,
            url: targetUrl,
            products: mapSubscriptionProducts(resolved),
          };
        }
      }
    }
  }

  throw new Error(
    `Could not locate Humble Choice products for "${cleanPeriod}" on ${pagePath}`,
  );
}
