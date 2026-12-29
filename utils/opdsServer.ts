import { isAbsolute, relative, resolve } from "@std/path";
import { readCbzArchiveSummary } from "./embeddedMetadata.ts";
import {
  discoverLocalCovers,
  escapeCsvCell,
  exportCatalog,
  exportHtmlCatalog,
} from "./catalogExport.ts";
import { SyncEvent } from "./events.ts";
import { writeFileAtomic } from "./fsStore.ts";
import { statFilesBatched } from "./fsWalk.ts";
import { parseCookieExpiry, parseCookieInput } from "./generic.ts";
import {
  handleCoverRequest,
  handlePsePageRequest,
  handleStaticFileRequest,
} from "./httpFiles.ts";
import {
  buildOpdsFeedXml,
  buildOpdsNavigationXml,
  buildOpdsV2CatalogJson,
  computeStableItemId,
  getMimeTypeForFile,
} from "./opdsFeed.ts";
import type { RunHistoryRecord } from "./sqliteCatalog.ts";
import { renderLibraryHtmlPage } from "./webUi.ts";
import { DownloadInfo, Options } from "../types/general.ts";

export {
  buildOpdsFeedXml,
  buildOpdsV2CatalogJson,
  computeStableItemId,
  discoverLocalCovers,
  escapeCsvCell,
  exportCatalog,
  exportHtmlCatalog,
  getMimeTypeForFile,
};

const MAX_API_BODY_BYTES = 1024 * 1024; // 1 MiB
const utf8Encoder = new TextEncoder();

function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = utf8Encoder.encode(a);
  const bb = utf8Encoder.encode(b);
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

function checkServeAuth(
  req: Request,
  url: URL,
  serveAuth?: string,
): boolean {
  if (!serveAuth) return true;
  const auth = req.headers.get("authorization") ?? "";
  if (serveAuth.includes(":")) {
    if (auth.startsWith("Basic ")) {
      try {
        const decoded = atob(auth.slice(6).trim());
        return timingSafeEqualStr(decoded, serveAuth);
      } catch {
        return false;
      }
    }
    return false;
  }
  if (auth.startsWith("Bearer ")) {
    return timingSafeEqualStr(auth.slice(7).trim(), serveAuth);
  }
  // Browser EventSource cannot send Authorization headers, so accept `?token=` on `/api/events`
  if (url.pathname === "/api/events") {
    const queryToken = url.searchParams.get("token")?.trim();
    if (queryToken) {
      return timingSafeEqualStr(queryToken, serveAuth);
    }
  }
  return false;
}

/**
 * Reads a request body up to `MAX_API_BODY_BYTES`, returning `undefined` when exceeded.
 */
async function readBoundedBodyText(req: Request): Promise<string | undefined> {
  const cl = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(cl) && cl > MAX_API_BODY_BYTES) return undefined;
  const reader = req.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_API_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * Validates same-origin browser requests for state-mutating `--ui` endpoints
 * (`/api/jobs`, `/api/jobs/cancel`, `/api/cookies`) to block cross-site CSRF attacks
 * from arbitrary web pages while allowing same-origin UI fetch calls and direct CLI/curl calls.
 */
function checkCsrfOrigin(
  req: Request,
  requestUrl: URL,
  requireJsonContentType = false,
): string | undefined {
  const secFetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (
    secFetchSite &&
    secFetchSite !== "same-origin" &&
    secFetchSite !== "none"
  ) {
    return `Cross-site request blocked (Sec-Fetch-Site: ${secFetchSite})`;
  }
  const origin = req.headers.get("origin")?.trim();
  if (origin) {
    try {
      const originUrl = new URL(origin);
      if (originUrl.host.toLowerCase() !== requestUrl.host.toLowerCase()) {
        return `Cross-origin request blocked (Origin: ${origin})`;
      }
    } catch {
      return "Invalid Origin header";
    }
  }
  if (requireJsonContentType) {
    const ct = (req.headers.get("content-type") ?? "").toLowerCase();
    if (!ct.includes("application/json")) {
      return "Content-Type must be application/json";
    }
  }
  return undefined;
}

