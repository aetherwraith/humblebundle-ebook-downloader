import { basename, extname, resolve } from "@std/path";
import { COVER_EXTENSIONS } from "./checksums.ts";
import {
  extractEmbeddedCoverFromArchive,
  readAudioEmbeddedTags,
  readCbzArchiveSummary,
  readCbzComicInfo,
  readEpubEmbeddedInfo,
  readPdfEmbeddedInfo,
} from "./embeddedMetadata.ts";
import { normalizeFsKey, writeFileAtomic } from "./fsStore.ts";
import { statFilesBatched } from "./fsWalk.ts";
import {
  compileItemFilters,
  replaceFileExtension,
  sanitizeFilename,
  stripFileExtension,
  truncateUtf8Filename,
} from "./generic.ts";
import { MultiBarWrapper, progressLog } from "./progressWrapper.ts";
import { fetchWithRetry } from "./web.ts";
import { appendOrReplaceZipEntry } from "./zipReader.ts";
import { Bundle } from "../types/bundle.ts";
import { DownloadInfo, Options } from "../types/general.ts";

export interface EnrichedOpfMetadata {
  authors?: string[];
  publishers?: string[];
  publishDate?: string;
  description?: string;
  subjects?: string[];
  isbn?: string;
}

// deno-lint-ignore no-control-regex
const XML_ILLEGAL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g;

export function escapeXml(str: string): string {
  return str
    .replace(XML_ILLEGAL_CHARS_RE, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export async function fileExistsAndNonEmpty(path: string): Promise<boolean> {
  try {
    const st = await Deno.stat(path);
    return st.isFile && st.size > 0;
  } catch {
    return false;
  }
}

export function getCoverSidecarPath(
  download: DownloadInfo,
): string | undefined {
  if (!download.icon) return undefined;
  let ext = ".jpg";
  try {
    const iconUrl = new URL(download.icon);
    const parsedExt = extname(basename(iconUrl.pathname)).toLowerCase();
    if (COVER_EXTENSIONS.includes(parsedExt)) {
      ext = parsedExt;
    }
  } catch {
    // Default to .jpg
  }
  return resolve(replaceFileExtension(download.filePath, ext));
}

async function findExistingCoverSidecar(
  filePath: string,
): Promise<string | undefined> {
  const candidates = COVER_EXTENSIONS.map((ext) =>
    resolve(replaceFileExtension(filePath, ext))
  );
  const results = await Promise.all(
    candidates.map((c) => fileExistsAndNonEmpty(c)),
  );
  const idx = results.findIndex(Boolean);
  return idx >= 0 ? candidates[idx] : undefined;
}

const IMAGE_MIME_TO_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif",
};

const EXT_TO_IMAGE_MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
};

const inFlightCovers = new Map<string, Promise<string | undefined>>();
const inFlightFolderSidecars = new Map<string, Promise<void>>();

async function withFolderSidecarLock(
  targetPath: string,
  fn: () => Promise<void>,
): Promise<void> {
  const key = normalizeFsKey(targetPath);
  const prev = inFlightFolderSidecars.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((r) => {
    release = r;
  });
  const chained = prev.then(() => next);
  inFlightFolderSidecars.set(key, chained);
  await prev;
  try {
    await fn();
  } finally {
    release();
    if (inFlightFolderSidecars.get(key) === chained) {
      inFlightFolderSidecars.delete(key);
    }
  }
}

/**
 * Downloads the item's cover image (`download.icon`) next to the target file if not already present,
 * matching extension to response Content-Type when the URL lacks one, removing stale alternate-ext
 * covers on overwrite, and falling back to single-open embedded EPUB/CBZ cover extraction.
 */
