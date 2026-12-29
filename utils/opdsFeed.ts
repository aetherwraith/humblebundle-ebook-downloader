import { extname, relative, resolve } from "@std/path";
import { escapeXml } from "./sidecars.ts";
import { DownloadInfo } from "../types/general.ts";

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

export function encodePosixPath(relPosix: string): string {
  return relPosix
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

/**
 * Computes a stable, URL-safe content ID for an item so `/covers/<id>` and
 * `/opds/pse/<id>/page/<n>` links never shift across live catalog refreshes.
 */
export function computeStableItemId(item: DownloadInfo): string {
  const raw = `${item.gameKey || ""}|${item.machineName || ""}|${
    item.fileName || item.filePath
  }`;
  // Fast deterministic 64-bit FNV-1a (two 32-bit halves) -> 16 hex chars
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${
    h2.toString(16).padStart(8, "0")
  }`;
}

export interface OpdsFeedBuildOptions {
  fileBaseHref?: string;
  localCoversByItem?: ReadonlyMap<DownloadInfo, string>;
  /** Optional map of item -> CBZ page count for OPDS Page Streaming Extension (PSE 1.1). */
  psePageCountsByItem?: ReadonlyMap<DownloadInfo, number>;
  /** When true, emit `/covers/<stableId>` for CBZ/EPUB items without external cover sidecars. */
  enableDynamicCovers?: boolean;
  selfHref?: string;
  startHref?: string;
  openSearchHref?: string;
  nextHref?: string;
  prevHref?: string;
}

/**
 * Builds a static or live-served OPDS 1.2 Atom XML catalog feed (`opds.xml`)
 * with OPDS Page Streaming Extension (PSE 1.1) support for `.cbz` comics,
 * unique `<id>` per feed URL, local cover sidecars / dynamic `/covers/<id>`,
 * RFC 8141-safe URNs, OpenSearch link, and pagination links.
 */
export function buildOpdsFeedXml(
  items: DownloadInfo[],
  downloadFolder: string,
  title = "Humble Bundle Library",
  opts?: OpdsFeedBuildOptions,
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
    const stableId = computeStableItemId(d);
    const lowerName = d.fileName.toLowerCase();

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
    } else if (
      opts?.enableDynamicCovers &&
      (lowerName.endsWith(".cbz") || lowerName.endsWith(".epub"))
    ) {
      const dynHref = `/covers/${stableId}`;
      coverLinks =
        `\n    <link rel="http://opds-spec.org/image" href="${dynHref}" type="image/jpeg"/>` +
        `\n    <link rel="http://opds-spec.org/image/thumbnail" href="${dynHref}" type="image/jpeg"/>`;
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

    let pseLink = "";
    if (lowerName.endsWith(".cbz") && opts?.psePageCountsByItem) {
      const pageCount = opts.psePageCountsByItem.get(d);
      if (pageCount && pageCount > 0) {
        pseLink =
          `\n    <link rel="http://vaemendis.net/opds-pse/stream" type="image/jpeg" href="/opds/pse/${stableId}/page/{pageNumber}" pse:count="${pageCount}"/>`;
      }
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
    }</summary>${coverLinks}${pseLink}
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
  const feedId = opts?.selfHref
    ? `urn:humble:library:feed:${encodeURIComponent(opts.selfHref)}`
    : "urn:humble:library:root";

  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog" xmlns:pse="http://vaemendis.net/opds-pse/ns">
  <id>${escapeXml(feedId)}</id>
  <title>${escapeXml(title)}</title>
  <updated>${escapeXml(nowIso)}</updated>
  <author><name>Humble Bundle Ebook Downloader</name></author>${navBlock}
${entries.join("\n")}
</feed>
`;
}

export function buildOpdsNavigationXml(
  title: string,
  selfHref: string,
  entries: Array<{
    id: string;
    title: string;
    href: string;
    summary: string;
    kind: "navigation" | "acquisition";
  }>,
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

/**
 * Builds an OPDS 2.0 JSON catalog (`/opds/v2/catalog.json`, `application/opds+json`)
 * compatible with Thorium Reader, Panels, Readium, and modern OPDS 2.0 clients.
 */
export function buildOpdsV2CatalogJson(
  items: DownloadInfo[],
  downloadFolder: string,
  opts: {
    title?: string;
    selfHref: string;
    totalItems: number;
    page: number;
    itemsPerPage: number;
    prevHref?: string;
    nextHref?: string;
    localCoversByItem?: ReadonlyMap<DownloadInfo, string>;
    psePageCountsByItem?: ReadonlyMap<DownloadInfo, number>;
  },
): Record<string, unknown> {
  const rootDir = resolve(downloadFolder);
  const nowIso = new Date().toISOString();

  const links: Array<Record<string, unknown>> = [
    {
      rel: "self",
      href: opts.selfHref,
      type: "application/opds+json",
    },
    {
      rel: "search",
      href: "/opds/v2/catalog.json{?q}",
      type: "application/opds+json",
      templated: true,
    },
  ];
  if (opts.prevHref) {
    links.push({
      rel: "previous",
      href: opts.prevHref,
      type: "application/opds+json",
    });
  }
  if (opts.nextHref) {
    links.push({
      rel: "next",
      href: opts.nextHref,
      type: "application/opds+json",
    });
  }

  const publications = items.map((d) => {
    const relPath = relative(rootDir, resolve(d.filePath)).replaceAll(
      "\\",
      "/",
    );
    const fileHref = `/files/${encodePosixPath(relPath)}`;
    const mime = getMimeTypeForFile(d.fileName);
    const stableId = computeStableItemId(d);
    const lowerName = d.fileName.toLowerCase();
    const localCover = opts.localCoversByItem?.get(d);

    const images: Array<Record<string, string>> = [];
    if (localCover) {
      const coverRel = relative(rootDir, resolve(localCover)).replaceAll(
        "\\",
        "/",
      );
      images.push({
        href: `/files/${encodePosixPath(coverRel)}`,
        type: getMimeTypeForFile(localCover),
      });
    } else if (lowerName.endsWith(".cbz") || lowerName.endsWith(".epub")) {
      images.push({
        href: `/covers/${stableId}`,
        type: "image/jpeg",
      });
    } else if (d.icon) {
      images.push({
        href: d.icon,
        type: "image/jpeg",
      });
    }

    const pubLinks: Array<Record<string, unknown>> = [
      {
        rel: "http://opds-spec.org/acquisition",
        href: fileHref,
        type: mime,
        ...(d.file_size && d.file_size > 0
          ? { properties: { size: d.file_size } }
          : {}),
      },
    ];

    const pageCount = opts.psePageCountsByItem?.get(d);
    if (lowerName.endsWith(".cbz") && pageCount && pageCount > 0) {
      pubLinks.push({
        rel: "http://vaemendis.net/opds-pse/stream",
        href: `/opds/pse/${stableId}/page/{pageNumber}`,
        type: "image/jpeg",
        templated: true,
        properties: { numberOfPages: pageCount },
      });
    }

    return {
      metadata: {
        "@type": lowerName.endsWith(".cbz") || lowerName.endsWith(".cbr")
          ? "http://schema.org/ComicIssue"
          : "http://schema.org/Book",
        identifier: `urn:humble:${
          encodeURIComponent(`${d.gameKey}:${d.machineName || d.fileName}`)
        }`,
        title: d.name || d.fileName,
        ...(d.publisher ? { publisher: d.publisher } : {}),
        modified: d.date && !isNaN(d.date.getTime())
          ? d.date.toISOString()
          : nowIso,
        belongsTo: {
          collection: { name: d.bundle || "Humble Bundle" },
        },
        ...(pageCount && pageCount > 0 ? { numberOfPages: pageCount } : {}),
      },
      links: pubLinks,
      ...(images.length > 0 ? { images } : {}),
    };
  });

  return {
    metadata: {
      title: opts.title ?? "Humble Bundle Library",
      modified: nowIso,
      numberOfItems: opts.totalItems,
      itemsPerPage: opts.itemsPerPage,
      currentPage: opts.page,
    },
    links,
    navigation: [
      {
        title: "All Items",
        href: "/opds/v2/catalog.json",
        type: "application/opds+json",
      },
      {
        title: "Recently Added",
        href: "/opds/v2/catalog.json?sort=recent",
        type: "application/opds+json",
      },
      {
        title: "OPDS 1.2 Atom Feed",
        href: "/opds/nav.xml",
        type: "application/atom+xml;profile=opds-catalog;kind=navigation",
      },
    ],
    publications,
  };
}
