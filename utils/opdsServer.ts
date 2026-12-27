import { dirname, extname, isAbsolute, relative, resolve } from "@std/path";
import { COVER_EXTENSIONS } from "./checksums.ts";
import { SyncEvent } from "./events.ts";
import { writeFileAtomic, writeJsonFile } from "./fsStore.ts";
import { statFilesBatched } from "./fsWalk.ts";
import {
  parseCookieExpiry,
  parseCookieInput,
  stripFileExtension,
} from "./generic.ts";
import { escapeXml } from "./sidecars.ts";
import { DownloadInfo, Options } from "../types/general.ts";

const OPDS_MIME_MAP: Record<string, string> = {
  ".epub": "application/epub+zip",
  ".pdf": "application/pdf",
  ".cbz": "application/vnd.comicbook+zip",
  ".cbr": "application/vnd.comicbook-rar",
  ".cb7": "application/x-cb7",
  ".cbt": "application/x-cbt",
  ".mobi": "application/x-mobipocket-ebook",
  ".azw3": "application/vnd.amazon.ebook",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".m4b": "audio/mp4",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".zip": "application/zip",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
};

const COVER_EXT_SET = new Set(COVER_EXTENSIONS);
const RANGE_STREAM_CHUNK = 64 * 1024;
const utf8Encoder = new TextEncoder();

export function getMimeTypeForFile(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return OPDS_MIME_MAP[ext] ?? "application/octet-stream";
}