export async function downloadCoverArt(
  download: DownloadInfo,
  overwrite = false,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted) return undefined;
  const stemKey = normalizeFsKey(stripFileExtension(download.filePath));
  const existingTask = inFlightCovers.get(stemKey);
  if (existingTask) {
    const res = await existingTask;
    if (res || signal?.aborted) return res;
    // If previous caller aborted and returned undefined, retry below
  }

  const removeAlternateCovers = async (keepPath: string) => {
    if (!overwrite) return;
    const keepKey = normalizeFsKey(keepPath);
    for (const ext of COVER_EXTENSIONS) {
      const alt = resolve(replaceFileExtension(download.filePath, ext));
      if (normalizeFsKey(alt) !== keepKey) {
        await Deno.remove(alt).catch(() => {});
      }
    }
  };

  const task = (async (): Promise<string | undefined> => {
    if (signal?.aborted) return undefined;

    if (!overwrite) {
      const existing = await findExistingCoverSidecar(download.filePath);
      if (existing) return existing;
    }

    const coverPath = getCoverSidecarPath(download);
    if (download.icon && coverPath) {
      try {
        const res = await fetchWithRetry(download.icon, { signal }, 2);
        if (res.ok) {
          const contentType = (res.headers.get("content-type") ?? "")
            .split(";")[0]
            .trim()
            .toLowerCase();
          if (!contentType || Object.hasOwn(IMAGE_MIME_TO_EXT, contentType)) {
            const bytes = new Uint8Array(await res.arrayBuffer());
            if (bytes.byteLength > 0) {
              // Always honor actual HTTP Content-Type (Imgix CDN returns WebP/JPEG for .png?auto=format)
              const mimeExt = IMAGE_MIME_TO_EXT[contentType];
              const finalPath = mimeExt
                ? resolve(replaceFileExtension(download.filePath, mimeExt))
                : coverPath;
              await writeFileAtomic(finalPath, bytes);
              await removeAlternateCovers(finalPath);
              return finalPath;
            }
          } else {
            await res.body?.cancel().catch(() => {});
          }
        } else {
          await res.body?.cancel().catch(() => {});
        }
      } catch {
        // Fall through to embedded cover extraction
      }
    }

    if (signal?.aborted) return undefined;
    // Fallback: extract embedded cover from EPUB or CBZ in a single ZIP open
    const embedded = await extractEmbeddedCoverFromArchive(download.filePath);
    if (embedded && embedded.bytes.byteLength > 0) {
      const target = resolve(
        replaceFileExtension(download.filePath, embedded.ext),
      );
      await writeFileAtomic(target, embedded.bytes);
      await removeAlternateCovers(target);
      return target;
    }

    return undefined;
  })().finally(() => {
    if (inFlightCovers.get(stemKey) === task) {
      inFlightCovers.delete(stemKey);
    }
  });

  inFlightCovers.set(stemKey, task);
  return await task;
}

const AUDIO_EXT_RE = /\.(mp3|flac|alac|wav|ogg|opus|m4a|m4b|aac|aiff?)$/i;
const VIDEO_EXT_RE = /\.(mp4|mkv|avi|mov|webm|m4v|mpg|mpeg|wmv|flv)$/i;
const COMIC_EXT_RE = /\.(cbz|cbr|cb7|cbt|cba)$/i;
const EBOOK_OPF_EXT_RE = /\.(epub|pdf|mobi|prc|azw3|cbz|cbr|cb7|cbt|cba)$/i;

export function isAudioFile(fileName: string): boolean {
  return AUDIO_EXT_RE.test(fileName);
}

export function getPlaylistPathForFolder(dirPath: string): string {
  const folderName = sanitizeFilename(basename(dirPath)) || "playlist";
  return resolve(dirPath, `${folderName}.m3u8`);
}

/**
 * Generates `.m3u8` playlists in every folder containing downloaded audio tracks,
 * escaping `#`-prefixed filenames (`./#...`) so M3U8 parsers never treat them as comments.
 */
export async function generateAudioPlaylists(
  downloads: DownloadInfo[],
  dryRun = false,
): Promise<string[]> {
  const byDir = new Map<string, DownloadInfo[]>();
  for (const d of downloads) {
    if (!isAudioFile(d.fileName)) continue;
    const dir = resolve(d.downloadPath);
    let list = byDir.get(dir);
    if (!list) {
      list = [];
      byDir.set(dir, list);
    }
    list.push(d);
  }

  const generated: string[] = [];
  for (const [dir, items] of byDir) {
    const uniquePaths = [...new Set(items.map((i) => resolve(i.filePath)))];
    const statMap = await statFilesBatched(uniquePaths);
    const seenFiles = new Set<string>();
    const present = items.filter((i) => {
      const resolved = resolve(i.filePath);
      if (seenFiles.has(resolved)) return false;
      const st = statMap.get(resolved);
      if (!st || !st.isFile || st.size <= 0) return false;
      seenFiles.add(resolved);
      return true;
    });
    if (present.length === 0) continue;

    present.sort((a, b) =>
      a.fileName.localeCompare(b.fileName, undefined, { numeric: true })
    );
    const playlistPath = getPlaylistPathForFolder(dir);
    const lines = ["#EXTM3U"];
    for (const item of present) {
      const safeRef = item.fileName.startsWith("#")
        ? `./${item.fileName}`
        : item.fileName;
      const cleanName = (item.name || item.fileName).replace(/[\r\n]+/g, " ");
      lines.push(`#EXTINF:-1,${cleanName}`);
      lines.push(safeRef);
    }
    if (!dryRun) {
      await writeFileAtomic(playlistPath, `${lines.join("\n")}\n`);
    }
    generated.push(playlistPath);
  }
  return generated;
}

