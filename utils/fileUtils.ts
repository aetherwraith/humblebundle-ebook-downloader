import { cyan, green, red, yellow } from "@std/fmt/colors";
import { format } from "@std/fmt/bytes";
import { walk, WalkEntry } from "@std/fs/walk";
import { basename, dirname, extname, relative, resolve } from "@std/path";
import { normalize as posixNormalize } from "@std/path/posix/normalize";
import {
  extractArchive,
  extractArchiveDetailed,
  getExtractedDirPath,
  isExtractableArchive,
} from "./archives.ts";
import {
  COVER_EXTENSIONS,
  getChecksumCacheKey,
  isHashVerified,
} from "./checksums.ts";
import { logFileName } from "./constants.ts";
import {
  ensureDirCached,
  forgetEnsuredDir,
  getRawChecksumCache,
  isChecksumCacheDirty,
  loadChecksumCache,
  markChecksumCacheClean,
  readJsonFile,
  writeJsonFile,
  writeJsonFileSync,
} from "./fsStore.ts";
import {
  compileItemFilters,
  isMigratedPlatformKey,
  replaceFileExtension,
  safeDecodeURIComponent,
  sanitizeFilename,
  stripFileExtension,
} from "./generic.ts";
import { MultiBarWrapper, progressLog } from "./progressWrapper.ts";
import { fetchWithRetry } from "./web.ts";
import { listZipEntries, readZipEntry } from "./zipReader.ts";

import { DownloadInfo, Options, Totals } from "../types/general.ts";
import { Bundle, Checksums } from "../types/bundle.ts";

export {
  ensureDirCached,
  extractArchive,
  extractArchiveDetailed,
  getExtractedDirPath,
  getRawChecksumCache,
  isChecksumCacheDirty,
  isExtractableArchive,
  loadChecksumCache,
  markChecksumCacheClean,
  readJsonFile,
  writeJsonFile,
  writeJsonFileSync,
};

/**
 * Async generator yielding all existing non-JSON and non-log files in the download folder.
 *
 * @param options Runtime options containing downloadFolder
 * @param includePartFiles Whether to include temporary .part files (true for clean(), false for checksums)
 */
const SKIP_FILE_EXT_RE = /\.(?:json|log|tmp)$/i;
const SKIP_FILE_WITH_PART_EXT_RE = /\.(?:json|log|tmp|part)$/i;

export async function* walkExistingFiles(
  options: Options,
  includePartFiles = false,
  skipDirPaths?: ReadonlySet<string>,
): AsyncGenerator<WalkEntry> {
  const extSkipRe = includePartFiles
    ? SKIP_FILE_EXT_RE
    : SKIP_FILE_WITH_PART_EXT_RE;
  const rootDir = resolve(options.downloadFolder);

  async function* walkDir(dir: string): AsyncGenerator<WalkEntry> {
    let entries: AsyncIterable<Deno.DirEntry>;
    try {
      entries = Deno.readDir(dir);
    } catch {
      return;
    }
    for await (const entry of entries) {
      if (entry.isSymlink) continue;
      const fullPath = resolve(dir, entry.name);
      if (entry.isDirectory) {
        if (entry.name.toLowerCase() === ".trash") continue;
        if (skipDirPaths && skipDirPaths.has(fullPath.toLowerCase())) {
          continue;
        }
        yield* walkDir(fullPath);
      } else if (entry.isFile) {
        if (extSkipRe.test(entry.name)) continue;
        yield {
          path: fullPath,
          name: entry.name,
          isFile: true,
          isDirectory: false,
          isSymlink: false,
        };
      }
    }
  }

  yield* walkDir(rootDir);
}

function buildAllowedCleanPaths(
  filteredBundles: DownloadInfo[],
  options: Options,
  activePartFiles?: ReadonlySet<string>,
): { allowedPaths: Set<string>; extractedDirs: Set<string> } {
  const allowedPaths = new Set<string>();
  const extractedDirs = new Set<string>();
  allowedPaths.add(resolve(options.downloadFolder, logFileName).toLowerCase());
  allowedPaths.add(
    resolve(options.downloadFolder, "catalog.csv").toLowerCase(),
  );
  if (options.logFile) {
    allowedPaths.add(resolve(options.logFile).toLowerCase());
  }
  if (activePartFiles) {
    for (const part of activePartFiles) {
      allowedPaths.add(resolve(part).toLowerCase());
    }
  }
  for (const d of filteredBundles) {
    allowedPaths.add(resolve(d.filePath).toLowerCase());
    // Protect existing .opf/.nfo metadata and cover art sidecars alongside valid library items
    // (including when Humble's migrated API omits `icon` or when sidecar flags aren't re-passed)
    allowedPaths.add(
      resolve(replaceFileExtension(d.filePath, ".opf")).toLowerCase(),
    );
    allowedPaths.add(
      resolve(replaceFileExtension(d.filePath, ".nfo")).toLowerCase(),
    );
    allowedPaths.add(
      resolve(replaceFileExtension(d.filePath, ".xml")).toLowerCase(),
    );
    for (const ext of COVER_EXTENSIONS) {
      allowedPaths.add(
        resolve(replaceFileExtension(d.filePath, ext)).toLowerCase(),
      );
    }
    if (isAudioFile(d.fileName)) {
      allowedPaths.add(
        getPlaylistPathForFolder(d.downloadPath).toLowerCase(),
      );
    }
    if (options.extract && isExtractableArchive(d.filePath)) {
      extractedDirs.add(getExtractedDirPath(d.filePath).toLowerCase());
    }
  }
  return { allowedPaths, extractedDirs };
}