function encodePosixPath(relPosix: string): string {
  return relPosix
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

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

function checkServeAuth(req: Request, serveAuth?: string): boolean {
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
  return false;
}

/**
 * Builds a static or live-served OPDS 1.2 Atom XML catalog feed (`opds.xml`).
 * Supports offline local cover sidecars (with real MIME types & `image/thumbnail` rels),
 * RFC 8141-safe URNs, OpenSearch link, and optional pagination links.
 */
export function buildOpdsFeedXml(
  items: DownloadInfo[],
  downloadFolder: string,
  title = "Humble Bundle Library",
  opts?: {
    fileBaseHref?: string;
    localCoversByItem?: ReadonlyMap<DownloadInfo, string>;
    selfHref?: string;
    startHref?: string;
    openSearchHref?: string;
    nextHref?: string;
    prevHref?: string;
  },
): string {
  const rootDir = resolve(downloadFolder);
  const nowIso = new Date().toISOString();
  const baseHref = opts?.fileBaseHref ?? "";
  const entries: string[] = [];

  for (const d of items) {
    const relPath = relative(rootDir, resolve(d.filePath)).replaceAll(
      "\\",
      "/",
    );
    const encodedHref = `${baseHref}${encodePosixPath(relPath)}`;
    const mime = getMimeTypeForFile(d.fileName);
    const updatedIso = d.date && !isNaN(d.date.getTime())
      ? d.date.toISOString()
      : nowIso;
    const rawId = `${d.gameKey || "item"}:${
      d.machineName || d.fileName
    }:${d.fileName}`;
    const safeUrn = `urn:humble:${encodeURIComponent(rawId)}`;
    const lengthAttr = d.file_size && d.file_size > 0
      ? ` length="${d.file_size}"`
      : "";

    let coverLinks = "";
    const localCoverPath = opts?.localCoversByItem?.get(d);
    if (localCoverPath) {
      const coverRel = relative(rootDir, resolve(localCoverPath)).replaceAll(
        "\\",
        "/",
      );
      const coverHref = `${baseHref}${encodePosixPath(coverRel)}`;
      const coverMime = getMimeTypeForFile(localCoverPath);
      coverLinks =
        `\n    <link rel="http://opds-spec.org/image" href="${
          escapeXml(coverHref)
        }" type="${coverMime}"/>` +
        `\n    <link rel="http://opds-spec.org/image/thumbnail" href="${
          escapeXml(coverHref)
        }" type="${coverMime}"/>`;
    } else if (d.icon) {
      const cleanIconPath = d.icon.split("#")[0].split("?")[0];
      const iconMime = getMimeTypeForFile(cleanIconPath);
      const finalIconMime = iconMime === "application/octet-stream"
        ? "image/jpeg"
        : iconMime;
      coverLinks =
        `\n    <link rel="http://opds-spec.org/image" href="${
          escapeXml(d.icon)
        }" type="${finalIconMime}"/>` +
        `\n    <link rel="http://opds-spec.org/image/thumbnail" href="${
          escapeXml(d.icon)
        }" type="${finalIconMime}"/>`;
    }

    entries.push(`  <entry>
    <title>${escapeXml(d.name || d.fileName)}</title>
    <id>${escapeXml(safeUrn)}</id>
    <updated>${escapeXml(updatedIso)}</updated>
    <author><name>${escapeXml(d.publisher || "Humble Bundle")}</name></author>
    <category term="${escapeXml(d.bundle || "Humble Bundle")}" label="${
      escapeXml(d.bundle || "Humble Bundle")
    }"/>
    <summary type="text">${
      escapeXml(`${d.bundle} (${d.structName})`)
    }</summary>${coverLinks}
    <link rel="http://opds-spec.org/acquisition" href="${
      escapeXml(encodedHref)
    }" type="${mime}"${lengthAttr}/>
  </entry>`);
  }

  const navLinks: string[] = [];
  if (opts?.selfHref) {
    navLinks.push(
      `  <link rel="self" href="${
        escapeXml(opts.selfHref)
      }" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>`,
    );
  }
  if (opts?.startHref) {
    navLinks.push(
      `  <link rel="start" href="${
        escapeXml(opts.startHref)
      }" type="application/atom+xml;profile=opds-catalog;kind=navigation"/>`,
    );
  }
  if (opts?.openSearchHref) {
    navLinks.push(
      `  <link rel="search" href="${
        escapeXml(opts.openSearchHref)
      }" type="application/opensearchdescription+xml" title="Search Humble Bundle Library"/>`,
    );
  }
  if (opts?.prevHref) {
    navLinks.push(
      `  <link rel="previous" href="${
        escapeXml(opts.prevHref)
      }" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>`,
    );
  }
  if (opts?.nextHref) {
    navLinks.push(
      `  <link rel="next" href="${
        escapeXml(opts.nextHref)
      }" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>`,
    );
  }
  const navBlock = navLinks.length > 0 ? `\n${navLinks.join("\n")}` : "";

  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">
  <id>urn:humble:library:root</id>
  <title>${escapeXml(title)}</title>
  <updated>${escapeXml(nowIso)}</updated>
  <author><name>Humble Bundle Ebook Downloader</name></author>${navBlock}
${entries.join("\n")}
</feed>
`;
}

function buildOpdsNavigationXml(
  title: string,
  selfHref: string,
  entries: Array<
    {
      id: string;
      title: string;
      href: string;
      summary: string;
      kind: "navigation" | "acquisition";
    }
  >,
): string {
  const nowIso = new Date().toISOString();
  const body = entries.map((e) =>
    `  <entry>
    <title>${escapeXml(e.title)}</title>
    <id>${escapeXml(e.id)}</id>
    <updated>${escapeXml(nowIso)}</updated>
    <content type="text">${escapeXml(e.summary)}</content>
    <link rel="subsection" href="${
      escapeXml(e.href)
    }" type="application/atom+xml;profile=opds-catalog;kind=${e.kind}"/>
  </entry>`
  ).join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">
  <id>urn:humble:nav:${encodeURIComponent(selfHref)}</id>
  <title>${escapeXml(title)}</title>
  <updated>${escapeXml(nowIso)}</updated>
  <author><name>Humble Bundle Ebook Downloader</name></author>
  <link rel="self" href="${
    escapeXml(selfHref)
  }" type="application/atom+xml;profile=opds-catalog;kind=navigation"/>
  <link rel="start" href="/opds/nav.xml" type="application/atom+xml;profile=opds-catalog;kind=navigation"/>
  <link rel="search" href="/opensearch.xml" type="application/opensearchdescription+xml" title="Search Library"/>
${body}
</feed>
`;
}

export function escapeCsvCell(val: unknown): string {
  const s = String(val ?? "");
  return `"${s.replaceAll('"', '""')}"`;
}