const VOLUME_INDEX_RE =
  /(?:vol(?:ume)?\.?\s*|book\s*|part\s*|issue\s*#?\s*|#)(\d+(?:\.\d+)?)\b/i;

export interface ParsedComicTitle {
  series?: string;
  volume?: string;
  number?: string;
}

const COMIC_SERIES_VOL_RE =
  /^(.+?)(?:[,\s:-]+)(?:(vol(?:ume)?\.?|book|tome|omnibus\s+vol(?:ume)?\.?)\s*#?\s*(\d+(?:\.\d+)?)|(issue\s*#?\s*|#)(\d+(?:\.\d+)?))(?:\b|[\s:,-]|$)/i;

/**
 * Parses a comic/graphic-novel product title into its real `<Series>`, `<Volume>`,
 * and `<Number>` components (e.g. `"Hellboy Vol. 3: The Chained Coffin"` ->
 * `{ series: "Hellboy", volume: "3", number: "3" }`, `"Saga #12"` -> `{ series: "Saga", number: "12" }`).
 */
export function parseComicTitleInfo(rawTitle: string): ParsedComicTitle {
  const cleaned = rawTitle.trim();
  if (!cleaned) return {};
  const m = COMIC_SERIES_VOL_RE.exec(cleaned);
  if (!m) return {};
  const rawSeries = m[1].replace(/[\s,:-]+$/, "").trim();
  if (!rawSeries || rawSeries.length < 2) return {};
  if (m[2] && m[3]) {
    return { series: rawSeries, volume: m[3], number: m[3] };
  }
  if (m[5]) {
    return { series: rawSeries, number: m[5] };
  }
  return {};
}

function buildSidecarMetadata(download: DownloadInfo) {
  const rawTitle = download.name || download.fileName;
  const title = escapeXml(rawTitle);
  const bundleName = download.bundle || "Humble Bundle";
  const parsedComic = COMIC_EXT_RE.test(download.fileName)
    ? parseComicTitleInfo(rawTitle)
    : {};
  const series = escapeXml(parsedComic.series || bundleName);
  const bundleSeries = escapeXml(bundleName);
  const publisher = download.publisher ? escapeXml(download.publisher) : "";
  const creator = publisher || "Humble Bundle";
  const dateStr = download.date && !isNaN(download.date.getTime())
    ? download.date.toISOString().split("T")[0]
    : "";
  const volMatch = rawTitle.match(VOLUME_INDEX_RE);
  const seriesIndex = parsedComic.number ?? volMatch?.[1];
  const volume = parsedComic.volume;
  const rawIdentifier = download.gameKey && download.machineName
    ? `${download.gameKey}:${download.machineName}`
    : (download.machineName || download.gameKey || download.fileName);
  const identifier = escapeXml(rawIdentifier);
  return {
    title,
    series,
    bundleSeries,
    hasParsedComicSeries: Boolean(parsedComic.series),
    volume,
    publisher,
    creator,
    dateStr,
    seriesIndex,
    identifier,
  };
}

/**
 * Writes an OPF metadata sidecar (`<fileStem>.opf`) alongside an ebook/comic download
 * for Calibre, Komga, and Kavita. Enriches author, publisher, ISBN, description, and real
 * publication date from embedded EPUB OPF / PDF Info & XMP / CBZ `ComicInfo.xml` metadata,
 * emits Calibre-compatible `<manifest>` + `<guide>` cover references, and only runs on ebook/comic files.
 */
export async function writeOpfSidecar(
  download: DownloadInfo,
  overwrite = true,
  knownCoverPath?: string | null,
  enriched?: EnrichedOpfMetadata,
): Promise<void> {
  if (!EBOOK_OPF_EXT_RE.test(download.fileName)) return;
  const opfPath = resolve(replaceFileExtension(download.filePath, ".opf"));
  if (!overwrite && (await fileExistsAndNonEmpty(opfPath))) return;

  const meta = buildSidecarMetadata(download);
  let creators: string[] = [meta.creator];
  let hasEmbeddedAuthor = false;
  let publisher = meta.publisher;
  let dateStr = meta.dateStr;
  let seriesName = meta.series;
  let seriesIndex = meta.seriesIndex;
  let isbnValue: string | undefined;
  let descValue: string | undefined;
  let langValue: string | undefined;

  const lower = download.filePath.toLowerCase();
  if (lower.endsWith(".epub")) {
    const epubInfo = await readEpubEmbeddedInfo(download.filePath);
    if (epubInfo?.creators && epubInfo.creators.length > 0) {
      creators = epubInfo.creators.map((c) => escapeXml(c));
      hasEmbeddedAuthor = true;
    } else if (epubInfo?.creator) {
      creators = [escapeXml(epubInfo.creator)];
      hasEmbeddedAuthor = true;
    }
    if (epubInfo?.publisher) publisher = escapeXml(epubInfo.publisher);
    if (epubInfo?.date) dateStr = epubInfo.date;
    if (epubInfo?.isbn) isbnValue = epubInfo.isbn;
    if (epubInfo?.description) descValue = epubInfo.description;
    if (epubInfo?.language) langValue = epubInfo.language;
  } else if (lower.endsWith(".pdf")) {
    const pdfInfo = await readPdfEmbeddedInfo(download.filePath);
    if (pdfInfo?.author) {
      creators = [escapeXml(pdfInfo.author)];
      hasEmbeddedAuthor = true;
    }
    if (pdfInfo?.date) dateStr = pdfInfo.date;
    if (pdfInfo?.description) descValue = pdfInfo.description;
  } else if (lower.endsWith(".cbz")) {
    const cbzInfo = await readCbzComicInfo(download.filePath);
    if (cbzInfo?.creators && cbzInfo.creators.length > 0) {
      creators = cbzInfo.creators.map((c) => escapeXml(c));
      hasEmbeddedAuthor = true;
    }
    if (cbzInfo?.publisher) publisher = escapeXml(cbzInfo.publisher);
    if (cbzInfo?.date) dateStr = cbzInfo.date;
    if (cbzInfo?.series) seriesName = escapeXml(cbzInfo.series);
    if (cbzInfo?.number ?? cbzInfo?.volume) {
      seriesIndex = cbzInfo.number ?? cbzInfo.volume;
    }
    if (cbzInfo?.summary) descValue = cbzInfo.summary;
    if (cbzInfo?.language) langValue = cbzInfo.language;
  }

  // Merge OpenLibrary / external enrichment where embedded metadata is missing
  if (enriched) {
    if (!hasEmbeddedAuthor && enriched.authors && enriched.authors.length > 0) {
      creators = enriched.authors.map((a) => escapeXml(a));
    }
    if (!publisher && enriched.publishers && enriched.publishers.length > 0) {
      publisher = escapeXml(enriched.publishers[0]);
    }
    if (!isbnValue && enriched.isbn) {
      isbnValue = enriched.isbn;
    }
    if (!descValue && enriched.description) {
      descValue = enriched.description;
    }
    if (enriched.publishDate && /^\d{4}/.test(enriched.publishDate)) {
      dateStr = enriched.publishDate;
    }
  }

  const isbnTag = isbnValue
    ? `\n    <dc:identifier opf:scheme="ISBN">${
      escapeXml(isbnValue)
    }</dc:identifier>`
    : "";
  const descTag = descValue
    ? `\n    <dc:description>${escapeXml(descValue)}</dc:description>`
    : "";
  const langTag = langValue
    ? `\n    <dc:language>${escapeXml(langValue)}</dc:language>`
    : "";

  const subjects = [meta.bundleSeries];
  if (enriched?.subjects) {
    for (const s of enriched.subjects.slice(0, 8)) {
      const esc = escapeXml(s);
      if (esc && !subjects.includes(esc)) subjects.push(esc);
    }
  }
  const subjectTags = subjects
    .map((s) => `    <dc:subject>${s}</dc:subject>`)
    .join("\n");

  const creatorTags = creators
    .map((c) => `    <dc:creator opf:role="aut">${c}</dc:creator>`)
    .join("\n");
  const existingCover = knownCoverPath !== undefined
    ? (knownCoverPath ?? undefined)
    : await findExistingCoverSidecar(download.filePath);
  const coverBase = existingCover ? escapeXml(basename(existingCover)) : "";
  const coverMime = existingCover
    ? (EXT_TO_IMAGE_MIME[extname(existingCover).toLowerCase()] ?? "image/jpeg")
    : "";
  // OPF 2.0 spec requires `<meta name="cover" content="<manifest item id>"/>`
  const coverTag = coverBase
    ? `\n    <meta name="cover" content="cover"/>`
    : "";
  const manifestAndGuide = coverBase
    ? `\n  <manifest>\n    <item id="cover" href="${coverBase}" media-type="${coverMime}"/>\n  </manifest>\n  <guide>\n    <reference type="cover" title="Cover" href="${coverBase}"/>\n  </guide>`
    : "";
  const seriesIndexTag = seriesIndex
    ? `\n    <meta name="calibre:series_index" content="${
      escapeXml(seriesIndex)
    }"/>`
    : "";
  const publisherTag = publisher
    ? `\n    <dc:publisher>${publisher}</dc:publisher>`
    : "";

  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uuid_id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf">
    <dc:identifier opf:scheme="HUMBLE" id="uuid_id">${meta.identifier}</dc:identifier>${isbnTag}
    <dc:title>${meta.title}</dc:title>
${creatorTags}${publisherTag}${
    dateStr ? `\n    <dc:date>${escapeXml(dateStr)}</dc:date>` : ""
  }${descTag}${langTag}
${subjectTags}
    <meta name="calibre:series" content="${seriesName}"/>${seriesIndexTag}${coverTag}
  </metadata>${manifestAndGuide}
</package>
`;
  await writeFileAtomic(opfPath, opf);
}

/**
 * Generates Kodi/Jellyfin/Plex `.nfo` metadata sidecars:
 * - For audio downloads: writes folder-level `album.nfo` (`<album>`) plus optional per-file tags.
 * - For video downloads: writes `<fileStem>.nfo` (`<movie>`).
 */
export async function writeNfoSidecar(
  download: DownloadInfo,
  overwrite = true,
  knownCoverPath?: string | null,
): Promise<void> {
  const isAudio = isAudioFile(download.fileName);
  const isVideo = VIDEO_EXT_RE.test(download.fileName);
  if (!isAudio && !isVideo) return;

  const meta = buildSidecarMetadata(download);
  const existingCover = knownCoverPath !== undefined
    ? (knownCoverPath ?? undefined)
    : await findExistingCoverSidecar(download.filePath);
  const thumbTag = existingCover
    ? `\n  <thumb>${escapeXml(basename(existingCover))}</thumb>`
    : "";

  if (isAudio) {
    const audioTags = await readAudioEmbeddedTags(download.filePath);
    const albumTitle = audioTags?.album
      ? escapeXml(audioTags.album)
      : meta.title;
    const trackTitle = audioTags?.title
      ? escapeXml(audioTags.title)
      : meta.title;
    const artist = audioTags?.artist
      ? escapeXml(audioTags.artist)
      : meta.creator;
    const albumArtist = audioTags?.albumArtist
      ? escapeXml(audioTags.albumArtist)
      : artist;
    const year = audioTags?.year
      ? escapeXml(audioTags.year)
      : meta.dateStr
      ? meta.dateStr.slice(0, 4)
      : "";
    const yearTag = year ? `\n  <year>${year}</year>` : "";
    const trackNumTag = audioTags?.track
      ? `\n  <track>${audioTags.track}</track>`
      : "";

    const trackNfoXml = `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<track>
  <title>${trackTitle}</title>
  <album>${albumTitle}</album>
  <artist>${artist}</artist>
  <albumartist>${albumArtist}</albumartist>${trackNumTag}
  <label>${meta.publisher || meta.creator}</label>
  <tag>${meta.bundleSeries}</tag>${yearTag}${thumbTag}
</track>
`;
    const albumNfoXml = `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<album>
  <title>${albumTitle}</title>
  <artist>${artist}</artist>
  <albumartist>${albumArtist}</albumartist>
  <label>${meta.publisher || meta.creator}</label>
  <tag>${meta.bundleSeries}</tag>${yearTag}${thumbTag}
</album>
`;
    const trackNfoPath = resolve(
      replaceFileExtension(download.filePath, ".nfo"),
    );
    if (overwrite || !(await fileExistsAndNonEmpty(trackNfoPath))) {
      await writeFileAtomic(trackNfoPath, trackNfoXml);
    }
    const albumNfoPath = resolve(download.downloadPath, "album.nfo");
    await withFolderSidecarLock(albumNfoPath, async () => {
      if (overwrite || !(await fileExistsAndNonEmpty(albumNfoPath))) {
        await writeFileAtomic(albumNfoPath, albumNfoXml);
      }
    });
    return;
  }

  const nfoPath = resolve(replaceFileExtension(download.filePath, ".nfo"));
  if (!overwrite && (await fileExistsAndNonEmpty(nfoPath))) return;
  const year = meta.dateStr ? meta.dateStr.slice(0, 4) : "";
  const yearTag = year ? `\n  <year>${year}</year>` : "";
  const nfoXml = `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<movie>
  <title>${meta.title}</title>
  <studio>${meta.publisher || meta.creator}</studio>
  <set>
    <name>${meta.bundleSeries}</name>
  </set>${yearTag}${thumbTag}
</movie>
`;
  await writeFileAtomic(nfoPath, nfoXml);
}

/**
 * Builds ComicInfo.xml content for a comic archive download, using smart-parsed `<Series>`,
 * `<Volume>`, and `<Number>` while storing the Humble bundle title in `<StoryArc>` / `<SeriesGroup>`,
 * optionally including `<PageCount>` and preserving publisher-embedded metadata tags.
 */
export function buildComicInfoXml(
  download: DownloadInfo,
  extra?: {
    pageCount?: number;
    preservedTags?: string[];
  },
): string {
  const meta = buildSidecarMetadata(download);
  const preservedHasVolume = Boolean(
    extra?.preservedTags?.some((t) => /^<Volume\b/i.test(t)),
  );
  const volumeTag = meta.volume && !preservedHasVolume
    ? `\n  <Volume>${escapeXml(meta.volume)}</Volume>`
    : "";
  const numberTag = meta.seriesIndex
    ? `\n  <Number>${escapeXml(meta.seriesIndex)}</Number>`
    : "";
  const storyArcTag = meta.hasParsedComicSeries &&
      meta.bundleSeries !== meta.series
    ? `\n  <StoryArc>${meta.bundleSeries}</StoryArc>\n  <SeriesGroup>${meta.bundleSeries}</SeriesGroup>`
    : "";
  let dateTags = "";
  if (meta.dateStr) {
    const isoParts = meta.dateStr.split("-");
    const year = isoParts[0] ?? "";
    const month = isoParts[1] ? String(Number(isoParts[1])) : "";
    const day = isoParts[2] ? String(Number(isoParts[2])) : "";
    dateTags = `\n  <Year>${escapeXml(year)}</Year>\n  <Month>${
      escapeXml(month)
    }</Month>\n  <Day>${escapeXml(day)}</Day>`;
  }
  const webTag = download.productUrl
    ? `\n  <Web>${escapeXml(download.productUrl)}</Web>`
    : "";
  const pageCountTag = extra?.pageCount && extra.pageCount > 0
    ? `\n  <PageCount>${extra.pageCount}</PageCount>`
    : "";
  const preservedBlock = extra?.preservedTags && extra.preservedTags.length > 0
    ? `\n  ${extra.preservedTags.join("\n  ")}`
    : "";

  return `<?xml version="1.0" encoding="utf-8"?>
<ComicInfo xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <Title>${meta.title}</Title>
  <Series>${meta.series}</Series>${volumeTag}${numberTag}${storyArcTag}
  <Publisher>${
    meta.publisher || meta.creator
  }</Publisher>${dateTags}${pageCountTag}${webTag}${preservedBlock}
  <Notes>Humble Bundle (${meta.identifier})</Notes>
</ComicInfo>
`;
}

const PRESERVED_COMICINFO_REGEXES: Array<{ tag: string; re: RegExp }> = [
  "Summary",
  "Writer",
  "Penciller",
  "Inker",
  "Colorist",
  "Letterer",
  "CoverArtist",
  "Editor",
  "Genre",
  "Tags",
  "Characters",
  "Teams",
  "Locations",
  "AgeRating",
  "Manga",
  "Imprint",
  "LanguageISO",
  "BlackAndWhite",
  "Volume",
  "Count",
  "AlternateSeries",
  "AlternateNumber",
  "Pages",
].map((tag) => ({
  tag,
  re: new RegExp(`<${tag}\\b(?![^>]*\\/>)[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"),
}));

function extractPreservedComicInfoTags(existingXml: string): string[] {
  const kept: string[] = [];
  for (const { tag, re } of PRESERVED_COMICINFO_REGEXES) {
    const m = existingXml.match(re);
    if (m?.[1]?.trim()) {
      kept.push(`<${tag}>${m[1].trim()}</${tag}>`);
    }
  }
  return kept;
}

/**
 * Writes an external `<fileStem>.xml` ComicInfo sidecar (when `writeExternalXml` is true)
 * and/or embeds `ComicInfo.xml` directly inside `.cbz` archives in pure Deno (when `embedInCbz` is true).
 * Reuses cached CBZ archive summaries to avoid duplicate ZIP opens, preserves publisher-embedded
 * creator/summary/manga tags, and fast-exits when `ComicInfo.xml` already exists and `!embedOverwrite`.
 */
export async function writeComicInfoSidecar(
  download: DownloadInfo,
  overwrite = true,
  embedInCbz = false,
  writeExternalXml = true,
  embedOverwrite = false,
  signal?: AbortSignal,
): Promise<{ cbzModified: boolean }> {
  if (signal?.aborted || !COMIC_EXT_RE.test(download.fileName)) {
    return { cbzModified: false };
  }

  let pageCount: number | undefined;
  let existingEmbeddedXml: string | undefined;
  let alreadyHasComicInfo = false;
  const isCbz = download.filePath.toLowerCase().endsWith(".cbz");

  if (isCbz) {
    const summary = await readCbzArchiveSummary(download.filePath);
    if (summary) {
      alreadyHasComicInfo = summary.hasComicInfo;
      if (alreadyHasComicInfo && !embedOverwrite && !writeExternalXml) {
        return { cbzModified: false };
      }
      existingEmbeddedXml = summary.comicInfoXml;
      if (summary.pageCount > 0) pageCount = summary.pageCount;
    }
  }

  const preservedTags = existingEmbeddedXml
    ? extractPreservedComicInfoTags(existingEmbeddedXml)
    : undefined;
  const comicXml = buildComicInfoXml(download, { pageCount, preservedTags });

  if (writeExternalXml) {
    const xmlPath = resolve(replaceFileExtension(download.filePath, ".xml"));
    if (overwrite || !(await fileExistsAndNonEmpty(xmlPath))) {
      await writeFileAtomic(xmlPath, comicXml);
    }
  }

  let cbzModified = false;
  if (embedInCbz && isCbz) {
    // Never overwrite publisher-embedded ComicInfo.xml unless `embedOverwrite` is explicitly true
    if (
      alreadyHasComicInfo &&
      (!embedOverwrite || existingEmbeddedXml === comicXml)
    ) {
      return { cbzModified: false };
    }
    cbzModified = await appendOrReplaceZipEntry(
      download.filePath,
      "ComicInfo.xml",
      comicXml,
      signal,
    );
  }
  return { cbzModified };
}

/**
 * Writes a Komga/Kavita-compatible folder-level `series.json` sidecar inside `download.downloadPath`.
 */
export async function writeSeriesJsonSidecar(
  download: DownloadInfo,
  overwrite = false,
): Promise<void> {
  const target = resolve(download.downloadPath, "series.json");
  await withFolderSidecarLock(target, async () => {
    if (!overwrite && (await fileExistsAndNonEmpty(target))) return;
    const year = download.date && !isNaN(download.date.getTime())
      ? download.date.getUTCFullYear()
      : undefined;
    const payload = {
      metadata: {
        type: "comicSeries",
        publisher: download.publisher || "Humble Bundle",
        name: download.bundle || download.name,
        year,
        status: "Ended",
        description_formatted: `Humble Bundle collection: ${
          download.bundle || download.name
        }`,
      },
    };
    await writeFileAtomic(target, `${JSON.stringify(payload, null, 2)}\n`);
  });
}

/**
 * Writes `.url` bookmark sidecars for external-link-only items across bundles,
 * respecting CLI filters (`--bundle-key`, `--filter`, `--exclude`, `--publisher`, `--since`, `--before`).
 */
export async function writeExternalLinkSidecars(
  bundles: Bundle[],
  options: Options,
  progress?: MultiBarWrapper,
): Promise<number> {
  const filters = compileItemFilters(options);
  let count = 0;
  for (const b of bundles) {
    if (!filters.matchesBundleKey(b.gamekey)) continue;
    const bundleDate = new Date(b.created);
    if (!isNaN(bundleDate.getTime()) && !filters.matchesDate(bundleDate)) {
      continue;
    }
    const bundleDir = options.bundleFolders
      ? sanitizeFilename(b.product?.human_name || b.gamekey)
      : "";
    for (const sp of b.subproducts ?? []) {
      if (!filters.matchesPublisher(sp.payee?.human_name)) continue;
      if (
        !filters.matchesText(
          b.product?.human_name,
          b.product?.machine_name,
          sp.human_name,
          sp.machine_name,
        )
      ) {
        continue;
      }
      const hasDirectDownload = (sp.downloads ?? []).some((dl) =>
        (dl.download_struct ?? []).some((st) => Boolean(st.url?.web))
      );
      if (hasDirectDownload) continue;
      for (const dl of sp.downloads ?? []) {
        for (const st of dl.download_struct ?? []) {
          const cleanUrl = st.external_link?.replace(/[\r\n]+/g, "").trim();
          if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
            continue;
          }
          const productDir = options.productFolders
            ? sanitizeFilename(sp.human_name || sp.machine_name)
            : "";
          const baseTitle = sanitizeFilename(
            sp.human_name || sp.machine_name || "External Link",
          );
          const linkLabel = st.name && st.name !== sp.human_name
            ? ` (${sanitizeFilename(st.name)})`
            : "";
          const fileName = truncateUtf8Filename(`${baseTitle}${linkLabel}.url`);
          const targetPath = resolve(
            options.downloadFolder,
            bundleDir,
            productDir,
            fileName,
          );
          const content = `[InternetShortcut]\r\nURL=${cleanUrl}\r\n`;
          if (options.dryRun) {
            progressLog(
              progress,
              `[Dry Run] Would write external link: ${targetPath}`,
            );
          } else {
            await writeFileAtomic(targetPath, content);
          }
          count++;
        }
      }
    }
  }
  return count;
}