function isPathAllowedForClean(
  filePath: string,
  allowedPaths: ReadonlySet<string>,
  extractedDirs: ReadonlySet<string>,
): boolean {
  const lowerPath = resolve(filePath).toLowerCase();
  if (allowedPaths.has(lowerPath)) return true;
  if (lowerPath.endsWith(".url")) return true;
  if (extractedDirs.size === 0) return false;
  let dir = dirname(lowerPath);
  while (true) {
    if (extractedDirs.has(dir)) return true;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

/**
 * Cleans the download folder and checksum cache by deleting extraneous files
 * that are no longer part of the filtered downloads list.
 *
 * @param filteredBundles List of valid downloads
 * @param checksums Checksum cache dictionary
 * @param options Runtime options
 * @param totals Statistics tracker
 * @param progress Optional MultiBarWrapper logger
 * @param activePartFiles Optional set of currently active .part file paths to protect
 */
export async function clean(
  filteredBundles: DownloadInfo[],
  checksums: Record<string, Checksums>,
  options: Options,
  totals: Totals,
  progress?: MultiBarWrapper,
  activePartFiles?: ReadonlySet<string>,
): Promise<void> {
  const debugLog = (msg: string) => {
    if (progress) {
      progress.debug(msg);
    } else if (options.verbose) {
      console.log(msg);
    }
  };
  const infoLog = (msg: string) => {
    if (progress) {
      progress.log(msg);
    } else {
      console.log(msg);
    }
  };

  if (compileItemFilters(options).hasSubsetFilter) {
    debugLog(
      "Skipping cleanup of existing files because a subset filter (--bundle-key, --filter, --exclude, --since, --before, --max-size, or --min-size) is active.",
    );
    return;
  }

  debugLog("Removing extra files...");

  // Create a Set of allowed file paths for O(1) lookup
  const { allowedPaths, extractedDirs } = buildAllowedCleanPaths(
    filteredBundles,
    options,
    activePartFiles,
  );
  const rootFolder = resolve(options.downloadFolder);
  const trashRoot = resolve(rootFolder, ".trash");

  const extraFiles: string[] = [];
  for await (const file of walkExistingFiles(options, true, extractedDirs)) {
    if (!isPathAllowedForClean(file.path, allowedPaths, extractedDirs)) {
      extraFiles.push(file.path);
    }
  }

  const CLEAN_BATCH_SIZE = 16;
  for (let i = 0; i < extraFiles.length; i += CLEAN_BATCH_SIZE) {
    const batch = extraFiles.slice(i, i + CLEAN_BATCH_SIZE);
    await Promise.all(
      batch.map(async (filePath) => {
        if (options.dryRun) {
          totals.removedFiles += 1;
          infoLog(
            options.backupReplaced
              ? `[Dry Run] Would move extra file to .trash: ${filePath}`
              : `[Dry Run] Would delete extra file: ${filePath}`,
          );
        } else if (options.backupReplaced) {
          debugLog(`Backing up extra file to .trash: ${filePath}`);
          const rel = relative(rootFolder, resolve(filePath));
          const trashTarget = resolve(trashRoot, rel);
          try {
            await ensureDirCached(dirname(trashTarget));
            await Deno.rename(filePath, trashTarget);
            const now = new Date();
            await Deno.utime(trashTarget, now, now).catch(() => {});
            totals.removedFiles += 1;
          } catch {
            // Fallback to copy + remove across filesystems
            try {
              await Deno.copyFile(filePath, trashTarget);
              await Deno.remove(filePath);
              const now = new Date();
              await Deno.utime(trashTarget, now, now).catch(() => {});
              totals.removedFiles += 1;
            } catch {
              // Ignore errors backing up file
            }
          }
        } else {
          debugLog(`Deleting extra file: ${filePath}`);
          try {
            await Deno.remove(filePath);
            totals.removedFiles += 1;
          } catch {
            // Ignore errors deleting file
          }
        }
      }),
    );
  }

  debugLog("Removing stale checksums from cache...");

  // Create a Set of allowed cache keys (both relative path and fileName) for O(1) lookup
  const allowedCacheKeys = new Set<string>();
  for (const d of filteredBundles) {
    allowedCacheKeys.add(d.fileName.toLowerCase());
    allowedCacheKeys.add(
      getChecksumCacheKey(
        d.filePath,
        d.fileName,
        options.downloadFolder,
      ).toLowerCase(),
    );
  }

  for (const key of Object.keys(checksums)) {
    if (!allowedCacheKeys.has(key.toLowerCase())) {
      debugLog(`Removing checksum from cache: ${key}`);
      totals.removedChecksums += 1;
      if (!options.dryRun) {
        delete checksums[key];
      }
    }
  }
}

/**
 * Recursively removes empty subfolders within a directory, traversing sibling
 * subdirectories concurrently.
 *
 * @param folder Root folder path to clean
 * @param isRoot Whether this is the top-level download folder (default true; prevents deleting the root itself)
 */
export async function deleteEmptyFolders(
  folder: string,
  isRoot = true,
): Promise<void> {
  try {
    const subDirs: string[] = [];
    for await (const entry of Deno.readDir(folder)) {
      if (entry.isDirectory && entry.name.toLowerCase() !== ".trash") {
        subDirs.push(resolve(folder, entry.name));
      }
    }
    if (subDirs.length > 0) {
      const CONCURRENCY = 16;
      for (let i = 0; i < subDirs.length; i += CONCURRENCY) {
        await Promise.all(
          subDirs.slice(i, i + CONCURRENCY).map((d) =>
            deleteEmptyFolders(d, false)
          ),
        );
      }
    }

    // Try to remove directory if not root. Deno.remove throws if not empty.
    if (!isRoot) {
      await Deno.remove(folder);
      forgetEnsuredDir(folder);
    }
  } catch (_err) {
    // Suppress expected errors when directory is not empty
  }
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Resolves the local file path where a download's cover image sidecar should be saved.
 */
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

const inFlightCovers = new Map<string, Promise<string | undefined>>();

/**
 * Downloads the item's cover image (`download.icon`) next to the target file if not already present.
 * Deduplicates concurrent requests for the same cover sidecar path.
 */
async function runUnzipPipe(
  epubPath: string,
  entryPath: string,
): Promise<Uint8Array | undefined> {
  // Pure-Deno ZIP reader first (no subprocess, cross-platform)
  const nativeBytes = await readZipEntry(epubPath, entryPath);
  if (nativeBytes && nativeBytes.byteLength > 0) {
    return nativeBytes;
  }
  try {
    const { success, stdout } = await new Deno.Command("unzip", {
      args: ["-p", epubPath, entryPath],
      stdout: "piped",
      stderr: "null",
    }).output();
    return success && stdout.byteLength > 0 ? stdout : undefined;
  } catch {
    return undefined;
  }
}

function decodeXmlEntities(str: string): string {
  const unwrapped = str.trim().replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1");
  return unwrapped
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _;
    })
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

interface EpubEmbeddedInfo {
  creator?: string;
  publisher?: string;
  coverEntryPath?: string;
  coverExt?: string;
}

const epubInfoCache = new Map<string, Promise<EpubEmbeddedInfo | undefined>>();

function readEpubEmbeddedInfo(
  epubPath: string,
): Promise<EpubEmbeddedInfo | undefined> {
  if (!epubPath.toLowerCase().endsWith(".epub")) {
    return Promise.resolve(undefined);
  }
  const cacheKey = resolve(epubPath).toLowerCase();
  const cached = epubInfoCache.get(cacheKey);
  if (cached) return cached;

  const promise = (async (): Promise<EpubEmbeddedInfo | undefined> => {
    const containerBytes = await runUnzipPipe(
      epubPath,
      "META-INF/container.xml",
    );
    if (!containerBytes) return undefined;
    const containerXml = new TextDecoder().decode(containerBytes);
    const rootPathMatch = containerXml.match(/full-path=["']([^"']+)["']/i);
    const opfEntryPath = rootPathMatch?.[1];
    if (!opfEntryPath) return undefined;

    const opfBytes = await runUnzipPipe(epubPath, opfEntryPath);
    if (!opfBytes) return undefined;
    const opfXml = new TextDecoder().decode(opfBytes);

    const creatorMatch = opfXml.match(
      /<dc:creator\b[^>]*>([\s\S]*?)<\/dc:creator>/i,
    );
    const publisherMatch = opfXml.match(
      /<dc:publisher\b[^>]*>([\s\S]*?)<\/dc:publisher>/i,
    );

    let coverHref: string | undefined;
    const metaCoverMatch = opfXml.match(
      /<meta\b[^>]*name=["']cover["'][^>]*content=["']([^"']+)["'][^>]*\/?>/i,
    ) ??
      opfXml.match(
        /<meta\b[^>]*content=["']([^"']+)["'][^>]*name=["']cover["'][^>]*\/?>/i,
      );
    if (metaCoverMatch?.[1]) {
      const coverId = metaCoverMatch[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const itemById = opfXml.match(
        new RegExp(
          `<item\\b[^>]*id=["']${coverId}["'][^>]*href=["']([^"']+)["']`,
          "i",
        ),
      ) ??
        opfXml.match(
          new RegExp(
            `<item\\b[^>]*href=["']([^"']+)["'][^>]*id=["']${coverId}["']`,
            "i",
          ),
        );
      coverHref = itemById?.[1];
    }
    if (!coverHref) {
      const propMatch = opfXml.match(
        /<item\b[^>]*properties=["'][^"']*cover-image[^"']*["'][^>]*href=["']([^"']+)["']/i,
      ) ??
        opfXml.match(
          /<item\b[^>]*href=["']([^"']+)["'][^>]*properties=["'][^"']*cover-image[^"']*["']/i,
        );
      coverHref = propMatch?.[1];
    }

    let coverEntryPath: string | undefined;
    let coverExt: string | undefined;
    if (coverHref) {
      const cleanHref = safeDecodeURIComponent(
        coverHref.split("#")[0].split("?")[0],
      );
      const parsedExt = extname(cleanHref).toLowerCase();
      if (COVER_EXTENSIONS.includes(parsedExt)) {
        const slashIdx = opfEntryPath.lastIndexOf("/");
        const opfDir = slashIdx === -1
          ? ""
          : opfEntryPath.slice(0, slashIdx + 1);
        const normalized = posixNormalize(`${opfDir}${cleanHref}`).replace(
          /^\/+/,
          "",
        );
        if (!normalized.startsWith("../")) {
          coverEntryPath = normalized;
          coverExt = parsedExt;
        }
      }
    }

    return {
      creator: creatorMatch?.[1]
        ? decodeXmlEntities(creatorMatch[1])
        : undefined,
      publisher: publisherMatch?.[1]
        ? decodeXmlEntities(publisherMatch[1])
        : undefined,
      coverEntryPath,
      coverExt,
    };
  })();

  epubInfoCache.set(cacheKey, promise);
  return promise;
}

function unescapePdfString(raw: string): string {
  if (raw.startsWith("\xfe\xff")) {
    // UTF-16BE encoded PDF text string
    const bytes = new Uint8Array(Math.max(0, raw.length - 2));
    for (let i = 2; i < raw.length; i++) {
      bytes[i - 2] = raw.charCodeAt(i) & 0xff;
    }
    try {
      return new TextDecoder("utf-16be").decode(bytes).replace(/\0/g, "")
        .trim();
    } catch {
      // Fall back to ASCII/Latin1 unescaping below
    }
  }
  return raw
    .replace(/\\([()\\])/g, "$1")
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .trim();
}

async function readPdfEmbeddedAuthor(
  pdfPath: string,
): Promise<string | undefined> {
  if (!pdfPath.toLowerCase().endsWith(".pdf")) return undefined;
  try {
    const f = await Deno.open(pdfPath, { read: true });
    try {
      const st = await f.stat();
      const readSlice = async (offset: number, length: number) => {
        await f.seek(offset, Deno.SeekMode.Start);
        const buf = new Uint8Array(length);
        let total = 0;
        while (total < length) {
          const n = await f.read(buf.subarray(total));
          if (n === null) break;
          total += n;
        }
        return new TextDecoder("latin1").decode(buf.subarray(0, total));
      };

      const chunkSize = Math.min(st.size, 65536);
      const chunks = [await readSlice(0, chunkSize)];
      if (st.size > 65536) {
        chunks.push(await readSlice(Math.max(0, st.size - 65536), 65536));
      }

      for (const text of chunks) {
        const m = text.match(/\/Author\s*\(((?:\\.|[^()\\]){1,240})\)/);
        if (m?.[1]) {
          const author = unescapePdfString(m[1]);
          if (author) return author;
        }
      }
      return undefined;
    } finally {
      f.close();
    }
  } catch {
    return undefined;
  }
}

async function listArchiveFirstCoverEntry(
  cbzPath: string,
): Promise<{ entryPath: string; ext: string } | undefined> {
  const selectFirstCover = (rawEntries: string[]) => {
    const entries = rawEntries
      .map((l) => l.trim())
      .filter((l) => l && !l.endsWith("/") && !l.startsWith("__MACOSX/"))
      .filter((l) => COVER_EXTENSIONS.includes(extname(l).toLowerCase()))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (entries.length === 0) return undefined;
    return { entryPath: entries[0], ext: extname(entries[0]).toLowerCase() };
  };

  // Pure-Deno ZIP Central Directory listing first (no subprocess)
  const nativeEntries = await listZipEntries(cbzPath);
  if (nativeEntries) {
    return selectFirstCover(nativeEntries);
  }
  try {
    const { success, stdout } = await new Deno.Command("unzip", {
      args: ["-Z1", cbzPath],
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!success) return undefined;
    return selectFirstCover(new TextDecoder().decode(stdout).split(/\r?\n/));
  } catch {
    return undefined;
  }
}

export function downloadCoverArt(
  download: DownloadInfo,
  overwrite = false,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!download.icon) {
    const lowerPath = download.filePath.toLowerCase();
    const isEpub = lowerPath.endsWith(".epub");
    const isCbz = lowerPath.endsWith(".cbz");
    if (!isEpub && !isCbz) {
      return Promise.resolve(undefined);
    }
    const dedupKey = `embedded:${stripFileExtension(lowerPath)}`;
    const existing = inFlightCovers.get(dedupKey);
    if (existing) return existing;

    const task = (async (): Promise<string | undefined> => {
      if (signal?.aborted) return undefined;
      // Fast path on incremental runs: check existing cover sidecars on disk before reading the archive
      if (!overwrite) {
        for (const ext of COVER_EXTENSIONS) {
          const existingCover = resolve(
            replaceFileExtension(download.filePath, ext),
          );
          if (await fileExistsAndNonEmpty(existingCover)) {
            return existingCover;
          }
        }
      }
      let entryPath: string | undefined;
      let coverExt: string | undefined;
      if (isEpub) {
        const epubInfo = await readEpubEmbeddedInfo(download.filePath);
        entryPath = epubInfo?.coverEntryPath;
        coverExt = epubInfo?.coverExt;
      } else {
        const cbzCover = await listArchiveFirstCoverEntry(download.filePath);
        entryPath = cbzCover?.entryPath;
        coverExt = cbzCover?.ext;
      }
      if (!entryPath || !coverExt) return undefined;

      const coverPath = resolve(
        replaceFileExtension(download.filePath, coverExt),
      );
      if (!overwrite && (await fileExistsAndNonEmpty(coverPath))) {
        return coverPath;
      }
      const imgBytes = await runUnzipPipe(download.filePath, entryPath);
      if (!imgBytes || signal?.aborted) return undefined;
      await ensureDirCached(download.downloadPath);
      const tmpPath = `${coverPath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
      try {
        await Deno.writeFile(tmpPath, imgBytes);
        await Deno.rename(tmpPath, coverPath);
        return coverPath;
      } catch (err) {
        await Deno.remove(tmpPath).catch(() => {});
        throw err;
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        inFlightCovers.delete(dedupKey);
      });

    inFlightCovers.set(dedupKey, task);
    return task;
  }
  const coverPath = getCoverSidecarPath(download);
  if (!coverPath) return Promise.resolve(undefined);

  const key = coverPath.toLowerCase();
  const existingPromise = inFlightCovers.get(key);
  if (existingPromise) return existingPromise;

  const task = (async (): Promise<string | undefined> => {
    if (!overwrite) {
      try {
        const stat = await Deno.stat(coverPath);
        if (stat.isFile && stat.size > 0) return coverPath;
      } catch {
        // Does not exist yet
      }
    }

    const tmpPath = `${coverPath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    let outFile: Deno.FsFile | undefined;
    try {
      const resp = await fetchWithRetry(download.icon!, { signal });
      if (!resp.ok || !resp.body) {
        await resp.body?.cancel().catch(() => {});
        return undefined;
      }
      await ensureDirCached(download.downloadPath);
      outFile = await Deno.open(tmpPath, {
        write: true,
        create: true,
        truncate: true,
      });
      await resp.body.pipeTo(outFile.writable);
      outFile = undefined;
      await Deno.rename(tmpPath, coverPath);
      return coverPath;
    } catch {
      if (outFile) {
        try {
          outFile.close();
        } catch {
          // Already closed
        }
      }
      await Deno.remove(tmpPath).catch(() => {});
      return undefined;
    } finally {
      inFlightCovers.delete(key);
    }
  })();

  inFlightCovers.set(key, task);
  return task;
}

const AUDIO_EXT_RE = /\.(mp3|flac|alac|ogg|wav|aiff?|m4a|m4b|aac|opus)$/i;
const VIDEO_EXT_RE = /\.(mp4|mkv|webm|mov|avi|m4v)$/i;
const AUDIO_STRUCT_RE = /\b(flac|alac|wav|aiff|ogg|opus|aac|mp3|audio)\b/i;

/**
 * Checks if a filename has a supported audio extension.
 */
export function isAudioFile(fileName: string): boolean {
  return AUDIO_EXT_RE.test(fileName);
}

/**
 * Checks if a filename has a supported video extension.
 */
export function isVideoFile(fileName: string): boolean {
  return VIDEO_EXT_RE.test(fileName);
}

/**
 * Returns the path for the `.m3u8` playlist inside an audio download directory.
 */
export function getPlaylistPathForFolder(downloadPath: string): string {
  const folderName = sanitizeFilename(basename(resolve(downloadPath))) ||
    "playlist";
  return resolve(downloadPath, `${folderName}.m3u8`);
}

/**
 * Generates `.m3u8` playlists for each folder containing audio tracks in `filteredBundles`.
 */
export async function generateAudioPlaylists(
  filteredBundles: DownloadInfo[],
  dryRun = false,
): Promise<string[]> {
  const byFolder = new Map<string, DownloadInfo[]>();
  for (const item of filteredBundles) {
    if (!isAudioFile(item.fileName)) continue;
    const folder = resolve(item.downloadPath);
    const list = byFolder.get(folder) ?? [];
    list.push(item);
    byFolder.set(folder, list);
  }

  const createdPlaylists: string[] = [];
  const tasks: Array<() => Promise<void>> = [];
  for (const [folder, items] of byFolder.entries()) {
    items.sort((a, b) =>
      a.fileName.localeCompare(b.fileName, undefined, {
        numeric: true,
        sensitivity: "base",
      })
    );
    const playlistPath = getPlaylistPathForFolder(folder);
    const lines = ["#EXTM3U"];
    let includedTracks = 0;
    for (const track of items) {
      if (!dryRun && !(await fileExistsAndNonEmpty(track.filePath))) {
        continue;
      }
      const displayTitle = stripFileExtension(track.fileName);
      lines.push(`#EXTINF:-1,${track.name} - ${displayTitle}`);
      lines.push(track.fileName);
      includedTracks++;
    }
    if (includedTracks === 0) continue;
    createdPlaylists.push(playlistPath);
    if (!dryRun) {
      const content = `${lines.join("\n")}\n`;
      tasks.push(async () => {
        await ensureDirCached(folder);
        await Deno.writeTextFile(playlistPath, content);
      });
    }
  }
  const WRITE_BATCH = 16;
  for (let i = 0; i < tasks.length; i += WRITE_BATCH) {
    await Promise.all(tasks.slice(i, i + WRITE_BATCH).map((fn) => fn()));
  }
  return createdPlaylists;
}

async function fileExistsAndNonEmpty(filePath: string): Promise<boolean> {
  try {
    const stat = await Deno.stat(filePath);
    return stat.isFile && stat.size > 0;
  } catch {
    return false;
  }
}

const SERIES_INDEX_RE =
  /\b(?:vol(?:ume)?|book|part|issue|#)\s*\.?\s*(\d+(?:\.\d+)?)\b/i;

function buildSidecarMetadata(download: DownloadInfo) {
  const isoDate = isNaN(download.date.getTime())
    ? "1970-01-01"
    : download.date.toISOString().split("T")[0];
  const coverPath = getCoverSidecarPath(download);
  const seriesMatch = download.name.match(SERIES_INDEX_RE);
  return {
    title: escapeXml(download.name),
    creator: escapeXml(download.publisher ?? "Humble Bundle"),
    series: escapeXml(download.bundle),
    dateStr: isoDate,
    year: escapeXml(isoDate.slice(0, 4)),
    identifier: escapeXml(`${download.gameKey}:${download.machineName}`),
    format: escapeXml(
      download.structName || extname(download.fileName).replace(/^\./, ""),
    ),
    seriesIndex: seriesMatch?.[1],
    coverFileName: coverPath ? escapeXml(basename(coverPath)) : undefined,
  };
}

/**
 * Generates a Calibre/Komga/Kavita compatible OPF XML sidecar file alongside an ebook.
 * Skips writing if `overwrite` is false and the `.opf` file already exists on disk.
 */
export async function writeOpfSidecar(
  download: DownloadInfo,
  overwrite = true,
): Promise<void> {
  const opfPath = resolve(replaceFileExtension(download.filePath, ".opf"));
  if (!overwrite && (await fileExistsAndNonEmpty(opfPath))) return;

  const meta = buildSidecarMetadata(download);
  let creator = meta.creator;
  let publisher = meta.creator;
  let coverFileName = meta.coverFileName;

  const epubInfo = await readEpubEmbeddedInfo(download.filePath);
  if (epubInfo?.creator) {
    creator = escapeXml(epubInfo.creator);
  } else if (download.filePath.toLowerCase().endsWith(".pdf")) {
    const pdfAuthor = await readPdfEmbeddedAuthor(download.filePath);
    if (pdfAuthor) {
      creator = escapeXml(pdfAuthor);
    }
  }

  if (!download.publisher) {
    if (epubInfo?.publisher) {
      publisher = escapeXml(epubInfo.publisher);
    } else if (creator !== meta.creator) {
      publisher = creator;
    }
  }

  if (!coverFileName && epubInfo?.coverExt) {
    coverFileName = escapeXml(
      basename(replaceFileExtension(download.filePath, epubInfo.coverExt)),
    );
  } else if (!coverFileName) {
    for (const ext of COVER_EXTENSIONS) {
      const candidate = resolve(replaceFileExtension(download.filePath, ext));
      if (await fileExistsAndNonEmpty(candidate)) {
        coverFileName = escapeXml(basename(candidate));
        break;
      }
    }
  }

  const coverTag = coverFileName
    ? `\n    <meta name="cover" content="${coverFileName}"/>`
    : "";
  const seriesIndexTag = meta.seriesIndex
    ? `\n    <meta name="calibre:series_index" content="${meta.seriesIndex}"/>`
    : "";

  const opfXml = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="hb_id" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf">
    <dc:title>${meta.title}</dc:title>
    <dc:creator opf:role="aut">${creator}</dc:creator>
    <dc:publisher>${publisher}</dc:publisher>
    <dc:date>${meta.dateStr}</dc:date>
    <dc:format>${meta.format}</dc:format>
    <dc:identifier id="hb_id">${meta.identifier}</dc:identifier>
    <meta name="calibre:series" content="${meta.series}"/>${seriesIndexTag}${coverTag}
  </metadata>
</package>
`;
  await ensureDirCached(download.downloadPath);
  await Deno.writeTextFile(opfPath, opfXml);
}

/**
 * Generates a Kodi/Jellyfin/Plex-compatible `.nfo` XML sidecar alongside an audio or video item.
 * Emits `<album>` metadata for audio items and `<movie>` metadata for video items.
 */
export async function writeNfoSidecar(
  download: DownloadInfo,
  overwrite = true,
): Promise<void> {
  const isAudio = isAudioFile(download.fileName) ||
    (!isVideoFile(download.fileName) &&
      AUDIO_STRUCT_RE.test(download.structName));
  const isVideo = isVideoFile(download.fileName);
  if (!isAudio && !isVideo) return;

  const nfoPath = resolve(replaceFileExtension(download.filePath, ".nfo"));
  if (!overwrite && (await fileExistsAndNonEmpty(nfoPath))) return;

  const meta = buildSidecarMetadata(download);
  const thumbTag = meta.coverFileName
    ? `\n  <thumb>${meta.coverFileName}</thumb>`
    : "";

  const nfoXml = isAudio
    ? `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<album>
  <title>${meta.title}</title>
  <artist>${meta.creator}</artist>
  <label>${meta.creator}</label>
  <releasedate>${meta.dateStr}</releasedate>
  <year>${meta.year}</year>
  <uniqueid type="humble">${meta.identifier}</uniqueid>${thumbTag}
</album>
`
    : `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<movie>
  <title>${meta.title}</title>
  <set>
    <name>${meta.series}</name>
  </set>
  <studio>${meta.creator}</studio>
  <premiered>${meta.dateStr}</premiered>
  <year>${meta.year}</year>
  <uniqueid type="humble">${meta.identifier}</uniqueid>${thumbTag}
</movie>
`;

  await ensureDirCached(download.downloadPath);
  await Deno.writeTextFile(nfoPath, nfoXml);
}

const COMIC_EXT_RE = /\.(cbz|cbr|cb7|cbt|cba)$/i;

/**
 * Generates a Komga/Kavita/Mylar-compatible ComicInfo XML sidecar (`<stem>.xml`)
 * alongside `.cbz`/`.cbr`/`.cb7`/`.cbt`/`.cba` comic downloads.
 */
export async function writeComicInfoSidecar(
  download: DownloadInfo,
  overwrite = true,
): Promise<void> {
  if (!COMIC_EXT_RE.test(download.fileName)) return;
  const xmlPath = resolve(replaceFileExtension(download.filePath, ".xml"));
  if (!overwrite && (await fileExistsAndNonEmpty(xmlPath))) return;

  const meta = buildSidecarMetadata(download);
  const isoParts = meta.dateStr.split("-");
  const year = isoParts[0] ?? "";
  const month = isoParts[1] ? String(Number(isoParts[1])) : "";
  const day = isoParts[2] ? String(Number(isoParts[2])) : "";
  const numberTag = meta.seriesIndex
    ? `\n  <Number>${escapeXml(meta.seriesIndex)}</Number>`
    : "";

  const comicXml = `<?xml version="1.0" encoding="utf-8"?>
<ComicInfo xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <Title>${meta.title}</Title>
  <Series>${meta.series}</Series>${numberTag}
  <Publisher>${meta.creator}</Publisher>
  <Year>${escapeXml(year)}</Year>
  <Month>${escapeXml(month)}</Month>
  <Day>${escapeXml(day)}</Day>
  <Notes>Humble Bundle (${meta.identifier})</Notes>
</ComicInfo>
`;
  await ensureDirCached(download.downloadPath);
  await Deno.writeTextFile(xmlPath, comicXml);
}

/**
 * Prunes files from `<downloadFolder>/.trash/` (all files if `maxAgeDays` is omitted,
 * or files older than `maxAgeDays` days) and removes empty subdirectories inside `.trash/`,
 * plus stale `.part` files across `downloadFolder`.
 */
export async function pruneTrash(
  downloadFolder: string,
  maxAgeDays?: number,
  dryRun = false,
  progress?: MultiBarWrapper,
): Promise<number> {
  const trashRoot = resolve(downloadFolder, ".trash");
  const cutoffMs = maxAgeDays !== undefined && maxAgeDays >= 0
    ? Date.now() - maxAgeDays * 86_400_000
    : undefined;
  let removed = 0;

  let trashExists = false;
  try {
    const st = await Deno.stat(trashRoot);
    trashExists = st.isDirectory;
  } catch {
    trashExists = false;
  }

  if (trashExists) {
    for await (
      const entry of walk(trashRoot, {
        includeDirs: false,
        includeSymlinks: false,
      })
    ) {
      let shouldDelete = cutoffMs === undefined;
      if (!shouldDelete && cutoffMs !== undefined) {
        try {
          const st = await Deno.stat(entry.path);
          const mtimeMs = st.mtime?.getTime() ?? 0;
          shouldDelete = mtimeMs <= cutoffMs;
        } catch {
          shouldDelete = false;
        }
      }
      if (shouldDelete) {
        removed++;
        if (dryRun) {
          progress?.log(
            `[Dry Run] Would permanently delete from .trash: ${entry.path}`,
          );
        } else {
          await Deno.remove(entry.path).catch(() => {});
        }
      }
    }

    if (!dryRun) {
      await deleteEmptyFolders(trashRoot, false);
    }
  }

  // Also prune orphaned .part files older than maxAgeDays across downloadFolder
  try {
    for await (
      const entry of walk(resolve(downloadFolder), {
        includeDirs: false,
        includeSymlinks: false,
        exts: [".part"],
        skip: [/[\\/]\.trash([\\/]|$)/i],
      })
    ) {
      let shouldDelete = cutoffMs === undefined;
      if (!shouldDelete && cutoffMs !== undefined) {
        try {
          const st = await Deno.stat(entry.path);
          shouldDelete = (st.mtime?.getTime() ?? 0) <= cutoffMs;
        } catch {
          shouldDelete = false;
        }
      }
      if (shouldDelete) {
        removed++;
        if (dryRun) {
          progress?.log(
            `[Dry Run] Would delete stale .part file: ${entry.path}`,
          );
        } else {
          await Deno.remove(entry.path).catch(() => {});
        }
      }
    }
  } catch {
    // Ignore walk errors
  }

  return removed;
}

/**
 * Writes `.url` Internet Shortcut sidecars for external-link-only items in `bundles`.
 */
export async function writeExternalLinkSidecars(
  bundles: Bundle[],
  options: Options,
  progress?: MultiBarWrapper,
): Promise<number> {
  const report = buildUnclaimedReport(bundles, options);
  let written = 0;
  const WRITE_BATCH = 16;
  for (let i = 0; i < report.externalLinks.length; i += WRITE_BATCH) {
    const batch = report.externalLinks.slice(i, i + WRITE_BATCH);
    const results = await Promise.all(
      batch.map(async (ext) => {
        const folder = options.bundleFolders
          ? resolve(options.downloadFolder, sanitizeFilename(ext.bundle))
          : resolve(options.downloadFolder, "External Links");
        const safeName = sanitizeFilename(`${ext.product} (${ext.label})`) ||
          sanitizeFilename(ext.product) ||
          "external_link";
        const urlPath = resolve(folder, `${safeName}.url`);
        if (options.dryRun) {
          progress?.log(`[Dry Run] Would write external link: ${urlPath}`);
          return 1;
        }
        try {
          await ensureDirCached(folder);
          await Deno.writeTextFile(
            urlPath,
            `[InternetShortcut]\nURL=${ext.url}\n`,
          );
          return 1;
        } catch {
          return 0;
        }
      }),
    );
    for (const n of results) written += n;
  }
  return written;
}

/**
 * Exports a searchable catalog of all filtered items as both `catalog.json` and `catalog.csv`
 * in the download folder.
 */
export async function exportCatalog(
  filteredBundles: DownloadInfo[],
  downloadFolder: string,
): Promise<void> {
  const catalogItems = filteredBundles.map((d) => ({
    title: d.name,
    bundle: d.bundle,
    publisher: d.publisher ?? "",
    format: d.structName,
    fileName: d.fileName,
    filePath: d.filePath,
    fileSize: d.file_size ?? 0,
    date: isNaN(d.date.getTime()) ? "" : d.date.toISOString(),
    sha1: d.sha1 ?? "",
    md5: d.md5 ?? "",
    productUrl: d.productUrl ?? "",
    icon: d.icon ?? "",
  }));

  const csvQuote = (val: string | number) =>
    `"${String(val).replace(/"/g, '""')}"`;
  const headers = [
    "Title",
    "Bundle",
    "Publisher",
    "Format",
    "FileName",
    "FilePath",
    "FileSize",
    "Date",
    "SHA1",
    "MD5",
    "ProductURL",
    "IconURL",
  ];
  const rows = [
    headers.join(","),
    ...catalogItems.map((item) =>
      [
        item.title,
        item.bundle,
        item.publisher,
        item.format,
        item.fileName,
        item.filePath,
        item.fileSize,
        item.date,
        item.sha1,
        item.md5,
        item.productUrl,
        item.icon,
      ].map(csvQuote).join(",")
    ),
  ];

  await ensureDirCached(downloadFolder);
  const csvPath = resolve(downloadFolder, "catalog.csv");
  const tmpCsvPath = `${csvPath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  await Promise.all([
    writeJsonFile(downloadFolder, "catalog.json", catalogItems),
    Deno.writeTextFile(tmpCsvPath, rows.join("\n"))
      .then(() => Deno.rename(tmpCsvPath, csvPath))
      .catch(async (err) => {
        await Deno.remove(tmpCsvPath).catch(() => {});
        throw err;
      }),
  ]);
}

async function statFilesInBatches<T>(
  items: readonly T[],
  getPath: (item: T) => string,
  batchSize = 32,
): Promise<(T | null)[]> {
  const results: (T | null)[] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    const batchRes = await Promise.all(
      batch.map(async (item) => {
        try {
          const st = await Deno.stat(getPath(item));
          return st.isFile ? item : null;
        } catch {
          return null;
        }
      }),
    );
    results.push(...batchRes);
  }
  return results;
}

/**
 * Prints a formatted summary of library statistics (bundles, formats, total sizes,
 * and local disk verification status) for the `stats` / `list` command.
 */
async function checkItemsExistOnDisk(
  items: DownloadInfo[],
): Promise<(DownloadInfo | null)[]> {
  const fileResults = await statFilesInBatches(items, (i) => i.filePath);
  const missingExtractables: number[] = [];
  for (let i = 0; i < items.length; i++) {
    if (!fileResults[i] && isExtractableArchive(items[i].filePath)) {
      missingExtractables.push(i);
    }
  }
  if (missingExtractables.length === 0) return fileResults;

  const BATCH_SIZE = 32;
  for (let start = 0; start < missingExtractables.length; start += BATCH_SIZE) {
    const slice = missingExtractables.slice(start, start + BATCH_SIZE);
    const dirChecks = await Promise.all(
      slice.map(async (idx) => {
        try {
          const st = await Deno.stat(getExtractedDirPath(items[idx].filePath));
          return st.isDirectory;
        } catch {
          return false;
        }
      }),
    );
    for (let j = 0; j < slice.length; j++) {
      if (dirChecks[j]) fileResults[slice[j]] = items[slice[j]];
    }
  }
  return fileResults;
}

export async function printLibraryStats(
  filteredBundles: DownloadInfo[],
  _checksums: Record<string, Checksums>,
  _downloadFolder: string,
  totalBundlesCount: number,
  jsonOutput = false,
): Promise<void> {
  let totalBytes = 0;
  let downloadedBytes = 0;
  let downloadedCount = 0;
  const byFormat = new Map<string, { count: number; bytes: number }>();
  const byPublisher = new Map<string, { count: number; bytes: number }>();

  const foundItems = await checkItemsExistOnDisk(filteredBundles);
  for (let idx = 0; idx < filteredBundles.length; idx++) {
    const item = filteredBundles[idx];
    const size = item.file_size ?? 0;
    totalBytes += size;

    const fmtKey = item.structName.toUpperCase();
    const fmtEntry = byFormat.get(fmtKey) ?? { count: 0, bytes: 0 };
    fmtEntry.count++;
    fmtEntry.bytes += size;
    byFormat.set(fmtKey, fmtEntry);

    if (item.publisher) {
      const pubEntry = byPublisher.get(item.publisher) ?? {
        count: 0,
        bytes: 0,
      };
      pubEntry.count++;
      pubEntry.bytes += size;
      byPublisher.set(item.publisher, pubEntry);
    }

    if (foundItems[idx]) {
      downloadedCount++;
      downloadedBytes += size;
    }
  }

  const sortedFormats = [...byFormat.entries()].sort(
    (a, b) => b[1].count - a[1].count,
  );
  const sortedPublishers = [...byPublisher.entries()]
    .sort((a, b) => b[1].count - a[1].count || b[1].bytes - a[1].bytes)
    .slice(0, 10);

  if (jsonOutput) {
    console.log(
      JSON.stringify(
        {
          totalBundles: totalBundlesCount,
          matchedItems: filteredBundles.length,
          totalBytes,
          downloadedCount,
          downloadedBytes,
          missingCount: filteredBundles.length - downloadedCount,
          missingBytes: Math.max(0, totalBytes - downloadedBytes),
          formats: Object.fromEntries(sortedFormats),
          topPublishers: Object.fromEntries(sortedPublishers),
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`\n${cyan("=== Humble Bundle Library Statistics ===")}`);
  console.log(`Total Bundles:      ${yellow(totalBundlesCount.toString())}`);
  console.log(
    `Matched Items:      ${yellow(filteredBundles.length.toString())} (${
      format(totalBytes)
    })`,
  );
  console.log(
    `Downloaded Locally: ${
      green(downloadedCount.toString())
    } / ${filteredBundles.length} (${format(downloadedBytes)})`,
  );
  console.log(
    `Missing Locally:    ${
      yellow((filteredBundles.length - downloadedCount).toString())
    } (${format(Math.max(0, totalBytes - downloadedBytes))})`,
  );

  if (sortedFormats.length > 0) {
    console.log(`\n${cyan("--- Breakdown by Format ---")}`);
    for (const [fmt, info] of sortedFormats) {
      console.log(
        `  ${fmt.padEnd(12)} : ${info.count.toString().padStart(5)} items (${
          format(info.bytes)
        })`,
      );
    }
  }

  if (sortedPublishers.length > 0) {
    console.log(`\n${cyan("--- Top Publishers ---")}`);
    for (const [pub, info] of sortedPublishers) {
      console.log(
        `  ${pub.slice(0, 28).padEnd(28)} : ${
          info.count.toString().padStart(5)
        } items (${format(info.bytes)})`,
      );
    }
  }
  console.log("");
}

/**
 * Returns true if a bundle comes from Humble's pre-migration legacy key format
 * (non-UUID gamekey, retained from `bundles.json` / `bundles.legacy.json`).
 */
export function isUnmigratedLegacyBundle(bundle: Bundle): boolean {
  return Boolean(bundle.gamekey) && !isMigratedPlatformKey(bundle.gamekey);
}

/**
 * Prints a chronological list of all purchased bundles with their gamekey,
 * purchase date, matched item count, total size, and local download status (`bundles` command).
 */
export async function printBundlesList(
  bundles: Bundle[],
  filteredBundles: DownloadInfo[],
  _checksums: Record<string, Checksums>,
  _downloadFolder: string,
  jsonOutput = false,
  options?: Partial<Options>,
): Promise<void> {
  const filters = options ? compileItemFilters(options) : undefined;
  const visibleBundles = filters
    ? bundles.filter(
      (b) =>
        filters.matchesBundleKey(b.gamekey ?? "") &&
        filters.matchesDate(new Date(b.created)) &&
        filters.matchesText(
          b.product.human_name,
          b.product.machine_name,
          ...b.subproducts.map((sp) => sp.human_name),
        ),
    )
    : bundles;

  const byGameKey = new Map<
    string,
    { total: number; downloaded: number; bytes: number }
  >();

  const foundItems = await checkItemsExistOnDisk(filteredBundles);
  for (let idx = 0; idx < filteredBundles.length; idx++) {
    const item = filteredBundles[idx];
    const entry = byGameKey.get(item.gameKey) ?? {
      total: 0,
      downloaded: 0,
      bytes: 0,
    };
    entry.total++;
    entry.bytes += item.file_size ?? 0;
    if (foundItems[idx]) {
      entry.downloaded++;
    }
    byGameKey.set(item.gameKey, entry);
  }

  const rows = visibleBundles.map((b) => {
    const stats = byGameKey.get(b.gamekey) ?? {
      total: 0,
      downloaded: 0,
      bytes: 0,
    };
    const createdDate = new Date(b.created);
    return {
      date: isNaN(createdDate.getTime())
        ? ""
        : createdDate.toISOString().split("T")[0],
      gameKey: b.gamekey,
      name: b.product.human_name,
      downloaded: stats.downloaded,
      total: stats.total,
      bytes: stats.bytes,
      choicesRemaining: b.choices_remaining ?? 0,
      unmigratedLegacy: isUnmigratedLegacyBundle(b),
    };
  });

  if (jsonOutput) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  console.log(`\n${cyan(`=== Purchased Bundles (${rows.length}) ===`)}`);
  for (const r of rows) {
    const statusStr = `${r.downloaded}/${r.total}`.padStart(7);
    const statusColor = r.total > 0 && r.downloaded === r.total
      ? green
      : yellow;
    const choiceBadge = r.choicesRemaining > 0
      ? ` ${yellow(`[${r.choicesRemaining} choice(s) left]`)}`
      : "";
    const legacyBadge = r.unmigratedLegacy
      ? ` ${cyan("[Unmigrated Legacy]")}`
      : "";
    console.log(
      `  ${r.date} | ${r.gameKey.padEnd(16)} | ${statusColor(statusStr)} (${
        format(r.bytes).padStart(9)
      }) | ${r.name}${choiceBadge}${legacyBadge}`,
    );
  }
  console.log("");
}

export interface UnclaimedReport {
  unclaimedChoices: {
    date: string;
    gameKey: string;
    bundle: string;
    choicesRemaining: number;
    totalChoices: number;
    choiceUrl?: string;
  }[];
  unredeemedKeys: {
    date: string;
    gameKey: string;
    bundle: string;
    keyCount: number;
    items: string[];
  }[];
  externalLinks: {
    bundle: string;
    gameKey: string;
    product: string;
    label: string;
    url: string;
  }[];
  unmigratedLegacy: {
    date: string;
    gameKey: string;
    bundle: string;
    itemCount: number;
  }[];
}

/**
 * Inspects `bundles` for unclaimed Humble Choice picks, unredeemed third-party keys
 * (`empty_tpkds`), external-link-only downloads, and unmigrated legacy orders (`unclaimed` command).
 */
export function buildUnclaimedReport(
  bundles: Bundle[],
  options?: Partial<Options>,
): UnclaimedReport {
  const filters = options ? compileItemFilters(options) : undefined;
  const unclaimedChoices: UnclaimedReport["unclaimedChoices"] = [];
  const unredeemedKeys: UnclaimedReport["unredeemedKeys"] = [];
  const externalLinks: UnclaimedReport["externalLinks"] = [];
  const unmigratedLegacy: UnclaimedReport["unmigratedLegacy"] = [];

  for (const b of bundles) {
    if (filters && !filters.matchesBundleKey(b.gamekey ?? "")) continue;
    const createdDate = new Date(b.created);
    if (filters && !filters.matchesDate(createdDate)) continue;
    if (
      filters &&
      !filters.matchesText(b.product.human_name, b.product.machine_name)
    ) {
      continue;
    }

    const dateStr = isNaN(createdDate.getTime())
      ? ""
      : createdDate.toISOString().split("T")[0];

    if (isUnmigratedLegacyBundle(b)) {
      unmigratedLegacy.push({
        date: dateStr,
        gameKey: b.gamekey,
        bundle: b.product.human_name,
        itemCount: b.subproducts?.length ?? 0,
      });
    }

    if ((b.choices_remaining ?? 0) > 0) {
      unclaimedChoices.push({
        date: dateStr,
        gameKey: b.gamekey,
        bundle: b.product.human_name,
        choicesRemaining: b.choices_remaining,
        totalChoices: b.total_choices ?? b.choices_remaining,
        choiceUrl: b.product.choice_url
          ? `https://www.humblebundle.com/membership/${b.product.choice_url}`
          : `https://www.humblebundle.com/downloads?key=${b.gamekey}`,
      });
    }

    const rawTpkds = b.product.empty_tpkds as unknown;
    const keyLabels: string[] = [];
    if (Array.isArray(rawTpkds)) {
      for (const entry of rawTpkds) {
        if (entry && typeof entry === "object") {
          const rec = entry as Record<string, unknown>;
          if (!rec.redeemed_key_val) {
            keyLabels.push(
              String(rec.human_name ?? rec.machine_name ?? "Unredeemed Key"),
            );
          }
        }
      }
    } else if (rawTpkds && typeof rawTpkds === "object") {
      for (
        const [k, v] of Object.entries(rawTpkds as Record<string, unknown>)
      ) {
        if (Array.isArray(v) && v.length > 0) {
          keyLabels.push(`${k} (${v.length})`);
        } else if (v && typeof v === "object") {
          keyLabels.push(k);
        }
      }
    }
    if (keyLabels.length > 0) {
      unredeemedKeys.push({
        date: dateStr,
        gameKey: b.gamekey,
        bundle: b.product.human_name,
        keyCount: keyLabels.length,
        items: keyLabels,
      });
    }

    for (const sp of b.subproducts ?? []) {
      for (const dl of sp.downloads ?? []) {
        for (const st of dl.download_struct ?? []) {
          if (st.external_link && !st.url?.web) {
            externalLinks.push({
              bundle: b.product.human_name,
              gameKey: b.gamekey,
              product: sp.human_name,
              label: st.name ?? dl.platform,
              url: st.external_link,
            });
          }
        }
      }
    }
  }

  return { unclaimedChoices, unredeemedKeys, externalLinks, unmigratedLegacy };
}

/**
 * Prints the `unclaimed` report to stdout as a formatted table or machine-readable JSON.
 */
export function printUnclaimedReport(
  bundles: Bundle[],
  jsonOutput = false,
  options?: Partial<Options>,
): void {
  const report = buildUnclaimedReport(bundles, options);
  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`\n${cyan("=== Unclaimed Choices, Keys & External Links ===")}`);
  console.log(
    `Unclaimed Choice Bundles: ${
      yellow(report.unclaimedChoices.length.toString())
    }`,
  );
  for (const c of report.unclaimedChoices) {
    console.log(
      `  ${c.date} | ${c.gameKey.padEnd(16)} | ${
        yellow(`${c.choicesRemaining}/${c.totalChoices} left`)
      } | ${c.bundle}`,
    );
  }

  console.log(
    `Bundles w/ Unused Keys:   ${
      yellow(report.unredeemedKeys.length.toString())
    }`,
  );
  for (const k of report.unredeemedKeys) {
    console.log(
      `  ${k.date} | ${k.gameKey.padEnd(16)} | ${
        yellow(`${k.keyCount} key(s)`)
      } | ${k.bundle}: ${k.items.slice(0, 5).join(", ")}${
        k.items.length > 5 ? "..." : ""
      }`,
    );
  }

  console.log(
    `External-Only Downloads:  ${
      yellow(report.externalLinks.length.toString())
    }`,
  );
  for (const ext of report.externalLinks) {
    console.log(
      `  ${
        ext.gameKey.padEnd(16)
      } | ${ext.product} (${ext.label}) -> ${ext.url}`,
    );
  }

  console.log(
    `Unmigrated Legacy Orders: ${
      yellow(report.unmigratedLegacy.length.toString())
    }`,
  );
  for (const leg of report.unmigratedLegacy) {
    console.log(
      `  ${leg.date} | ${leg.gameKey.padEnd(16)} | ${
        cyan(`${leg.itemCount} item(s)`)
      } | ${leg.bundle}`,
    );
  }
  console.log("");
}

export interface DiffReport {
  newBundles: { date: string; gameKey: string; name: string }[];
  newlyMigratedBundles: { date: string; gameKey: string; name: string }[];
  newDownloads: { bundle: string; fileName: string; filePath: string }[];
  changedDownloads: { bundle: string; fileName: string; filePath: string }[];
  removedFiles: string[];
  pendingBytes?: number;
}

/**
 * Computes and prints a `--diff` summary of new bundles, newly migrated legacy bundles,
 * new/changed download targets, and extra files that `clean()` would remove/trash.
 */
export async function computeAndPrintDiff(
  previousBundles: Bundle[],
  currentBundles: Bundle[],
  filteredBundles: DownloadInfo[],
  checksums: Record<string, Checksums>,
  options: Options,
  progress?: MultiBarWrapper,
): Promise<DiffReport> {
  const prevKeys = new Set(previousBundles.map((b) => b.gamekey));
  const prevLegacyTitles = new Set(
    previousBundles
      .filter((b) => isUnmigratedLegacyBundle(b))
      .map((b) => b.product.human_name.toLowerCase()),
  );

  const newBundles: DiffReport["newBundles"] = [];
  const newlyMigratedBundles: DiffReport["newlyMigratedBundles"] = [];

  for (const b of currentBundles) {
    if (!b.gamekey || prevKeys.has(b.gamekey)) continue;
    const createdDate = new Date(b.created);
    const date = isNaN(createdDate.getTime())
      ? ""
      : createdDate.toISOString().split("T")[0];
    const row = { date, gameKey: b.gamekey, name: b.product.human_name };
    if (
      !isUnmigratedLegacyBundle(b) &&
      prevLegacyTitles.has(b.product.human_name.toLowerCase())
    ) {
      newlyMigratedBundles.push(row);
    } else {
      newBundles.push(row);
    }
  }

  const newDownloads: DiffReport["newDownloads"] = [];
  const changedDownloads: DiffReport["changedDownloads"] = [];
  const missingCacheChecks: DownloadInfo[] = [];

  let pendingBytes = 0;
  for (const item of filteredBundles) {
    const cacheKey = getChecksumCacheKey(
      item.filePath,
      item.fileName,
      options.downloadFolder,
    );
    const cached = checksums[cacheKey] ?? checksums[item.fileName];
    if (cached) {
      const hasExpectedHash = Boolean(item.sha1 || item.md5);
      const expectedFp = `${item.sha1?.trim().toLowerCase() ?? ""}|${
        item.md5?.trim().toLowerCase() ?? ""
      }`;
      const skipRecordedMismatch = Boolean(
        cached.hashErrors &&
          cached.hashErrors > 0 &&
          (!cached.failedApiHash || cached.failedApiHash === expectedFp),
      );
      const hashChanged = hasExpectedHash &&
        !skipRecordedMismatch &&
        !isHashVerified(item, cached);
      if (hashChanged) {
        pendingBytes += item.file_size ?? 0;
        changedDownloads.push({
          bundle: item.bundle,
          fileName: item.fileName,
          filePath: item.filePath,
        });
      }
    } else {
      missingCacheChecks.push(item);
    }
  }

  const existingItems = await checkItemsExistOnDisk(missingCacheChecks);
  for (let i = 0; i < missingCacheChecks.length; i++) {
    if (!existingItems[i]) {
      const item = missingCacheChecks[i];
      pendingBytes += item.file_size ?? 0;
      newDownloads.push({
        bundle: item.bundle,
        fileName: item.fileName,
        filePath: item.filePath,
      });
    }
  }

  const removedFiles: string[] = [];
  if (!compileItemFilters(options).hasSubsetFilter) {
    const { allowedPaths, extractedDirs } = buildAllowedCleanPaths(
      filteredBundles,
      options,
    );
    try {
      for await (
        const file of walkExistingFiles(options, true, extractedDirs)
      ) {
        if (
          !isPathAllowedForClean(file.path, allowedPaths, extractedDirs)
        ) {
          removedFiles.push(file.path);
        }
      }
    } catch {
      // Download folder may not exist yet
    }
  }

  const report: DiffReport = {
    newBundles,
    newlyMigratedBundles,
    newDownloads,
    changedDownloads,
    removedFiles,
    pendingBytes,
  };

  const log = (msg: string) => progressLog(progress, msg);

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return report;
  }

  log(`\n${cyan("=== Library Diff Summary ===")}`);
  log(`New Bundles:            ${yellow(newBundles.length.toString())}`);
  for (const b of newBundles.slice(0, 10)) {
    log(`  + ${b.date} | ${b.gameKey} | ${b.name}`);
  }
  if (newBundles.length > 10) {
    log(`  ... and ${newBundles.length - 10} more`);
  }

  log(
    `Newly Migrated Legacy:  ${yellow(newlyMigratedBundles.length.toString())}`,
  );
  for (const b of newlyMigratedBundles.slice(0, 10)) {
    log(`  ~ ${b.date} | ${b.gameKey} | ${b.name}`);
  }

  const pendingSizeStr = pendingBytes > 0 ? ` (${format(pendingBytes)})` : "";
  log(
    `New Files to Download:  ${
      green(newDownloads.length.toString())
    }${pendingSizeStr}`,
  );
  log(`Changed Hashes/Files:   ${yellow(changedDownloads.length.toString())}`);
  for (const c of changedDownloads.slice(0, 10)) {
    log(`  ! ${c.fileName} (${c.bundle})`);
  }
  log(
    `${options.backupReplaced ? "Files to Trash" : "Files to Remove"}:        ${
      red(removedFiles.length.toString())
    }`,
  );
  for (const r of removedFiles.slice(0, 10)) {
    log(`  - ${r}`);
  }
  if (removedFiles.length > 10) {
    log(`  ... and ${removedFiles.length - 10} more`);
  }
  log("");

  return report;
}

/**
 * Prints a formatted end-of-run summary table and lists any failed downloads.
 */
export function printRunSummary(totals: Totals, jsonOutput = false): void {
  if (jsonOutput) {
    console.log(JSON.stringify(totals, null, 2));
    return;
  }
  console.log(`\n${cyan("=== Run Summary ===")}`);
  console.log(`Bundles Processed:   ${yellow(totals.bundles.toString())}`);
  console.log(
    `Filtered Items:      ${
      yellow(totals.filteredDownloads.toString())
    } (from ${totals.preFilteredDownloads} total candidates)`,
  );
  console.log(
    `Checksums Loaded:    ${
      green(totals.checksumsLoaded.toString())
    } (computed ${totals.checksums} new)`,
  );
  const queuedBytesStr = totals.queuedBytes && totals.queuedBytes > 0
    ? ` (${format(totals.queuedBytes)})`
    : "";
  console.log(
    `Downloads Queued:    ${
      yellow(totals.downloads.toString())
    }${queuedBytesStr} (${
      green(totals.doneDownloads.toString())
    } completed/verified)`,
  );
  if (totals.downloadedBytes && totals.downloadedBytes > 0) {
    console.log(
      `Data Transferred:    ${green(format(totals.downloadedBytes))}`,
    );
  }
  if (totals.movedFiles) {
    console.log(
      `Files Relocated:     ${green(totals.movedFiles.toString())}`,
    );
  }
  if (totals.linkedFiles) {
    console.log(
      `Duplicates Linked:   ${green(totals.linkedFiles.toString())}`,
    );
  }
  if (totals.extractedArchives) {
    console.log(
      `Archives Extracted:  ${green(totals.extractedArchives.toString())}`,
    );
  }
  if (totals.skippedDownloads) {
    console.log(
      `Skipped (Budget):    ${yellow(totals.skippedDownloads.toString())}`,
    );
  }
  if (totals.hashErrors > 0) {
    console.log(
      `API Hash Warnings:   ${yellow(totals.hashErrors.toString())}`,
    );
  }
  if (totals.removedFiles > 0 || totals.removedChecksums > 0) {
    console.log(
      `Cleaned Up:          ${totals.removedFiles} extra files, ${totals.removedChecksums} stale checksums`,
    );
  }

  if (totals.failedDownloads && totals.failedDownloads.length > 0) {
    console.log(
      `\n${red(`=== Failed Downloads (${totals.failedDownloads.length}) ===`)}`,
    );
    for (const fail of totals.failedDownloads) {
      console.log(
        `  - ${red(fail.fileName)} (${fail.bundle}): ${fail.error}`,
      );
    }
  }
  console.log("");
}