export type UiJobAction = "sync" | "verify" | "repair" | "sidecars";

export interface OpdsServerControlOptions {
  serveAuth?: string;
  enableUi?: boolean;
  onSubscribeEvents?: (listener: (event: SyncEvent) => void) => () => void;
  onCookiesUpdated?: (cookiePath: string) => void;
  onStartJob?: (
    action: UiJobAction,
  ) => Promise<{ ok: boolean; message: string }>;
  onCancelJob?: () => { ok: boolean; message: string };
  getActiveJob?: () => { running: boolean; action?: UiJobAction };
  getRunHistory?: () => RunHistoryRecord[];
  onRegisterRefresh?: (
    refresh: (nextItems: DownloadInfo[]) => Promise<void>,
  ) => void;
}

/**
 * Builds the HTTP request handler for the hardened OPDS 1.2 + OPDS 2.0 + PSE 1.1 +
 * local library server (strict allowlist `/files/`, stable content-keyed `/covers/<id>`,
 * `/opds/pse/<id>/page/<n>` CBZ page streaming, constant-memory streaming Range,
 * HEAD/405/416/ETag/304, OpenSearch, optional `--serve-auth`, CSRF-guarded `--ui` control plane,
 * and live catalog refresh).
 */
export function createOpdsHttpHandler(
  items: DownloadInfo[],
  downloadFolder: string,
  localCovers: ReadonlyMap<DownloadInfo, string>,
  serverOpts?: OpdsServerControlOptions,
): (req: Request) => Promise<Response> {
  const rootDir = resolve(downloadFolder);

  let currentItems: DownloadInfo[] = [...items];
  let currentCovers: ReadonlyMap<DownloadInfo, string> = localCovers;
  const allowedFiles = new Map<string, string>();
  const itemByStableId = new Map<string, DownloadInfo>();
  const coverThumbCache = new Map<
    string,
    { bytes: Uint8Array; mime: string }
  >();
  const psePageCountCache = new Map<DownloadInfo, number>();

  const rebuildAllowlist = (
    nextItems: DownloadInfo[],
    nextCovers: ReadonlyMap<DownloadInfo, string>,
  ) => {
    currentItems = [...nextItems];
    currentCovers = nextCovers;
    allowedFiles.clear();
    itemByStableId.clear();
    psePageCountCache.clear();
    const registerAllowed = (absPath: string) => {
      const resolved = resolve(absPath);
      const rel = relative(rootDir, resolved);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) return;
      allowedFiles.set(rel.replaceAll("\\", "/"), resolved);
    };
    for (const d of currentItems) {
      registerAllowed(d.filePath);
      itemByStableId.set(computeStableItemId(d), d);
      const cover = currentCovers.get(d);
      if (cover) registerAllowed(cover);
    }
  };
  rebuildAllowlist(items, localCovers);

  serverOpts?.onRegisterRefresh?.(async (nextItems: DownloadInfo[]) => {
    const statMap = await statFilesBatched(
      nextItems.map((d) => resolve(d.filePath)),
    );
    const localOnly = nextItems.filter((d) => {
      const st = statMap.get(resolve(d.filePath));
      return Boolean(st?.isFile && st.size > 0);
    });
    const nextCovers = await discoverLocalCovers(localOnly);
    coverThumbCache.clear();
    rebuildAllowlist(localOnly, nextCovers);
  });

  const populatePsePageCounts = async (
    slice: DownloadInfo[],
  ): Promise<Map<DownloadInfo, number>> => {
    const cbzToProbe = slice.filter(
      (d) =>
        d.filePath.toLowerCase().endsWith(".cbz") &&
        !psePageCountCache.has(d),
    );
    const BATCH = 12;
    for (let i = 0; i < cbzToProbe.length; i += BATCH) {
      await Promise.all(
        cbzToProbe.slice(i, i + BATCH).map(async (d) => {
          const summary = await readCbzArchiveSummary(d.filePath);
          psePageCountCache.set(d, summary?.pageCount ?? 0);
        }),
      );
    }
    return psePageCountCache;
  };

  const resolveItemByIdOrIndex = (idStr: string): DownloadInfo | undefined => {
    const byStable = itemByStableId.get(idStr);
    if (byStable) return byStable;
    if (/^\d+$/.test(idStr)) {
      return currentItems[Number(idStr)];
    }
    return undefined;
  };

  const filterItemsFromUrl = (url: URL): DownloadInfo[] => {
    const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
    const bundle = (url.searchParams.get("bundle") ?? "").trim().toLowerCase();
    const publisher = (url.searchParams.get("publisher") ?? "").trim()
      .toLowerCase();
    const format = (url.searchParams.get("format") ?? "").trim().toLowerCase();
    const sort = (url.searchParams.get("sort") ?? "").trim().toLowerCase();

    let matched = currentItems.filter((d) => {
      if (
        q &&
        !`${d.name} ${d.bundle} ${d.publisher ?? ""} ${d.fileName}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      if (
        bundle &&
        (d.bundle || "Humble Bundle").toLowerCase() !== bundle
      ) {
        return false;
      }
      if (
        publisher &&
        (d.publisher || "Unknown Publisher").toLowerCase() !== publisher
      ) {
        return false;
      }
      if (
        format &&
        (d.structName || "Other").toLowerCase() !== format
      ) {
        return false;
      }
      return true;
    });

    if (sort === "recent") {
      matched = [...matched].sort(
        (a, b) => (b.date?.getTime() || 0) - (a.date?.getTime() || 0),
      );
    }
    return matched;
  };

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (!checkServeAuth(req, url, serverOpts?.serveAuth)) {
      const challenge = serverOpts?.serveAuth?.includes(":")
        ? 'Basic realm="Humble Bundle Library"'
        : 'Bearer realm="Humble Bundle Library"';
      return new Response("Unauthorized", {
        status: 401,
        headers: {
          "www-authenticate": challenge,
        },
      });
    }

    const pathname = url.pathname;
    const method = req.method.toUpperCase();
    const isHead = method === "HEAD";

    // Optional `--ui` control plane API endpoints
    if (serverOpts?.enableUi && pathname.startsWith("/api/")) {
      if (pathname === "/api/status" && (method === "GET" || isHead)) {
        const payload = JSON.stringify({
          items: currentItems.length,
          covers: currentCovers.size,
          bundles: new Set(currentItems.map((i) => i.bundle)).size,
          publishers: new Set(
            currentItems.map((i) => i.publisher).filter(Boolean),
          )
            .size,
          activeJob: serverOpts.getActiveJob?.() ?? { running: false },
          ui: true,
        });
        return new Response(isHead ? null : payload, {
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }

      if (pathname === "/api/history" && (method === "GET" || isHead)) {
        const history = serverOpts.getRunHistory?.() ?? [];
        return new Response(isHead ? null : JSON.stringify(history), {
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }

      if (pathname === "/api/jobs" && method === "POST") {
        const csrfErr = checkCsrfOrigin(req, url, true);
        if (csrfErr) {
          return new Response(
            JSON.stringify({ ok: false, message: csrfErr }),
            {
              status: 403,
              headers: { "content-type": "application/json; charset=utf-8" },
            },
          );
        }
        if (!serverOpts.onStartJob) {
          return new Response(
            JSON.stringify({ ok: false, message: "Job runner not enabled" }),
            {
              status: 501,
              headers: { "content-type": "application/json; charset=utf-8" },
            },
          );
        }
        try {
          const rawBody = await readBoundedBodyText(req);
          if (rawBody === undefined) {
            return new Response(
              JSON.stringify({
                ok: false,
                message: "Request body exceeds 1 MiB limit",
              }),
              {
                status: 413,
                headers: { "content-type": "application/json; charset=utf-8" },
              },
            );
          }
          const parsed = JSON.parse(rawBody) as { action?: string };
          const action = parsed.action as UiJobAction;
          if (
            action !== "sync" && action !== "verify" && action !== "repair" &&
            action !== "sidecars"
          ) {
            return new Response(
              JSON.stringify({
                ok: false,
                message:
                  `Invalid job action "${parsed.action}" (expected sync, verify, repair, or sidecars)`,
              }),
              {
                status: 400,
                headers: { "content-type": "application/json; charset=utf-8" },
              },
            );
          }
          const res = await serverOpts.onStartJob(action);
          return new Response(JSON.stringify(res), {
            status: res.ok ? 202 : 409,
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        } catch (err) {
          return new Response(
            JSON.stringify({
              ok: false,
              message: err instanceof Error ? err.message : String(err),
            }),
            {
              status: 400,
              headers: { "content-type": "application/json; charset=utf-8" },
            },
          );
        }
      }

      if (pathname === "/api/jobs/cancel" && method === "POST") {
        const csrfErr = checkCsrfOrigin(req, url, false);
        if (csrfErr) {
          return new Response(
            JSON.stringify({ ok: false, message: csrfErr }),
            {
              status: 403,
              headers: { "content-type": "application/json; charset=utf-8" },
            },
          );
        }
        const res = serverOpts.onCancelJob?.() ??
          { ok: false, message: "No active job" };
        return new Response(JSON.stringify(res), {
          status: res.ok ? 200 : 404,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }

      if (pathname === "/api/cookies" && method === "POST") {
        const csrfErr = checkCsrfOrigin(req, url, false);
        if (csrfErr) {
          return new Response(
            JSON.stringify({ ok: false, error: csrfErr }),
            {
              status: 403,
              headers: { "content-type": "application/json; charset=utf-8" },
            },
          );
        }
        try {
          const rawBody = await readBoundedBodyText(req);
          if (rawBody === undefined) {
            return new Response(
              JSON.stringify({
                ok: false,
                error: "Request body exceeds 1 MiB limit",
              }),
              {
                status: 413,
                headers: { "content-type": "application/json; charset=utf-8" },
              },
            );
          }
          let cookieText = rawBody;
          if (
            (req.headers.get("content-type") ?? "").includes("application/json")
          ) {
            const parsed = JSON.parse(rawBody) as { cookies?: string };
            cookieText = parsed.cookies ?? "";
          }
          const header = parseCookieInput(cookieText);
          if (!header) {
            return new Response(
              JSON.stringify({
                ok: false,
                error: "No valid Humble Bundle cookies found in payload",
              }),
              {
                status: 400,
                headers: { "content-type": "application/json; charset=utf-8" },
              },
            );
          }
          const targetCookiePath = resolve(rootDir, "cookie.txt");
          await writeFileAtomic(targetCookiePath, `${cookieText.trim()}\n`, {
            mode: 0o600,
          });
          const expiry = parseCookieExpiry(cookieText);
          serverOpts.onCookiesUpdated?.(targetCookiePath);
          return new Response(
            JSON.stringify({
              ok: true,
              savedTo: "cookie.txt",
              expiresAt: expiry?.earliestAuthExpiresAt?.toISOString() ?? null,
            }),
            {
              headers: { "content-type": "application/json; charset=utf-8" },
            },
          );
        } catch (err) {
          return new Response(
            JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }),
            {
              status: 400,
              headers: { "content-type": "application/json; charset=utf-8" },
            },
          );
        }
      }

      if (pathname === "/api/events" && method === "GET") {
        let unsubscribe: (() => void) | undefined;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        let cleanedUp = false;
        const cleanup = () => {
          if (cleanedUp) return;
          cleanedUp = true;
          if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = undefined;
          }
          unsubscribe?.();
          unsubscribe = undefined;
          req.signal.removeEventListener("abort", cleanup);
        };
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            req.signal.addEventListener("abort", () => {
              cleanup();
              try {
                controller.close();
              } catch {
                // Already closed
              }
            }, { once: true });
            controller.enqueue(
              utf8Encoder.encode(
                `event: ready\ndata: ${
                  JSON.stringify({ items: currentItems.length })
                }\n\n`,
              ),
            );
            if (serverOpts.onSubscribeEvents) {
              unsubscribe = serverOpts.onSubscribeEvents((evt) => {
                try {
                  controller.enqueue(
                    utf8Encoder.encode(
                      `event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`,
                    ),
                  );
                } catch {
                  cleanup();
                }
              });
            }
            heartbeat = setInterval(() => {
              try {
                controller.enqueue(utf8Encoder.encode(": ping\n\n"));
              } catch {
                cleanup();
              }
            }, 25_000);
            try {
              Deno.unrefTimer(heartbeat as unknown as number);
            } catch {
              // ignore
            }
          },
          cancel() {
            cleanup();
          },
        });
        return new Response(stream, {
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
          },
        });
      }

      return new Response("Not Found", { status: 404 });
    }

    if (method !== "GET" && !isHead) {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { allow: "GET, HEAD" },
      });
    }

    if (pathname === "/opensearch.xml") {
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
  <ShortName>Humble Library</ShortName>
  <Description>Search local Humble Bundle Library</Description>
  <Url type="application/atom+xml;profile=opds-catalog;kind=acquisition" template="/opds.xml?q={searchTerms}"/>
</OpenSearchDescription>
`;
      return new Response(isHead ? null : xml, {
        headers: {
          "content-type":
            "application/opensearchdescription+xml; charset=utf-8",
          "cache-control": "public, max-age=3600",
        },
      });
    }

    if (pathname === "/opds/nav.xml") {
      const xml = buildOpdsNavigationXml(
        "Humble Bundle Library",
        "/opds/nav.xml",
        [
          {
            id: "urn:humble:nav:all",
            title: "All Items",
            href: "/opds.xml",
            summary: `${currentItems.length} local items`,
            kind: "acquisition",
          },
          {
            id: "urn:humble:nav:recent",
            title: "Recently Added",
            href: "/opds.xml?sort=recent",
            summary: "Sorted newest first",
            kind: "acquisition",
          },
          {
            id: "urn:humble:nav:bundles",
            title: "By Bundle",
            href: "/opds/bundles.xml",
            summary: "Browse grouped by Humble Bundle",
            kind: "navigation",
          },
          {
            id: "urn:humble:nav:publishers",
            title: "By Publisher",
            href: "/opds/publishers.xml",
            summary: "Browse grouped by publisher",
            kind: "navigation",
          },
          {
            id: "urn:humble:nav:formats",
            title: "By Format",
            href: "/opds/formats.xml",
            summary: "Browse grouped by file format",
            kind: "navigation",
          },
        ],
      );
      return new Response(isHead ? null : xml, {
        headers: {
          "content-type":
            "application/atom+xml; profile=opds-catalog; kind=navigation; charset=utf-8",
        },
      });
    }

    if (
      pathname === "/opds/bundles.xml" ||
      pathname === "/opds/publishers.xml" ||
      pathname === "/opds/formats.xml"
    ) {
      const facetKey = pathname === "/opds/bundles.xml"
        ? "bundle"
        : pathname === "/opds/publishers.xml"
        ? "publisher"
        : "format";
      const counts = new Map<string, number>();
      for (const d of currentItems) {
        const label = facetKey === "bundle"
          ? (d.bundle || "Humble Bundle")
          : facetKey === "publisher"
          ? (d.publisher || "Unknown Publisher")
          : (d.structName || "Other");
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
      const entries = [...counts.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([label, count]) => ({
          id: `urn:humble:facet:${facetKey}:${encodeURIComponent(label)}`,
          title: label,
          href: `/opds.xml?${facetKey}=${encodeURIComponent(label)}`,
          summary: `${count} item(s)`,
          kind: "acquisition" as const,
        }));
      const xml = buildOpdsNavigationXml(
        `Humble Bundle Library — By ${facetKey}`,
        pathname,
        entries,
      );
      return new Response(isHead ? null : xml, {
        headers: {
          "content-type":
            "application/atom+xml; profile=opds-catalog; kind=navigation; charset=utf-8",
        },
      });
    }

    // OPDS 2.0 JSON catalog (`/opds/v2/catalog.json`)
    if (pathname === "/opds/v2" || pathname === "/opds/v2/catalog.json") {
      const matched = filterItemsFromUrl(url);
      const q = (url.searchParams.get("q") ?? "").trim();
      const page = Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1);
      const limit = Math.max(
        1,
        Math.min(1000, Number(url.searchParams.get("limit") ?? 250) || 250),
      );
      const totalPages = Math.max(1, Math.ceil(matched.length / limit));
      const slice = matched.slice((page - 1) * limit, page * limit);
      const pseCounts = await populatePsePageCounts(slice);

      const buildPageHref = (p: number) => {
        const nextUrl = new URL(url.toString());
        nextUrl.searchParams.set("page", String(p));
        nextUrl.searchParams.set("limit", String(limit));
        return `/opds/v2/catalog.json${nextUrl.search}`;
      };

      const catalog = buildOpdsV2CatalogJson(slice, rootDir, {
        title: q
          ? `Humble Bundle Library — Search: ${q}`
          : "Humble Bundle Library",
        selfHref: `/opds/v2/catalog.json${url.search}`,
        totalItems: matched.length,
        page,
        itemsPerPage: limit,
        prevHref: page > 1 ? buildPageHref(page - 1) : undefined,
        nextHref: page < totalPages ? buildPageHref(page + 1) : undefined,
        localCoversByItem: currentCovers,
        psePageCountsByItem: pseCounts,
      });
      return new Response(isHead ? null : JSON.stringify(catalog, null, 2), {
        headers: {
          "content-type": "application/opds+json; charset=utf-8",
        },
      });
    }

    // OPDS Page Streaming Extension (PSE 1.1): `/opds/pse/<id>/page/<n>`
    if (pathname.startsWith("/opds/pse/")) {
      const match = /^\/opds\/pse\/([^/]+)\/page\/(\d+)$/.exec(pathname);
      if (!match) {
        return new Response("Not Found", { status: 404 });
      }
      const item = resolveItemByIdOrIndex(match[1]);
      const pageIdx = Number(match[2]);
      return await handlePsePageRequest(item, pageIdx, isHead);
    }

    if (pathname === "/opds" || pathname === "/opds.xml") {
      const matched = filterItemsFromUrl(url);
      const q = (url.searchParams.get("q") ?? "").trim();
      const page = Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1);
      const limit = Math.max(
        1,
        Math.min(1000, Number(url.searchParams.get("limit") ?? 250) || 250),
      );
      const totalPages = Math.max(1, Math.ceil(matched.length / limit));
      const slice = matched.slice((page - 1) * limit, page * limit);
      const pseCounts = await populatePsePageCounts(slice);

      const buildPageHref = (p: number) => {
        const nextUrl = new URL(url.toString());
        nextUrl.searchParams.set("page", String(p));
        nextUrl.searchParams.set("limit", String(limit));
        return `${pathname}${nextUrl.search}`;
      };

      const xml = buildOpdsFeedXml(
        slice,
        rootDir,
        q ? `Humble Bundle Library — Search: ${q}` : "Humble Bundle Library",
        {
          fileBaseHref: "/files/",
          localCoversByItem: currentCovers,
          psePageCountsByItem: pseCounts,
          enableDynamicCovers: true,
          selfHref: `${pathname}${url.search}`,
          startHref: "/opds/nav.xml",
          openSearchHref: "/opensearch.xml",
          prevHref: page > 1 ? buildPageHref(page - 1) : undefined,
          nextHref: page < totalPages ? buildPageHref(page + 1) : undefined,
        },
      );
      return new Response(isHead ? null : xml, {
        headers: {
          "content-type":
            "application/atom+xml; profile=opds-catalog; charset=utf-8",
        },
      });
    }

    // On-the-fly cover extraction endpoint for `.cbz` / `.epub` items without sidecar covers
    if (pathname.startsWith("/covers/")) {
      const idStr = pathname.slice("/covers/".length);
      const item = resolveItemByIdOrIndex(idStr);
      return await handleCoverRequest(item, coverThumbCache, isHead);
    }

    if (pathname.startsWith("/files/")) {
      const relEncoded = pathname.slice("/files/".length);
      return await handleStaticFileRequest(
        req,
        relEncoded,
        allowedFiles,
        isHead,
      );
    }

    if (pathname === "/" || pathname === "/index.html") {
      const matched = filterItemsFromUrl(url);
      // When Bearer auth is active, pass `?token=` to browser EventSource since EventSource cannot send headers
      const authHeader = req.headers.get("authorization") ?? "";
      const bearerToken = serverOpts?.serveAuth &&
          !serverOpts.serveAuth.includes(":") &&
          authHeader.startsWith("Bearer ")
        ? authHeader.slice(7).trim()
        : undefined;
      const html = renderLibraryHtmlPage({
        url,
        rootDir,
        matched,
        localCovers: currentCovers,
        enableUi: Boolean(serverOpts?.enableUi),
        sseEventsHref: bearerToken
          ? `/api/events?token=${encodeURIComponent(bearerToken)}`
          : "/api/events",
      });
      return new Response(isHead ? null : html, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    return new Response("Not Found", { status: 404 });
  };
}

/**
 * Starts the built-in HTTP OPDS 1.2 / 2.0 / PSE 1.1 & local library server (`serve` command),
 * filtering to locally present downloaded files on disk and running until `signal` aborts.
 */
export async function serveOpdsCatalog(
  filteredBundles: DownloadInfo[],
  downloadFolder: string,
  options: Options,
  signal: AbortSignal,
  serverOpts?: Omit<OpdsServerControlOptions, "serveAuth" | "enableUi">,
): Promise<void> {
  const rootDir = resolve(downloadFolder);
  const paths = filteredBundles.map((d) => resolve(d.filePath));
  const statMap = await statFilesBatched(paths);
  const localItems = filteredBundles.filter((d) => {
    const st = statMap.get(resolve(d.filePath));
    return Boolean(st?.isFile && st.size > 0);
  });
  const localCovers = await discoverLocalCovers(localItems);
  const handler = createOpdsHttpHandler(localItems, rootDir, localCovers, {
    serveAuth: options.serveAuth,
    enableUi: Boolean(options.ui),
    ...serverOpts,
  });

  const hostname = options.host || "127.0.0.1";
  const port = options.port ?? 8080;

  const server = Deno.serve(
    {
      hostname,
      port,
      signal,
      onListen({ hostname: h, port: p }) {
        console.log(
          `Serving ${localItems.length} local item(s) at http://${h}:${p}/ (OPDS 1.2: http://${h}:${p}/opds/nav.xml, OPDS 2.0: http://${h}:${p}/opds/v2/catalog.json${
            options.ui ? ", Web UI control plane enabled" : ""
          }${
            options.serveAuth ? ", auth enabled" : ""
          }) — press Ctrl+C to stop`,
        );
      },
    },
    handler,
  );
  await server.finished;
}