/**
 * Generates ComicBookLover XML `.cbl` reading lists (supported by Komga, Kavita, Mylar,
 * YACReader, and CDisplayEx) for each bundle containing comic books, ordered naturally by
 * parsed series name + volume/issue number.
 */
export async function writeReadingListsCbl(
  items: DownloadInfo[],
  options: Options,
  progress?: MultiBarWrapper,
): Promise<string[]> {
  const comicsByBundle = new Map<string, DownloadInfo[]>();
  for (const item of items) {
    if (!COMIC_EXT_RE.test(item.fileName)) continue;
    const bundleName = item.bundle || item.gameKey || "Humble Comics";
    let list = comicsByBundle.get(bundleName);
    if (!list) {
      list = [];
      comicsByBundle.set(bundleName, list);
    }
    list.push(item);
  }

  const written: string[] = [];
  for (const [bundleName, bundleItems] of comicsByBundle) {
    if (bundleItems.length === 0) continue;
    const sorted = [...bundleItems].sort((a, b) => {
      const pa = parseComicTitleInfo(a.name || a.fileName);
      const pb = parseComicTitleInfo(b.name || b.fileName);
      const sa = pa.series || a.name || a.fileName;
      const sb = pb.series || b.name || b.fileName;
      const cmpSeries = sa.localeCompare(sb, undefined, { numeric: true });
      if (cmpSeries !== 0) return cmpSeries;
      const na = Number(pa.number ?? pa.volume ?? "0");
      const nb = Number(pb.number ?? pb.volume ?? "0");
      if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) {
        return na - nb;
      }
      return (a.name || a.fileName).localeCompare(
        b.name || b.fileName,
        undefined,
        { numeric: true },
      );
    });

    const bookNodes = sorted.map((item) => {
      const rawTitle = item.name || item.fileName;
      const parsed = parseComicTitleInfo(rawTitle);
      const series = escapeXml(parsed.series || rawTitle);
      const numAttr = parsed.number
        ? ` Number="${escapeXml(parsed.number)}"`
        : "";
      const volAttr = parsed.volume
        ? ` Volume="${escapeXml(parsed.volume)}"`
        : "";
      const yearAttr = item.date && !isNaN(item.date.getTime())
        ? ` Year="${item.date.getUTCFullYear()}"`
        : "";
      return `    <Book Series="${series}"${numAttr}${volAttr}${yearAttr} />`;
    });

    const cblXml = `<?xml version="1.0" encoding="utf-8"?>
<ReadingList xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <Name>${escapeXml(bundleName)}</Name>
  <Books>
${bookNodes.join("\n")}
  </Books>
</ReadingList>
`;

    const safeFile = truncateUtf8Filename(
      `${sanitizeFilename(bundleName) || "reading-list"}.cbl`,
    );
    const outDir = options.bundleFolders
      ? resolve(options.downloadFolder, sanitizeFilename(bundleName))
      : resolve(options.downloadFolder, "reading-lists");
    const targetPath = resolve(outDir, safeFile);

    if (options.dryRun) {
      progressLog(
        progress,
        `[Dry Run] Would write reading list: ${targetPath} (${sorted.length} comics)`,
      );
    } else {
      await writeFileAtomic(targetPath, cblXml);
    }
    written.push(targetPath);
  }
  return written;
}