/**
 * Discovers local cover art sidecars using one `Deno.readDir` per unique parent folder
 * (50-100x fewer syscalls on USB/NAS mounts than probing 6 extensions x N items).
 */
async function discoverLocalCovers(
  items: DownloadInfo[],
): Promise<Map<DownloadInfo, string>> {
  const itemsByDir = new Map<string, DownloadInfo[]>();
  for (const d of items) {
    const dir = dirname(resolve(d.filePath));
    let list = itemsByDir.get(dir);
    if (!list) {
      list = [];
      itemsByDir.set(dir, list);
    }
    list.push(d);
  }

  const found = new Map<DownloadInfo, string>();
  const dirs = [...itemsByDir.keys()];
  const BATCH = 16;
  for (let i = 0; i < dirs.length; i += BATCH) {
    const batch = dirs.slice(i, i + BATCH);
    await Promise.all(
      batch.map(async (dir) => {
        const coversByStem = new Map<string, string>();
        try {
          for await (const entry of Deno.readDir(dir)) {
            if (!entry.isFile) continue;
            const ext = extname(entry.name).toLowerCase();
            if (!COVER_EXT_SET.has(ext)) continue;
            const stemLower = stripFileExtension(entry.name).toLowerCase();
            if (!coversByStem.has(stemLower)) {
              coversByStem.set(stemLower, resolve(dir, entry.name));
            }
          }
        } catch {
          return;
        }
        if (coversByStem.size === 0) return;
        for (const d of itemsByDir.get(dir) ?? []) {
          const itemStemLower = stripFileExtension(d.fileName).toLowerCase();
          const cover = coversByStem.get(itemStemLower);
          if (cover) found.set(d, cover);
        }
      }),
    );
  }
  return found;
}

/**
 * Exports the resolved library catalog as `catalog.json`, `catalog.csv`, and optionally `opds.xml`.
 */
export async function exportCatalog(
  filteredBundles: DownloadInfo[],
  downloadFolder: string,
  opts: { opds?: boolean; title?: string } = {},
): Promise<void> {
  const catalogEntries = filteredBundles.map((d) => ({
    name: d.name,
    bundle: d.bundle,
    publisher: d.publisher ?? "",
    gameKey: d.gameKey,
    machineName: d.machineName,
    format: d.structName,
    fileName: d.fileName,
    filePath: d.filePath,
    fileSize: d.file_size ?? 0,
    date: isNaN(d.date.getTime()) ? "" : d.date.toISOString(),
    sha1: d.sha1 ?? "",
    md5: d.md5 ?? "",
  }));

  await writeJsonFile(downloadFolder, "catalog.json", catalogEntries);

  const header = [
    "name",
    "bundle",
    "publisher",
    "gameKey",
    "machineName",
    "format",
    "fileName",
    "filePath",
    "fileSize",
    "date",
    "sha1",
    "md5",
  ].join(",");
  const rows = catalogEntries.map((e) =>
    [
      e.name,
      e.bundle,
      e.publisher,
      e.gameKey,
      e.machineName,
      e.format,
      e.fileName,
      e.filePath,
      e.fileSize,
      e.date,
      e.sha1,
      e.md5,
    ]
      .map(escapeCsvCell)
      .join(",")
  );
  await writeFileAtomic(
    resolve(downloadFolder, "catalog.csv"),
    `${[header, ...rows].join("\n")}\n`,
  );

  if (opts.opds) {
    const localCovers = await discoverLocalCovers(filteredBundles);
    const opdsXml = buildOpdsFeedXml(
      filteredBundles,
      downloadFolder,
      opts.title ?? "Humble Bundle Library",
      { localCoversByItem: localCovers },
    );
    await writeFileAtomic(resolve(downloadFolder, "opds.xml"), opdsXml);
  }
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function parseHttpByteRange(
  rangeHeader: string,
  fileSize: number,
): { start: number; end: number } | "unsatisfiable" | "invalid" {
  const trimmed = rangeHeader.trim();
  if (!/^bytes=/i.test(trimmed)) return "invalid";
  const spec = trimmed.slice(6).trim();
  // Multi-range requests aren't needed; reject cleanly if comma present
  if (spec.includes(",")) return "invalid";

  // Suffix range: bytes=-500
  const suffixMatch = /^-(\d+)$/.exec(spec);
  if (suffixMatch) {
    const suffixLen = Number(suffixMatch[1]);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0 || fileSize <= 0) {
      return "unsatisfiable";
    }
    const start = Math.max(0, fileSize - suffixLen);
    return { start, end: fileSize - 1 };
  }

  // Standard range: bytes=start-end or bytes=start-
  const stdMatch = /^(\d+)-(\d*)$/.exec(spec);
  if (!stdMatch) return "invalid";
  const start = Number(stdMatch[1]);
  const end = stdMatch[2]
    ? Math.min(Number(stdMatch[2]), fileSize - 1)
    : fileSize - 1;
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= fileSize ||
    start > end
  ) {
    return "unsatisfiable";
  }
  return { start, end };
}

