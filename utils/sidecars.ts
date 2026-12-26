import { basename, extname, resolve } from "@std/path";
import { COVER_EXTENSIONS } from "./checksums.ts";
import {
  extractEmbeddedCoverFromArchive,
  readAudioEmbeddedTags,
  readEpubEmbeddedInfo,
  readPdfEmbeddedInfo,
} from "./embeddedMetadata.ts";
import { normalizeFsKey, writeFileAtomic } from "./fsStore.ts";
import { statFilesBatched } from "./fsWalk.ts";
import {
  replaceFileExtension,
  sanitizeFilename,
  stripFileExtension,
} from "./generic.ts";
import { MultiBarWrapper, progressLog } from "./progressWrapper.ts";
import { fetchWithRetry } from "./web.ts";
import { appendOrReplaceZipEntry } from "./zipReader.ts";
import { Bundle } from "../types/bundle.ts";
import { DownloadInfo, Options } from "../types/general.ts";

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
  for (const ext of COVER_EXTENSIONS) {
    const candidate = resolve(replaceFileExtension(filePath, ext));
    if (await fileExistsAndNonEmpty(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

const VALID_IMAGE_CONTENT_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
]);

const inFlightCovers = new Map<string, Promise<string | undefined>>();

/**
 * Downloads the item's cover image (`download.icon`) next to the target file if not already present,
 * falling back to single-open embedded EPUB/CBZ cover extraction when `icon` is missing or CDN fetch fails.
 */
export function downloadCoverArt(
  download: DownloadInfo,
  overwrite = false,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const stemKey = normalizeFsKey(stripFileExtension(download.filePath));
  const existingTask = inFlightCovers.get(stemKey);
  if (existingTask) return existingTask;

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
          if (
            !contentType ||
            VALID_IMAGE_CONTENT_TYPES.has(contentType)
          ) {
            const bytes = new Uint8Array(await res.arrayBuffer());
            if (bytes.byteLength > 0) {
              await writeFileAtomic(coverPath, bytes);
              return coverPath;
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

    // Fallback: extract embedded cover from EPUB or CBZ in a single ZIP open
    const embedded = await extractEmbeddedCoverFromArchive(download.filePath);
    if (embedded && embedded.bytes.byteLength > 0) {
      const target = resolve(
        replaceFileExtension(download.filePath, embedded.ext),
      );
      await writeFileAtomic(target, embedded.bytes);
      return target;
    }

    return undefined;
  })().finally(() => {
    if (inFlightCovers.get(stemKey) === task) {
      inFlightCovers.delete(stemKey);
    }
  });

  inFlightCovers.set(stemKey, task);
  return task;
}

const AUDIO_EXT_RE = /\.(mp3|flac|alac|wav|ogg|opus|m4a|m4b|aac|aiff?)$/i;
const VIDEO_EXT_RE = /\.(mp4|mkv|avi|mov|webm|m4v|mpg|mpeg|wmv|flv)$/i;
const COMIC_EXT_RE = /\.(cbz|cbr|cb7|cbt|cba)$/i;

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
    const present = items.filter((i) => {
      const st = statMap.get(resolve(i.filePath));
      return Boolean(st && st.isFile && st.size > 0);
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
      lines.push(`#EXTINF:-1,${item.name}`);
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
  /(?:vol(?:ume)?\.?\s*|book\s*|part\s*|#)(\d+(?:\.\d+)?)\b/i;

function buildSidecarMetadata(download: DownloadInfo) {
  const title = escapeXml(download.name || download.fileName);
  const series = escapeXml(download.bundle || "Humble Bundle");
  const publisher = download.publisher ? escapeXml(download.publisher) : "";
  const creator = publisher || "Humble Bundle";
  const dateStr = download.date && !isNaN(download.date.getTime())
    ? download.date.toISOString().split("T")[0]
    : "";
  const volMatch = (download.name || "").match(VOLUME_INDEX_RE);
  const seriesIndex = volMatch?.[1];
  const identifier = escapeXml(
    download.gameKey || download.machineName || download.fileName,
  );
  return {
    title,
    series,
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
 * publication date from embedded EPUB OPF / PDF Info & XMP metadata, and only links a
 * cover file if one actually exists on disk.
 */
export async function writeOpfSidecar(
  download: DownloadInfo,
  overwrite = true,
): Promise<void> {
  const opfPath = resolve(replaceFileExtension(download.filePath, ".opf"));
  if (!overwrite && (await fileExistsAndNonEmpty(opfPath))) return;

  const meta = buildSidecarMetadata(download);
  let creator = meta.creator;
  let publisher = meta.publisher;
  let dateStr = meta.dateStr;
  let isbnTag = "";
  let descTag = "";
  let langTag = "";

  const lower = download.filePath.toLowerCase();
  if (lower.endsWith(".epub")) {
    const epubInfo = await readEpubEmbeddedInfo(download.filePath);
    if (epubInfo?.creator) creator = escapeXml(epubInfo.creator);
    if (epubInfo?.publisher) publisher = escapeXml(epubInfo.publisher);
    if (epubInfo?.date) dateStr = epubInfo.date;
    if (epubInfo?.isbn) {
      isbnTag = `\n    <dc:identifier opf:scheme="ISBN">${
        escapeXml(epubInfo.isbn)
      }</dc:identifier>`;
    }
    if (epubInfo?.description) {
      descTag = `\n    <dc:description>${
        escapeXml(epubInfo.description)
      }</dc:description>`;
    }
    if (epubInfo?.language) {
      langTag = `\n    <dc:language>${
        escapeXml(epubInfo.language)
      }</dc:language>`;
    }
  } else if (lower.endsWith(".pdf")) {
    const pdfInfo = await readPdfEmbeddedInfo(download.filePath);
    if (pdfInfo?.author) creator = escapeXml(pdfInfo.author);
    if (pdfInfo?.date) dateStr = pdfInfo.date;
    if (pdfInfo?.description) {
      descTag = `\n    <dc:description>${
        escapeXml(pdfInfo.description)
      }</dc:description>`;
    }
  }

  const existingCover = await findExistingCoverSidecar(download.filePath);
  const coverTag = existingCover
    ? `\n    <meta name="cover" content="${
      escapeXml(basename(existingCover))
    }"/>`
    : "";
  const seriesIndexTag = meta.seriesIndex
    ? `\n    <meta name="calibre:series_index" content="${
      escapeXml(meta.seriesIndex)
    }"/>`
    : "";
  const resolvedPublisher = publisher || creator;
  const publisherTag = resolvedPublisher
    ? `\n    <dc:publisher>${resolvedPublisher}</dc:publisher>`
    : "";

  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uuid_id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf">
    <dc:identifier opf:scheme="HUMBLE" id="uuid_id">${meta.identifier}</dc:identifier>${isbnTag}
    <dc:title>${meta.title}</dc:title>
    <dc:creator opf:role="aut">${creator}</dc:creator>${publisherTag}${
    dateStr ? `\n    <dc:date>${escapeXml(dateStr)}</dc:date>` : ""
  }${descTag}${langTag}
    <dc:subject>${meta.series}</dc:subject>
    <meta name="calibre:series" content="${meta.series}"/>${seriesIndexTag}${coverTag}
  </metadata>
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
): Promise<void> {
  const isAudio = isAudioFile(download.fileName);
  const isVideo = VIDEO_EXT_RE.test(download.fileName);
  if (!isAudio && !isVideo) return;

  const meta = buildSidecarMetadata(download);
  const existingCover = await findExistingCoverSidecar(download.filePath);
  const thumbTag = existingCover
    ? `\n  <thumb>${escapeXml(basename(existingCover))}</thumb>`
    : "";

  if (isAudio) {
    const audioTags = await readAudioEmbeddedTags(download.filePath);
    const albumTitle = audioTags?.album
      ? escapeXml(audioTags.album)
      : meta.title;
    const artist = audioTags?.artist
      ? escapeXml(audioTags.artist)
      : meta.creator;
    const year = audioTags?.year
      ? escapeXml(audioTags.year)
      : meta.dateStr
      ? meta.dateStr.slice(0, 4)
      : "";
    const yearTag = year ? `\n  <year>${year}</year>` : "";

    const nfoXml = `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<album>
  <title>${albumTitle}</title>
  <artist>${artist}</artist>
  <albumartist>${artist}</albumartist>
  <label>${meta.publisher || meta.creator}</label>
  <tag>${meta.series}</tag>${yearTag}${thumbTag}
</album>
`;
    const trackNfoPath = resolve(
      replaceFileExtension(download.filePath, ".nfo"),
    );
    if (overwrite || !(await fileExistsAndNonEmpty(trackNfoPath))) {
      await writeFileAtomic(trackNfoPath, nfoXml);
    }
    const albumNfoPath = resolve(download.downloadPath, "album.nfo");
    if (overwrite || !(await fileExistsAndNonEmpty(albumNfoPath))) {
      await writeFileAtomic(albumNfoPath, nfoXml);
    }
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
    <name>${meta.series}</name>
  </set>${yearTag}${thumbTag}
</movie>
`;
  await writeFileAtomic(nfoPath, nfoXml);
}

/**
 * Builds ComicInfo.xml content for a comic archive download.
 */
export function buildComicInfoXml(download: DownloadInfo): string {
  const meta = buildSidecarMetadata(download);
  const numberTag = meta.seriesIndex
    ? `\n  <Number>${escapeXml(meta.seriesIndex)}</Number>`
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

  return `<?xml version="1.0" encoding="utf-8"?>
<ComicInfo xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <Title>${meta.title}</Title>
  <Series>${meta.series}</Series>${numberTag}
  <Publisher>${meta.publisher || meta.creator}</Publisher>${dateTags}${webTag}
  <Notes>Humble Bundle (${meta.identifier})</Notes>
</ComicInfo>
`;
}

/**
 * Writes an external `<fileStem>.xml` ComicInfo sidecar alongside comic archives
 * (`.cbz`, `.cbr`, `.cb7`, `.cbt`, `.cba`), and when `embedInCbz` is true, also
 * embeds `ComicInfo.xml` directly inside `.cbz` archives in pure Deno (no recompression).
 */
export async function writeComicInfoSidecar(
  download: DownloadInfo,
  overwrite = true,
  embedInCbz = false,
): Promise<void> {
  if (!COMIC_EXT_RE.test(download.fileName)) return;
  const comicXml = buildComicInfoXml(download);

  const xmlPath = resolve(replaceFileExtension(download.filePath, ".xml"));
  if (overwrite || !(await fileExistsAndNonEmpty(xmlPath))) {
    await writeFileAtomic(xmlPath, comicXml);
  }

  if (embedInCbz && download.filePath.toLowerCase().endsWith(".cbz")) {
    await appendOrReplaceZipEntry(download.filePath, "ComicInfo.xml", comicXml);
  }
}

/**
 * Writes a Komga/Kavita-compatible folder-level `series.json` sidecar inside `download.downloadPath`.
 */
export async function writeSeriesJsonSidecar(
  download: DownloadInfo,
  overwrite = false,
): Promise<void> {
  const target = resolve(download.downloadPath, "series.json");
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
}

/**
 * Writes `.url` bookmark sidecars for external-link-only items across bundles.
 */
export async function writeExternalLinkSidecars(
  bundles: Bundle[],
  options: Options,
  progress?: MultiBarWrapper,
): Promise<number> {
  let count = 0;
  for (const b of bundles) {
    const bundleDir = options.bundleFolders
      ? sanitizeFilename(b.product?.human_name || b.gamekey)
      : "";
    for (const sp of b.subproducts ?? []) {
      const hasDirectDownload = (sp.downloads ?? []).some((dl) =>
        (dl.download_struct ?? []).some((st) => Boolean(st.url?.web))
      );
      if (hasDirectDownload) continue;
      for (const dl of sp.downloads ?? []) {
        for (const st of dl.download_struct ?? []) {
          if (!st.external_link || !/^https?:\/\//i.test(st.external_link)) {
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
          const fileName = `${baseTitle}${linkLabel}.url`;
          const targetPath = resolve(
            options.downloadFolder,
            bundleDir,
            productDir,
            fileName,
          );
          const content = `[InternetShortcut]\r\nURL=${st.external_link}\r\n`;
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
