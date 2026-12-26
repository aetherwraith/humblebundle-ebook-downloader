import { extname, isAbsolute, relative, resolve } from "@std/path";
import { COVER_EXTENSIONS } from "./checksums.ts";
import { writeFileAtomic, writeJsonFile } from "./fsStore.ts";
import { statFilesBatched } from "./fsWalk.ts";
import { replaceFileExtension } from "./generic.ts";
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

/**
 * Builds a static or live-served OPDS 1.2 Atom XML catalog feed (`opds.xml`).
 * Supports offline local cover sidecars (with real MIME types & `image/thumbnail` rels),
 * RFC 8141-safe URNs, and optional base URL prefix (e.g. `/files/` when served via `serve`).
 */
export function buildOpdsFeedXml(
  items: DownloadInfo[],
  downloadFolder: string,
  title = "Humble Bundle Library",
  opts?: {
    fileBaseHref?: string;
    localCoversByItem?: ReadonlyMap<DownloadInfo, string>;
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
      const iconMime = getMimeTypeForFile(d.icon.split("?")[0]);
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

  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">
  <id>urn:humble:library:root</id>
  <title>${escapeXml(title)}</title>
  <updated>${escapeXml(nowIso)}</updated>
  <author><name>Humble Bundle Ebook Downloader</name></author>
${entries.join("\n")}
</feed>
`;
}

export function escapeCsvCell(val: unknown): string {
  const s = String(val ?? "");
  return `"${s.replaceAll('"', '""')}"`;
}

async function discoverLocalCovers(
  items: DownloadInfo[],
): Promise<Map<DownloadInfo, string>> {
  const candidatePaths: string[] = [];
  const candidatesByItem = new Map<DownloadInfo, string[]>();
  for (const d of items) {
    const paths = COVER_EXTENSIONS.map((ext) =>
      resolve(replaceFileExtension(d.filePath, ext))
    );
    candidatesByItem.set(d, paths);
    candidatePaths.push(...paths);
  }
  const statMap = await statFilesBatched(candidatePaths);
  const found = new Map<DownloadInfo, string>();
  for (const [d, paths] of candidatesByItem) {
    for (const p of paths) {
      const st = statMap.get(p);
      if (st?.isFile && st.size > 0) {
        found.set(d, p);
        break;
      }
    }
  }
  return found;
}

/**
 * Exports the resolved library catalog as `catalog.json`, `catalog.csv`, and optionally `opds.xml`.
 */
export async function exportCatalog(
  filteredBundles: DownloadInfo[],
  downloadFolder: string,
  opts?: { opds?: boolean },
): Promise<void> {
  const catalog = filteredBundles.map((d) => ({
    bundle: d.bundle,
    gameKey: d.gameKey,
    name: d.name,
    publisher: d.publisher ?? "",
    format: d.structName,
    fileName: d.fileName,
    filePath: d.filePath,
    sizeBytes: d.file_size ?? 0,
    date: d.date && !isNaN(d.date.getTime())
      ? d.date.toISOString().split("T")[0]
      : "",
    sha1: d.sha1 ?? "",
    md5: d.md5 ?? "",
  }));

  await writeJsonFile(downloadFolder, "catalog.json", catalog);

  const header =
    "bundle,gameKey,name,publisher,format,fileName,sizeBytes,date,sha1,md5";
  const rows = catalog.map((c) =>
    [
      c.bundle,
      c.gameKey,
      c.name,
      c.publisher,
      c.format,
      c.fileName,
      c.sizeBytes,
      c.date,
      c.sha1,
      c.md5,
    ]
      .map(escapeCsvCell)
      .join(",")
  );
  await writeFileAtomic(
    resolve(downloadFolder, "catalog.csv"),
    `${[header, ...rows].join("\n")}\n`,
  );

  if (opts?.opds) {
    const localCovers = await discoverLocalCovers(filteredBundles);
    const opdsXml = buildOpdsFeedXml(
      filteredBundles,
      downloadFolder,
      "Humble Bundle Library",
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

/**
 * Builds the HTTP request handler for the built-in OPDS 1.2 + local library server
 * (exported separately so unit tests can invoke it directly without binding a port).
 */
export function createOpdsHttpHandler(
  items: DownloadInfo[],
  downloadFolder: string,
  localCovers: ReadonlyMap<DownloadInfo, string>,
): (req: Request) => Promise<Response> {
  const rootDir = resolve(downloadFolder);

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const pathname = url.pathname;

    if (pathname === "/opds" || pathname === "/opds.xml") {
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const matched = q
        ? items.filter((d) =>
          `${d.name} ${d.bundle} ${d.publisher ?? ""} ${d.fileName}`
            .toLowerCase()
            .includes(q)
        )
        : items;
      const xml = buildOpdsFeedXml(
        matched,
        rootDir,
        q ? `Humble Bundle Library — Search: ${q}` : "Humble Bundle Library",
        { fileBaseHref: "/files/", localCoversByItem: localCovers },
      );
      return new Response(xml, {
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
      const targetPath = resolve(rootDir, relDecoded);
      const relCheck = relative(rootDir, targetPath);
      if (
        !relCheck ||
        relCheck.startsWith("..") ||
        isAbsolute(relCheck)
      ) {
        return new Response("Forbidden", { status: 403 });
      }

      let st: Deno.FileInfo;
      try {
        st = await Deno.stat(targetPath);
        if (!st.isFile) return new Response("Not Found", { status: 404 });
      } catch {
        return new Response("Not Found", { status: 404 });
      }

      const mime = getMimeTypeForFile(targetPath);
      const rangeHeader = req.headers.get("range");
      if (rangeHeader) {
        const m = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
          if (start >= 0 && start <= end && end < st.size) {
            const len = end - start + 1;
            const f = await Deno.open(targetPath, { read: true });
            try {
              await f.seek(start, Deno.SeekMode.Start);
              const buf = new Uint8Array(len);
              let readTotal = 0;
              while (readTotal < len) {
                const n = await f.read(buf.subarray(readTotal));
                if (n === null) break;
                readTotal += n;
              }
              return new Response(buf.subarray(0, readTotal), {
                status: 206,
                headers: {
                  "content-type": mime,
                  "content-length": String(readTotal),
                  "content-range": `bytes ${start}-${
                    start + readTotal - 1
                  }/${st.size}`,
                  "accept-ranges": "bytes",
                },
              });
            } finally {
              f.close();
            }
          }
        }
      }

      const file = await Deno.open(targetPath, { read: true });
      return new Response(file.readable, {
        headers: {
          "content-type": mime,
          "content-length": String(st.size),
          "accept-ranges": "bytes",
        },
      });
    }

    if (pathname === "/" || pathname === "/index.html") {
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const matched = q
        ? items.filter((d) =>
          `${d.name} ${d.bundle} ${d.publisher ?? ""} ${d.fileName}`
            .toLowerCase()
            .includes(q)
        )
        : items;
      const rowsHtml = matched
        .slice(0, 500)
        .map((d) => {
          const relPath = relative(rootDir, resolve(d.filePath)).replaceAll(
            "\\",
            "/",
          );
          const href = `/files/${encodePosixPath(relPath)}`;
          return `<tr><td><a href="${escapeHtml(href)}">${
            escapeHtml(d.name || d.fileName)
          }</a></td><td>${escapeHtml(d.bundle)}</td><td>${
            escapeHtml(d.publisher ?? "")
          }</td><td>${escapeHtml(d.structName)}</td></tr>`;
        })
        .join("\n");

      const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Humble Bundle Library (${matched.length} items)</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 1100px; margin: 2rem auto; padding: 0 1rem; color: #222; }
  header { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; justify-content: space-between; margin-bottom: 1rem; }
  input[type=search] { padding: .45rem .7rem; min-width: 260px; border: 1px solid #ccc; border-radius: 6px; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: .5rem .6rem; border-bottom: 1px solid #eee; }
  th { background: #f6f6f6; }
  a { color: #0b57d0; text-decoration: none; }
  a:hover { text-decoration: underline; }
</style>
</head>
<body>
<header>
  <div><strong>Humble Bundle Library</strong> (${matched.length} local items) &middot; <a href="/opds.xml">OPDS 1.2 Feed</a></div>
  <form method="get" action="/"><input type="search" name="q" value="${
        escapeHtml(url.searchParams.get("q") ?? "")
      }" placeholder="Search titles, bundles, publishers..." /></form>
</header>
<table>
  <thead><tr><th>Title</th><th>Bundle</th><th>Publisher</th><th>Format</th></tr></thead>
  <tbody>${rowsHtml}</tbody>
</table>
</body>
</html>`;
      return new Response(html, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    return new Response("Not Found", { status: 404 });
  };
}

/**
 * Starts the built-in HTTP OPDS 1.2 & local file server (`serve` command),
 * filtering to locally present downloaded files on disk and running until `signal` aborts.
 */
export async function serveOpdsCatalog(
  filteredBundles: DownloadInfo[],
  downloadFolder: string,
  options: Options,
  signal: AbortSignal,
): Promise<void> {
  const rootDir = resolve(downloadFolder);
  const paths = filteredBundles.map((d) => resolve(d.filePath));
  const statMap = await statFilesBatched(paths);
  const localItems = filteredBundles.filter((d) => {
    const st = statMap.get(resolve(d.filePath));
    return Boolean(st?.isFile && st.size > 0);
  });
  const localCovers = await discoverLocalCovers(localItems);
  const handler = createOpdsHttpHandler(localItems, rootDir, localCovers);

  const hostname = options.host || "127.0.0.1";
  const port = options.port ?? 8080;

  const server = Deno.serve(
    {
      hostname,
      port,
      signal,
      onListen({ hostname: h, port: p }) {
        console.log(
          `Serving ${localItems.length} local item(s) at http://${h}:${p}/ (OPDS 1.2: http://${h}:${p}/opds.xml) — press Ctrl+C to stop`,
        );
      },
    },
    handler,
  );
  await server.finished;
}