/**
 * Streams a `[start, end]` byte slice from an open file in constant 64 KiB memory
 * (prevents OOM on multi-GB video/comic Range requests on memory-constrained ARM servers).
 */
function createBoundedFileRangeStream(
  file: Deno.FsFile,
  start: number,
  length: number,
): ReadableStream<Uint8Array> {
  let remaining = length;
  let initialized = false;
  let closed = false;

  const closeFile = () => {
    if (!closed) {
      closed = true;
      try {
        file.close();
      } catch {
        // ignore
      }
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!initialized) {
          await file.seek(start, Deno.SeekMode.Start);
          initialized = true;
        }
        if (remaining <= 0) {
          closeFile();
          controller.close();
          return;
        }
        const toRead = Math.min(remaining, RANGE_STREAM_CHUNK);
        const buf = new Uint8Array(toRead);
        const n = await file.read(buf);
        if (n === null || n === 0) {
          closeFile();
          controller.close();
          return;
        }
        remaining -= n;
        controller.enqueue(n === toRead ? buf : buf.subarray(0, n));
        if (remaining <= 0) {
          closeFile();
          controller.close();
        }
      } catch (err) {
        closeFile();
        controller.error(err);
      }
    },
    cancel() {
      closeFile();
    },
  });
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
}

/**
 * Builds the HTTP request handler for the hardened OPDS 1.2 + local library server
 * (strict allowlist `/files/`, constant-memory streaming Range, HEAD/405/416/ETag/304,
 * OPDS 1.2 navigation feeds, OpenSearch, optional `--serve-auth`, and optional `--ui` control plane).
 */
export function createOpdsHttpHandler(
  items: DownloadInfo[],
  downloadFolder: string,
  localCovers: ReadonlyMap<DownloadInfo, string>,
  serverOpts?: OpdsServerControlOptions,
): (req: Request) => Promise<Response> {
  const rootDir = resolve(downloadFolder);

  // Strict allowlist of served files: ONLY known catalog items and their local cover sidecars
  // (prevents exposing `bundles.json`, `options.json`, `checksums.json`, `library.db`, `.trash/`, or symlinks)
  const allowedFiles = new Map<string, string>();
  const registerAllowed = (absPath: string) => {
    const resolved = resolve(absPath);
    const rel = relative(rootDir, resolved);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return;
    allowedFiles.set(rel.replaceAll("\\", "/"), resolved);
  };
  for (const d of items) {
    registerAllowed(d.filePath);
    const cover = localCovers.get(d);
    if (cover) registerAllowed(cover);
  }

  const filterItemsFromUrl = (url: URL): DownloadInfo[] => {
    const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
    const bundle = (url.searchParams.get("bundle") ?? "").trim().toLowerCase();
    const publisher = (url.searchParams.get("publisher") ?? "").trim()
      .toLowerCase();
    const format = (url.searchParams.get("format") ?? "").trim().toLowerCase();
    const sort = (url.searchParams.get("sort") ?? "").trim().toLowerCase();

    let matched = items.filter((d) => {
      if (
        q &&
        !`${d.name} ${d.bundle} ${d.publisher ?? ""} ${d.fileName}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      if (bundle && (d.bundle || "").toLowerCase() !== bundle) return false;
      if (publisher && (d.publisher || "").toLowerCase() !== publisher) {
        return false;
      }
      if (format && (d.structName || "").toLowerCase() !== format) return false;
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
    if (!checkServeAuth(req, serverOpts?.serveAuth)) {
      return new Response("Unauthorized", {
        status: 401,
        headers: {
          "www-authenticate": 'Basic realm="Humble Bundle Library"',
        },
      });
    }

    const url = new URL(req.url);
    const pathname = url.pathname;
    const method = req.method.toUpperCase();
    const isHead = method === "HEAD";

    // Optional `--ui` control plane API endpoints
    if (serverOpts?.enableUi && pathname.startsWith("/api/")) {
      if (pathname === "/api/status" && (method === "GET" || isHead)) {
        const payload = JSON.stringify({
          items: items.length,
          covers: localCovers.size,
          bundles: new Set(items.map((i) => i.bundle)).size,
          publishers: new Set(items.map((i) => i.publisher).filter(Boolean))
            .size,
          activeJob: serverOpts.getActiveJob?.() ?? { running: false },
          ui: true,
        });
        return new Response(isHead ? null : payload, {
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }

      if (pathname === "/api/jobs" && method === "POST") {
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
          const parsed = JSON.parse(await req.text()) as { action?: string };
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
        const res = serverOpts.onCancelJob?.() ??
          { ok: false, message: "No active job" };
        return new Response(JSON.stringify(res), {
          status: res.ok ? 200 : 404,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }

      if (pathname === "/api/cookies" && method === "POST") {
        try {
          const rawBody = await req.text();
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
          await writeFileAtomic(targetCookiePath, `${cookieText.trim()}\n`);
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
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              utf8Encoder.encode(
                `event: ready\ndata: ${
                  JSON.stringify({ items: items.length })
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
                  // Stream closed
                }
              });
            }
            heartbeat = setInterval(() => {
              try {
                controller.enqueue(utf8Encoder.encode(": ping\n\n"));
              } catch {
                // Stream closed
              }
            }, 25_000);
            try {
              Deno.unrefTimer(heartbeat as unknown as number);
            } catch {
              // ignore
            }
          },
          cancel() {
            if (heartbeat) clearInterval(heartbeat);
            unsubscribe?.();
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
            summary: `${items.length} local items`,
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
      for (const d of items) {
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
          localCoversByItem: localCovers,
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

    if (pathname.startsWith("/files/")) {
      const relEncoded = pathname.slice("/files/".length);
      let relDecoded: string;
      try {
        relDecoded = relEncoded
          .split("/")
          .map((seg) => decodeURIComponent(seg))
          .join("/");
      } catch {
        return new Response("Bad Request", { status: 400 });
      }
      const normalizedRel = relDecoded.replaceAll("\\", "/");
      if (
        !normalizedRel ||
        normalizedRel.includes("..") ||
        isAbsolute(normalizedRel)
      ) {
        return new Response("Forbidden", { status: 403 });
      }
      // Strict allowlist check: blocks internal JSON/SQLite/log files and symlinks
      const targetPath = allowedFiles.get(normalizedRel);
      if (!targetPath) {
        return new Response("Forbidden", { status: 403 });
      }

      let st: Deno.FileInfo;
      try {
        st = await Deno.lstat(targetPath);
        if (!st.isFile) return new Response("Not Found", { status: 404 });
      } catch {
        return new Response("Not Found", { status: 404 });
      }

      const mime = getMimeTypeForFile(targetPath);
      const mtimeMs = st.mtime?.getTime() ?? 0;
      const etag = `W/"${st.size}-${mtimeMs}"`;
      const lastModified = st.mtime ? st.mtime.toUTCString() : undefined;
      const baseHeaders: Record<string, string> = {
        "content-type": mime,
        "accept-ranges": "bytes",
        etag,
        ...(lastModified ? { "last-modified": lastModified } : {}),
        "cache-control": mime.startsWith("image/")
          ? "public, max-age=86400"
          : "private, max-age=60",
      };

      const ifNoneMatch = req.headers.get("if-none-match");
      if (ifNoneMatch && ifNoneMatch.trim() === etag) {
        return new Response(null, { status: 304, headers: baseHeaders });
      }

      const rangeHeader = req.headers.get("range");
      if (rangeHeader) {
        const parsedRange = parseHttpByteRange(rangeHeader, st.size);
        if (parsedRange === "unsatisfiable") {
          return new Response("Range Not Satisfiable", {
            status: 416,
            headers: {
              ...baseHeaders,
              "content-range": `bytes */${st.size}`,
            },
          });
        }
        if (parsedRange !== "invalid") {
          const { start, end } = parsedRange;
          const len = end - start + 1;
          const headers = {
            ...baseHeaders,
            "content-length": String(len),
            "content-range": `bytes ${start}-${end}/${st.size}`,
          };
          if (isHead) {
            return new Response(null, { status: 206, headers });
          }
          const f = await Deno.open(targetPath, { read: true });
          const stream = createBoundedFileRangeStream(f, start, len);
          return new Response(stream, { status: 206, headers });
        }
      }

      const headers = {
        ...baseHeaders,
        "content-length": String(st.size),
      };
      if (isHead) {
        return new Response(null, { status: 200, headers });
      }
      const file = await Deno.open(targetPath, { read: true });
      return new Response(file.readable, { headers });
    }

    if (pathname === "/" || pathname === "/index.html") {
      const matched = filterItemsFromUrl(url);
      const page = Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1);
      const pageSize = 100;
      const totalPages = Math.max(1, Math.ceil(matched.length / pageSize));
      const slice = matched.slice((page - 1) * pageSize, page * pageSize);

      const rowsHtml = slice
        .map((d) => {
          const relPath = relative(rootDir, resolve(d.filePath)).replaceAll(
            "\\",
            "/",
          );
          const href = `/files/${encodePosixPath(relPath)}`;
          const cover = localCovers.get(d);
          const thumbHtml = cover
            ? `<img src="${
              escapeHtml(
                `/files/${
                  encodePosixPath(
                    relative(rootDir, resolve(cover)).replaceAll("\\", "/"),
                  )
                }`,
              )
            }" alt="" loading="lazy" style="width:32px;height:44px;object-fit:cover;border-radius:3px;vertical-align:middle;margin-right:8px;" />`
            : "";
          return `<tr><td>${thumbHtml}<a href="${escapeHtml(href)}">${
            escapeHtml(d.name || d.fileName)
          }</a></td><td>${escapeHtml(d.bundle)}</td><td>${
            escapeHtml(d.publisher ?? "")
          }</td><td>${escapeHtml(d.structName)}</td></tr>`;
        })
        .join("\n");

      const pageHref = (p: number) => {
        const u = new URL(url.toString());
        u.searchParams.set("page", String(p));
        return `/${u.search}`;
      };
      const pagerHtml = totalPages > 1
        ? `<div class="pager">${
          page > 1
            ? `<a href="${escapeHtml(pageHref(page - 1))}">&laquo; Prev</a>`
            : ""
        } <span>Page ${page} of ${totalPages} (${matched.length} items)</span> ${
          page < totalPages
            ? `<a href="${escapeHtml(pageHref(page + 1))}">Next &raquo;</a>`
            : ""
        }</div>`
        : "";

      const uiPanelHtml = serverOpts?.enableUi
        ? `<section class="ui-panel">
  <div style="display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;justify-content:space-between">
    <div><strong>Control Plane</strong> &middot; <span id="sse-status">Connecting live events...</span></div>
    <div style="display:flex;gap:.4rem;flex-wrap:wrap">
      <button type="button" data-job="verify">Verify</button>
      <button type="button" data-job="repair">Repair</button>
      <button type="button" data-job="sync">Sync</button>
      <button type="button" data-job="sidecars">Sidecars</button>
      <button type="button" id="cancel-job">Cancel</button>
    </div>
  </div>
  <details style="margin-top:.5rem">
    <summary>Refresh Humble Bundle Cookies (cookie.txt)</summary>
    <textarea id="cookie-box" rows="4" style="width:100%;margin:.4rem 0" placeholder="Paste Netscape cookies.txt or Cookie: header here..."></textarea>
    <button type="button" id="save-cookies">Save cookie.txt</button>
    <span id="cookie-msg" style="margin-left:.6rem"></span>
  </details>
</section>
<script>
(() => {
  const es = new EventSource('/api/events');
  const st = document.getElementById('sse-status');
  es.addEventListener('ready', () => { st.textContent = 'Live event stream connected'; });
  es.addEventListener('log', (e) => { try { st.textContent = JSON.parse(e.data).message; } catch {} });
  es.addEventListener('cycle:start', (e) => { try { const d = JSON.parse(e.data); st.textContent = 'Running ' + d.command + '...'; } catch {} });
  es.addEventListener('transfer:complete', (e) => { try { const d = JSON.parse(e.data); st.textContent = 'Completed ' + d.fileName; } catch {} });
  es.addEventListener('transfer:error', (e) => { try { const d = JSON.parse(e.data); st.textContent = 'Error ' + d.fileName + ': ' + d.error; } catch {} });
  es.addEventListener('cycle:complete', (e) => { try { const d = JSON.parse(e.data); st.textContent = 'Finished ' + d.command + ' (exit ' + d.exitCode + ')'; } catch {} });
  for (const btn of document.querySelectorAll('button[data-job]')) {
    btn.addEventListener('click', async () => {
      const action = btn.getAttribute('data-job');
      const r = await fetch('/api/jobs', { method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({ action }) });
      const j = await r.json();
      st.textContent = j.message || (j.ok ? 'Started ' + action : 'Failed');
    });
  }
  document.getElementById('cancel-job')?.addEventListener('click', async () => {
    const r = await fetch('/api/jobs/cancel', { method: 'POST' });
    const j = await r.json();
    st.textContent = j.message || 'Cancelled';
  });
  document.getElementById('save-cookies')?.addEventListener('click', async () => {
    const val = document.getElementById('cookie-box').value;
    const msg = document.getElementById('cookie-msg');
    const r = await fetch('/api/cookies', { method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({ cookies: val }) });
    const j = await r.json();
    msg.textContent = j.ok ? 'Saved cookie.txt' + (j.expiresAt ? ' (expires ' + j.expiresAt + ')' : '') : ('Error: ' + j.error);
  });
})();
</script>`
        : "";

      const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Humble Bundle Library (${matched.length} items)</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 1120px; margin: 2rem auto; padding: 0 1rem; color: #222; }
  header { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; justify-content: space-between; margin-bottom: 1rem; }
  input[type=search] { padding: .45rem .7rem; min-width: 260px; border: 1px solid #ccc; border-radius: 6px; }
  .ui-panel { background: #f8f9fb; border: 1px solid #e1e5eb; border-radius: 8px; padding: .8rem 1rem; margin-bottom: 1rem; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: .5rem .6rem; border-bottom: 1px solid #eee; }
  th { background: #f6f6f6; }
  a { color: #0b57d0; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .pager { display: flex; gap: 1rem; align-items: center; justify-content: center; margin: 1.2rem 0; }
</style>
</head>
<body>
<header>
  <div><strong>Humble Bundle Library</strong> (${matched.length} local items) &middot; <a href="/opds/nav.xml">OPDS Navigation</a> &middot; <a href="/opds.xml">OPDS Feed</a></div>
  <form method="get" action="/"><input type="search" name="q" value="${
        escapeHtml(url.searchParams.get("q") ?? "")
      }" placeholder="Search titles, bundles, publishers..." /></form>
</header>
${uiPanelHtml}
<table>
  <thead><tr><th>Title</th><th>Bundle</th><th>Publisher</th><th>Format</th></tr></thead>
  <tbody>${rowsHtml}</tbody>
</table>
${pagerHtml}
</body>
</html>`;
      return new Response(isHead ? null : html, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    return new Response("Not Found", { status: 404 });
  };
}

/**
 * Starts the built-in HTTP OPDS 1.2 & local library server (`serve` command),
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
          `Serving ${localItems.length} local item(s) at http://${h}:${p}/ (OPDS nav: http://${h}:${p}/opds/nav.xml, feed: http://${h}:${p}/opds.xml${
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
