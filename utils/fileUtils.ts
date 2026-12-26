import { cyan, green, red, yellow } from "@std/fmt/colors";
import { format } from "@std/fmt/bytes";
import { walk, WalkEntry } from "@std/fs/walk";
import { basename, dirname, extname, relative, resolve } from "@std/path";
import { normalize as posixNormalize } from "@std/path/posix/normalize";
import { getExtractedDirPath, isExtractableArchive } from "./archives.ts";
import {
  computeFileHash,
  COVER_EXTENSIONS,
  getChecksumCacheKey,
  getExpectedApiHashFingerprint,
  hasExpectedHash,
  isHashVerified,
  SIDECAR_EXTENSIONS,
} from "./checksums.ts";
import { cacheFileName, logFileName, optionsFileName } from "./constants.ts";
import {
  ensureDirCached,
  forgetEnsuredDir,
  isChecksumCacheDirty,
  loadChecksumCache,
  LOCK_FILE_NAME,
  readJsonFile,
  readJsonFileStrict,
  writeFileAtomic,
  writeJsonFile,
  writeJsonFileSync,
} from "./fsStore.ts";
import {
  compileItemFilters,
  CookieExpiryInfo,
  isMigratedPlatformKey,
  normalizeBundleKey,
  parseSize,
  replaceFileExtension,
  safeDecodeURIComponent,
  sanitizeFilename,
  stripFileExtension,
} from "./generic.ts";
import {
  MultiBarWrapper,
  progressLog,
  writeRawStdout,
} from "./progressWrapper.ts";
import { fetchWithRetry, HumbleChoiceMonth } from "./web.ts";
import {
  listZipEntries,
  readFileRange,
  readZipEntry,
  withZipArchive,
} from "./zipReader.ts";

import { DownloadInfo, Options, Totals } from "../types/general.ts";
import { Bundle, Checksums } from "../types/bundle.ts";

export {
  getExtractedDirPath,
  isChecksumCacheDirty,
  isExtractableArchive,
  loadChecksumCache,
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
const SKIP_FILE_EXT_RE = /\.(?:json|log|tmp|lock)$/i;
const SKIP_FILE_WITH_PART_EXT_RE = /\.(?:json|log|tmp|lock|part)$/i;
export const CHECKSUM_MANIFEST_FILES = new Set(["SHA1SUMS", "MD5SUMS"]);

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
    let iter: AsyncIterator<Deno.DirEntry>;
    try {
      iter = Deno.readDir(dir)[Symbol.asyncIterator]();
    } catch {
      return;
    }
    while (true) {
      let step: IteratorResult<Deno.DirEntry>;
      try {
        step = await iter.next();
      } catch {
        return;
      }
      if (step.done) break;
      const entry = step.value;
      if (entry.isSymlink) continue;
      const fullPath = resolve(dir, entry.name);
      if (entry.isDirectory) {
        if (entry.name.toLowerCase() === ".trash") continue;
        if (skipDirPaths && skipDirPaths.has(fullPath.toLowerCase())) {
          continue;
        }
        yield* walkDir(fullPath);
      } else if (entry.isFile) {
        if (
          entry.name === LOCK_FILE_NAME ||
          extSkipRe.test(entry.name) ||
          (dir === rootDir &&
            CHECKSUM_MANIFEST_FILES.has(entry.name.toUpperCase()))
        ) {
          continue;
        }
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
  allowedPaths.add(
    resolve(options.downloadFolder, "opds.xml").toLowerCase(),
  );
  allowedPaths.add(
    resolve(options.downloadFolder, "SHA1SUMS").toLowerCase(),
  );
  allowedPaths.add(
    resolve(options.downloadFolder, "MD5SUMS").toLowerCase(),
  );
  allowedPaths.add(
    resolve(options.downloadFolder, LOCK_FILE_NAME).toLowerCase(),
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
    // Protect existing .opf/.nfo/.xml metadata and cover art sidecars alongside valid library items
    // (including when Humble's migrated API omits `icon` or when sidecar flags aren't re-passed)
    for (const ext of SIDECAR_EXTENSIONS) {
      allowedPaths.add(
        resolve(replaceFileExtension(d.filePath, ext)).toLowerCase(),
      );
    }
    if (isAudioFile(d.fileName)) {
      allowedPaths.add(
        getPlaylistPathForFolder(d.downloadPath).toLowerCase(),
      );
    }
    // Always protect extracted archive folders belonging to active library archives,
    // consistent with sidecars and playlists even when `--extract` is not re-passed.
    if (isExtractableArchive(d.filePath)) {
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
      "Skipping cleanup of existing files because a subset filter (--bundle-key, --filter, --exclude, --since, --before, --max-size, --min-size, or --retry-failed) is active.",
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
    let hasNonRemovableEntries = false;
    for await (const entry of Deno.readDir(folder)) {
      if (entry.isDirectory && entry.name.toLowerCase() !== ".trash") {
        subDirs.push(resolve(folder, entry.name));
      } else {
        hasNonRemovableEntries = true;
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

    // Try to remove directory if not root and no non-subdir files were seen.
    if (!isRoot && !hasNonRemovableEntries) {
      await Deno.remove(folder);
      forgetEnsuredDir(folder);
    }
  } catch (_err) {
    // Suppress expected errors when directory is not empty
  }
}

// deno-lint-ignore no-control-regex
const XML_ILLEGAL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g;

function escapeXml(str: string): string {
  return str
    .replace(XML_ILLEGAL_CHARS_RE, "")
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

const XML_ENTITY_RE = /&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g;
const NAMED_XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeXmlEntities(str: string): string {
  const trimmed = str.trim();
  const cdataMatch = trimmed.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (cdataMatch) {
    return cdataMatch[1].trim();
  }
  return trimmed
    .replace(XML_ENTITY_RE, (full, hex, dec, named) => {
      if (hex) {
        const code = parseInt(hex, 16);
        return code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : full;
      }
      if (dec) {
        const code = parseInt(dec, 10);
        return code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : full;
      }
      return NAMED_XML_ENTITIES[named] ?? full;
    })
    .trim();
}

interface EpubEmbeddedInfo {
  creator?: string;
  publisher?: string;
  coverEntryPath?: string;
  coverExt?: string;
}

const MAX_EPUB_INFO_CACHE_SIZE = 2000;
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

  const parseOpfXml = (
    opfEntryPath: string,
    opfBytes: Uint8Array,
  ): EpubEmbeddedInfo => {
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
        decodeXmlEntities(coverHref).split("#")[0].split("?")[0],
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
  };

  const promise = (async (): Promise<EpubEmbeddedInfo | undefined> => {
    // Parse ZIP Central Directory once via withZipArchive when possible
    const nativeInfo = await withZipArchive(epubPath, async (archive) => {
      const containerBytes = await archive.readEntry("META-INF/container.xml");
      if (!containerBytes) return undefined;
      const containerXml = new TextDecoder().decode(containerBytes);
      const rootPathMatch = containerXml.match(/full-path=["']([^"']+)["']/i);
      const rawOpfPath = rootPathMatch?.[1];
      if (!rawOpfPath) return undefined;
      const opfEntryPath = safeDecodeURIComponent(
        decodeXmlEntities(rawOpfPath),
      );
      const opfBytes = await archive.readEntry(opfEntryPath);
      if (!opfBytes) return undefined;
      return parseOpfXml(opfEntryPath, opfBytes);
    });
    if (nativeInfo) return nativeInfo;

    // Fallback to external `unzip -p` (e.g. for ZIP64 archives)
    const containerBytes = await runUnzipPipe(
      epubPath,
      "META-INF/container.xml",
    );
    if (!containerBytes) return undefined;
    const containerXml = new TextDecoder().decode(containerBytes);
    const rootPathMatch = containerXml.match(/full-path=["']([^"']+)["']/i);
    const rawOpfPath = rootPathMatch?.[1];
    if (!rawOpfPath) return undefined;
    const opfEntryPath = safeDecodeURIComponent(decodeXmlEntities(rawOpfPath));

    const opfBytes = await runUnzipPipe(epubPath, opfEntryPath);
    if (!opfBytes) return undefined;
    return parseOpfXml(opfEntryPath, opfBytes);
  })().then((info) => {
    // Do not permanently cache negative results from transient read errors
    if (!info && epubInfoCache.get(cacheKey) === promise) {
      epubInfoCache.delete(cacheKey);
    }
    return info;
  });

  if (epubInfoCache.size >= MAX_EPUB_INFO_CACHE_SIZE) {
    const oldest = epubInfoCache.keys().next().value;
    if (oldest) epubInfoCache.delete(oldest);
  }
  epubInfoCache.set(cacheKey, promise);
  return promise;
}

function decodePdfBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    try {
      return new TextDecoder("utf-16be")
        .decode(bytes.subarray(2))
        .replace(/\0/g, "")
        .trim();
    } catch {
      // Fall through to latin1
    }
  }
  return new TextDecoder("latin1").decode(bytes).replace(/\0/g, "").trim();
}

function unescapePdfString(raw: string): string {
  // Unescape PDF literal escapes (including octal `\ddd` and `\(`, `\)`, `\\`)
  // into raw bytes BEFORE inspecting for UTF-16BE BOM (`0xFE 0xFF`).
  const byteList: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next >= "0" && next <= "7") {
        let octal = next;
        let step = 1;
        while (
          step < 3 &&
          i + 1 + step < raw.length &&
          raw[i + 1 + step] >= "0" &&
          raw[i + 1 + step] <= "7"
        ) {
          octal += raw[i + 1 + step];
          step++;
        }
        byteList.push(parseInt(octal, 8) & 0xff);
        i += step;
        continue;
      }
      i++;
      switch (next) {
        case "n":
          byteList.push(0x0a);
          break;
        case "r":
          byteList.push(0x0d);
          break;
        case "t":
          byteList.push(0x09);
          break;
        case "b":
          byteList.push(0x08);
          break;
        case "f":
          byteList.push(0x0c);
          break;
        case "\r":
          if (raw[i + 1] === "\n") i++;
          break;
        case "\n":
          break;
        default:
          byteList.push(next.charCodeAt(0) & 0xff);
          break;
      }
    } else {
      byteList.push(ch.charCodeAt(0) & 0xff);
    }
  }
  return decodePdfBytes(new Uint8Array(byteList));
}

function decodePdfHexString(hexRaw: string): string {
  const clean = hexRaw.replace(/\s+/g, "");
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < padded.length; i += 2) {
    bytes[i / 2] = parseInt(padded.slice(i, i + 2), 16) & 0xff;
  }
  return decodePdfBytes(bytes);
}

async function readPdfEmbeddedAuthor(
  pdfPath: string,
): Promise<string | undefined> {
  if (!pdfPath.toLowerCase().endsWith(".pdf")) return undefined;
  try {
    const f = await Deno.open(pdfPath, { read: true });
    try {
      const st = await f.stat();
      const latin1 = new TextDecoder("latin1");
      const chunkSize = Math.min(st.size, 65536);
      const chunks = [latin1.decode(await readFileRange(f, 0, chunkSize))];
      if (st.size > 65536) {
        chunks.push(
          latin1.decode(
            await readFileRange(f, Math.max(0, st.size - 65536), 65536),
          ),
        );
      }

      for (const text of chunks) {
        const m = text.match(/\/Author\s*\(((?:\\.|[^()\\]){1,240})\)/);
        if (m?.[1]) {
          const author = unescapePdfString(m[1]);
          if (author) return author;
        }
        const hexMatch = text.match(/\/Author\s*<([0-9a-fA-F\s]{2,480})>/);
        if (hexMatch?.[1]) {
          const author = decodePdfHexString(hexMatch[1]);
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
  const stemKey = stripFileExtension(resolve(download.filePath).toLowerCase());
  const existingTask = inFlightCovers.get(stemKey);
  if (existingTask && !overwrite) return existingTask;

  if (!download.icon) {
    const lowerPath = download.filePath.toLowerCase();
    const isEpub = lowerPath.endsWith(".epub");
    const isCbz = lowerPath.endsWith(".cbz");
    if (!isEpub && !isCbz) {
      return Promise.resolve(undefined);
    }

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
      if (!imgBytes || imgBytes.byteLength === 0 || signal?.aborted) {
        return undefined;
      }
      await writeFileAtomic(coverPath, imgBytes);
      return coverPath;
    })()
      .catch(() => undefined)
      .finally(() => {
        if (inFlightCovers.get(stemKey) === task) {
          inFlightCovers.delete(stemKey);
        }
      });

    inFlightCovers.set(stemKey, task);
    return task;
  }

  const coverPath = getCoverSidecarPath(download);
  if (!coverPath) return Promise.resolve(undefined);

  const task = (async (): Promise<string | undefined> => {
    if (!overwrite && (await fileExistsAndNonEmpty(coverPath))) {
      return coverPath;
    }

    const tmpPath = `${coverPath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    let outFile: Deno.FsFile | undefined;
    try {
      const resp = await fetchWithRetry(download.icon!, { signal });
      const contentType = (resp.headers.get("content-type") ?? "")
        .toLowerCase();
      if (
        !resp.ok ||
        !resp.body ||
        contentType.includes("text/html") ||
        contentType.includes("application/json") ||
        contentType.includes("text/xml")
      ) {
        await resp.body?.cancel().catch(() => {});
        return undefined;
      }
      await ensureDirCached(dirname(coverPath));
      outFile = await Deno.open(tmpPath, {
        write: true,
        create: true,
        truncate: true,
      });
      await resp.body.pipeTo(outFile.writable);
      outFile = undefined;
      const st = await Deno.stat(tmpPath);
      if (!st.isFile || st.size === 0) {
        await Deno.remove(tmpPath).catch(() => {});
        return undefined;
      }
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
    }
  })().finally(() => {
    if (inFlightCovers.get(stemKey) === task) {
      inFlightCovers.delete(stemKey);
    }
  });

  inFlightCovers.set(stemKey, task);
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
  const allAudioItems: DownloadInfo[] = [];
  for (const items of byFolder.values()) allAudioItems.push(...items);
  const existingTrackSet = dryRun ? undefined : new Set(
    (await statFilesInBatches(allAudioItems, (t) => t.filePath)).filter(
      Boolean,
    ),
  );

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
      if (existingTrackSet && !existingTrackSet.has(track)) {
        continue;
      }
      const displayTitle = stripFileExtension(track.fileName)
        .replace(/[\r\n]+/g, " ");
      const safeTrackName = track.name.replace(/[\r\n]+/g, " ");
      lines.push(`#EXTINF:-1,${safeTrackName} - ${displayTitle}`);
      lines.push(track.fileName);
      includedTracks++;
    }
    if (includedTracks === 0) continue;
    createdPlaylists.push(playlistPath);
    if (!dryRun) {
      const content = `${lines.join("\n")}\n`;
      tasks.push(async () => {
        await writeFileAtomic(playlistPath, content);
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
  /(?:(?:\b(?:vol(?:ume)?|book|part|issue)\s*\.?\s*#?)|(?:^|[\s(\[-])#)\s*(\d+(?:\.\d+)?)\b/i;

function buildSidecarMetadata(download: DownloadInfo) {
  const validDate = !isNaN(download.date.getTime());
  const isoDate = validDate
    ? download.date.toISOString().split("T")[0]
    : undefined;
  const coverPath = getCoverSidecarPath(download);
  const seriesMatch = download.name.match(SERIES_INDEX_RE);
  return {
    title: escapeXml(download.name),
    creator: escapeXml(download.publisher ?? "Humble Bundle"),
    series: escapeXml(download.bundle),
    dateStr: isoDate,
    year: isoDate ? escapeXml(isoDate.slice(0, 4)) : undefined,
    identifier: escapeXml(`${download.gameKey}:${download.machineName}`),
    format: escapeXml(
      download.structName || extname(download.fileName).replace(/^\./, ""),
    ),
    seriesIndex: seriesMatch?.[1],
    coverFileName: coverPath ? escapeXml(basename(coverPath)) : undefined,
  };
}

async function findExistingLocalCoverName(
  filePath: string,
): Promise<string | undefined> {
  for (const ext of COVER_EXTENSIONS) {
    const candidate = resolve(replaceFileExtension(filePath, ext));
    if (await fileExistsAndNonEmpty(candidate)) {
      return escapeXml(basename(candidate));
    }
  }
  return undefined;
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
    coverFileName = await findExistingLocalCoverName(download.filePath);
  }

  const coverTag = coverFileName
    ? `\n    <meta name="cover" content="${coverFileName}"/>`
    : "";
  const seriesIndexTag = meta.seriesIndex
    ? `\n    <meta name="calibre:series_index" content="${meta.seriesIndex}"/>`
    : "";
  const dateTag = meta.dateStr
    ? `\n    <dc:date>${meta.dateStr}</dc:date>`
    : "";

  const opfXml = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="hb_id" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf">
    <dc:title>${meta.title}</dc:title>
    <dc:creator opf:role="aut">${creator}</dc:creator>
    <dc:publisher>${publisher}</dc:publisher>${dateTag}
    <dc:format>${meta.format}</dc:format>
    <dc:identifier id="hb_id">${meta.identifier}</dc:identifier>
    <meta name="calibre:series" content="${meta.series}"/>${seriesIndexTag}${coverTag}
  </metadata>
</package>
`;
  await writeFileAtomic(opfPath, opfXml);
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
  const coverFileName = meta.coverFileName ??
    (await findExistingLocalCoverName(download.filePath));
  const thumbTag = coverFileName ? `\n  <thumb>${coverFileName}</thumb>` : "";
  const audioDateTags = meta.dateStr
    ? `\n  <releasedate>${meta.dateStr}</releasedate>\n  <year>${meta.year}</year>`
    : "";
  const videoDateTags = meta.dateStr
    ? `\n  <premiered>${meta.dateStr}</premiered>\n  <year>${meta.year}</year>`
    : "";

  const nfoXml = isAudio
    ? `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<album>
  <title>${meta.title}</title>
  <artist>${meta.creator}</artist>
  <label>${meta.creator}</label>${audioDateTags}
  <uniqueid type="humble">${meta.identifier}</uniqueid>${thumbTag}
</album>
`
    : `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<movie>
  <title>${meta.title}</title>
  <set>
    <name>${meta.series}</name>
  </set>
  <studio>${meta.creator}</studio>${videoDateTags}
  <uniqueid type="humble">${meta.identifier}</uniqueid>${thumbTag}
</movie>
`;

  await writeFileAtomic(nfoPath, nfoXml);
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

  const comicXml = `<?xml version="1.0" encoding="utf-8"?>
<ComicInfo xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <Title>${meta.title}</Title>
  <Series>${meta.series}</Series>${numberTag}
  <Publisher>${meta.creator}</Publisher>${dateTags}${webTag}
  <Notes>Humble Bundle (${meta.identifier})</Notes>
</ComicInfo>
`;
  await writeFileAtomic(xmlPath, comicXml);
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
        if (dryRun) {
          removed++;
          progress?.log(
            `[Dry Run] Would permanently delete from .trash: ${entry.path}`,
          );
        } else {
          try {
            await Deno.remove(entry.path);
            removed++;
          } catch {
            // Skip locked or permission-denied files without counting as removed
          }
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
        if (dryRun) {
          removed++;
          progress?.log(
            `[Dry Run] Would delete stale .part file: ${entry.path}`,
          );
        } else {
          try {
            await Deno.remove(entry.path);
            removed++;
          } catch {
            // Skip locked or permission-denied .part files
          }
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
  const seenPaths = new Set<string>();
  const uniqueTasks: Array<{ urlPath: string; cleanUrl: string }> = [];
  for (const ext of report.externalLinks) {
    const folder = options.bundleFolders
      ? resolve(options.downloadFolder, sanitizeFilename(ext.bundle))
      : resolve(options.downloadFolder, "External Links");
    const safeName = sanitizeFilename(`${ext.product} (${ext.label})`) ||
      sanitizeFilename(ext.product) ||
      "external_link";
    let candidatePath = resolve(folder, `${safeName}.url`);
    let suffix = 2;
    while (seenPaths.has(candidatePath.toLowerCase())) {
      candidatePath = resolve(folder, `${safeName} (${suffix++}).url`);
    }
    seenPaths.add(candidatePath.toLowerCase());
    const cleanUrl = ext.url.replace(/[\r\n]+/g, "").trim();
    if (cleanUrl) {
      uniqueTasks.push({ urlPath: candidatePath, cleanUrl });
    }
  }

  let written = 0;
  const WRITE_BATCH = 16;
  for (let i = 0; i < uniqueTasks.length; i += WRITE_BATCH) {
    const batch = uniqueTasks.slice(i, i + WRITE_BATCH);
    const results = await Promise.all(
      batch.map(async ({ urlPath, cleanUrl }) => {
        if (options.dryRun) {
          progress?.log(`[Dry Run] Would write external link: ${urlPath}`);
          return 1;
        }
        try {
          await writeFileAtomic(
            urlPath,
            `[InternetShortcut]\nURL=${cleanUrl}\n`,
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

const OPDS_MIME_BY_EXT: Record<string, string> = {
  ".epub": "application/epub+zip",
  ".pdf": "application/pdf",
  ".cbz": "application/vnd.comicbook+zip",
  ".cbr": "application/vnd.comicbook-rar",
  ".cb7": "application/x-cb7",
  ".cbt": "application/x-cbt",
  ".mobi": "application/x-mobipocket-ebook",
  ".prc": "application/x-mobipocket-ebook",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".m4b": "audio/mp4",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".zip": "application/zip",
};

function encodeRelativeHref(fromDir: string, targetPath: string): string {
  const rel = relative(resolve(fromDir), resolve(targetPath))
    .replaceAll("\\", "/");
  return rel.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

/**
 * Generates a static OPDS 1.2 Acquisition Feed (`opds.xml`) for static web servers
 * and OPDS-compatible e-readers (KOReader, Moon+ Reader, Panels, PocketBook).
 */
export function buildOpdsFeedXml(
  filteredBundles: DownloadInfo[],
  downloadFolder: string,
  title = "Humble Bundle Library",
): string {
  const updated = new Date().toISOString();
  const entries = filteredBundles.map((d) => {
    const ext = extname(d.fileName).toLowerCase();
    const mime = OPDS_MIME_BY_EXT[ext] ?? "application/octet-stream";
    const href = encodeRelativeHref(downloadFolder, d.filePath);
    const entryUpdated = isNaN(d.date.getTime())
      ? updated
      : d.date.toISOString();
    const extentAttr = d.file_size && d.file_size > 0
      ? ` length="${d.file_size}"`
      : "";
    const coverLink = d.icon
      ? `\n    <link rel="http://opds-spec.org/image" href="${
        escapeXml(d.icon)
      }" type="image/jpeg"/>`
      : "";
    const publisherTag = d.publisher
      ? `\n    <dc:publisher>${escapeXml(d.publisher)}</dc:publisher>`
      : "";

    return `  <entry>
    <id>urn:humble:${escapeXml(d.gameKey)}:${escapeXml(d.machineName)}:${
      escapeXml(d.fileName)
    }</id>
    <title>${escapeXml(d.name)}</title>
    <updated>${escapeXml(entryUpdated)}</updated>
    <author><name>${
      escapeXml(d.publisher ?? "Humble Bundle")
    }</name></author>${publisherTag}
    <category term="${escapeXml(d.bundle)}" label="${escapeXml(d.bundle)}"/>
    <summary type="text">${escapeXml(d.bundle)} (${
      escapeXml(d.structName || ext.replace(/^\./, ""))
    })</summary>${coverLink}
    <link rel="http://opds-spec.org/acquisition" href="${
      escapeXml(href)
    }" type="${mime}"${extentAttr}/>
  </entry>`;
  });

  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/terms/" xmlns:opds="http://opds-spec.org/2010/catalog">
  <id>urn:humble-dl:catalog</id>
  <title>${escapeXml(title)}</title>
  <updated>${escapeXml(updated)}</updated>
  <author><name>humblebundle-ebook-downloader</name></author>
  <link rel="self" href="opds.xml" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>
${entries.join("\n")}
</feed>
`;
}

/**
 * Exports a searchable catalog of all filtered items as `catalog.json`, `catalog.csv`,
 * and optionally a static OPDS 1.2 feed (`opds.xml`) in the download folder.
 */
export async function exportCatalog(
  filteredBundles: DownloadInfo[],
  downloadFolder: string,
  exportOpts?: { opds?: boolean },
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
  const writes: Promise<void>[] = [
    writeJsonFile(downloadFolder, "catalog.json", catalogItems),
    writeFileAtomic(csvPath, rows.join("\n")),
  ];
  if (exportOpts?.opds) {
    const opdsPath = resolve(downloadFolder, "opds.xml");
    writes.push(
      writeFileAtomic(
        opdsPath,
        buildOpdsFeedXml(filteredBundles, downloadFolder),
      ),
    );
  }
  await Promise.all(writes);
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

function extractUnredeemedKeyNames(bundle: Bundle): string[] {
  const rawTpkds = bundle.product.empty_tpkds as unknown;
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
    for (const [k, v] of Object.entries(rawTpkds as Record<string, unknown>)) {
      if (Array.isArray(v) && v.length > 0) {
        keyLabels.push(`${k} (${v.length})`);
      } else if (v && typeof v === "object") {
        keyLabels.push(k);
      }
    }
  }
  return keyLabels;
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

/**
 * Prints a chronological list of all purchased bundles with their gamekey,
 * purchase date, matched item count, total size, and local download status (`bundles` command).
 * Supports `--field <cols>` for scriptable CSV/line output or projected JSON.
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
          ...(b.subproducts ?? []).map((sp) => sp.human_name),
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
    const unredeemedKeys = extractUnredeemedKeyNames(b);
    const claimed = (b.choices_remaining ?? 0) === 0 &&
      unredeemedKeys.length === 0;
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
      claimed,
      unmigratedLegacy: isUnmigratedLegacyBundle(b),
    };
  });

  const selectedFields = options?.field?.filter(Boolean) ?? [];
  if (selectedFields.length > 0) {
    const mapField = (
      row: (typeof rows)[number],
      field: string,
    ): string | number | boolean => {
      switch (field) {
        case "key":
          return row.gameKey;
        case "name":
          return row.name;
        case "date":
          return row.date;
        case "size":
          return row.bytes;
        case "downloaded":
          return row.downloaded;
        case "total":
          return row.total;
        case "claimed":
          return row.claimed;
        case "legacy":
          return row.unmigratedLegacy;
        default:
          return "";
      }
    };

    if (jsonOutput) {
      const projected = rows.map((row) =>
        Object.fromEntries(selectedFields.map((f) => [f, mapField(row, f)]))
      );
      console.log(JSON.stringify(projected, null, 2));
      return;
    }

    for (const row of rows) {
      if (selectedFields.length === 1) {
        const val = mapField(row, selectedFields[0]);
        console.log(
          selectedFields[0] === "claimed" || selectedFields[0] === "legacy"
            ? (val ? "yes" : "no")
            : String(val),
        );
      } else {
        const cells = selectedFields.map((f) => {
          const val = mapField(row, f);
          const str = f === "claimed" || f === "legacy"
            ? (val ? "yes" : "no")
            : String(val);
          return escapeCsvCell(str);
        });
        console.log(cells.join(","));
      }
    }
    return;
  }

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

export interface BundleDetailItem {
  index: number;
  name: string;
  machineName: string;
  publisher?: string;
  platforms: string[];
  formats: string[];
  totalBytes: number;
  downloadedFiles: number;
  matchedFiles: number;
}

export interface BundleDetailsReport {
  date: string;
  gameKey: string;
  name: string;
  totalBytes: number;
  unmigratedLegacy: boolean;
  items: BundleDetailItem[];
  unredeemedKeys: string[];
}

/**
 * Inspects a single bundle (matched by positional gamekey/URL, `-k`, or unique title/prefix match)
 * and prints numbered items (`#1..#N`) matching `-i/--items` selection.
 */
export async function printBundleDetails(
  bundles: Bundle[],
  filteredBundles: DownloadInfo[],
  jsonOutput = false,
  options?: Partial<Options>,
  positionalTarget?: string,
): Promise<boolean> {
  const rawTarget = positionalTarget?.trim() ||
    options?.bundleKey?.[0]?.trim() ||
    "";
  if (!rawTarget) {
    const msg =
      "Please specify a bundle key, URL, or title (e.g. `details <gamekey>` or `-k <gamekey>`).";
    if (jsonOutput) {
      console.log(JSON.stringify({ error: msg }, null, 2));
    } else {
      console.error(red(`Error: ${msg}`));
    }
    return false;
  }

  const normalizedKey = normalizeBundleKey(rawTarget).toLowerCase();
  const lowerTarget = rawTarget.toLowerCase();

  let matched = bundles.filter((b) =>
    b.gamekey.toLowerCase() === normalizedKey ||
    b.gamekey.toLowerCase() === lowerTarget
  );
  if (matched.length === 0) {
    matched = bundles.filter((b) =>
      b.gamekey.toLowerCase().startsWith(normalizedKey) ||
      b.product.human_name.toLowerCase().includes(lowerTarget)
    );
  }

  if (matched.length === 0) {
    const msg = `No bundle found matching "${rawTarget}".`;
    if (jsonOutput) {
      console.log(JSON.stringify({ error: msg }, null, 2));
    } else {
      console.error(red(`Error: ${msg}`));
    }
    return false;
  }

  const foundItems = await checkItemsExistOnDisk(filteredBundles);
  const statusBySub = new Map<
    string,
    { matched: number; downloaded: number }
  >();
  for (let i = 0; i < filteredBundles.length; i++) {
    const dl = filteredBundles[i];
    const key = `${dl.gameKey.toLowerCase()}::${dl.machineName.toLowerCase()}`;
    const entry = statusBySub.get(key) ?? { matched: 0, downloaded: 0 };
    entry.matched++;
    if (foundItems[i]) entry.downloaded++;
    statusBySub.set(key, entry);
  }

  const reports: BundleDetailsReport[] = matched.map((bundle) => {
    const createdDate = new Date(bundle.created);
    const date = isNaN(createdDate.getTime())
      ? ""
      : createdDate.toISOString().split("T")[0];
    let bundleTotalBytes = 0;

    const items: BundleDetailItem[] = (bundle.subproducts ?? []).map(
      (sp, idx) => {
        const platforms = new Set<string>();
        const formats = new Set<string>();
        let itemBytes = 0;
        for (const dl of sp.downloads ?? []) {
          platforms.add(dl.platform);
          for (const st of dl.download_struct ?? []) {
            if (st.name) formats.add(st.name);
            itemBytes += st.file_size ?? 0;
          }
        }
        bundleTotalBytes += itemBytes;
        const stKey =
          `${bundle.gamekey.toLowerCase()}::${sp.machine_name.toLowerCase()}`;
        const local = statusBySub.get(stKey) ?? { matched: 0, downloaded: 0 };
        return {
          index: idx + 1,
          name: sp.human_name,
          machineName: sp.machine_name,
          ...(sp.payee?.human_name ? { publisher: sp.payee.human_name } : {}),
          platforms: [...platforms],
          formats: [...formats],
          totalBytes: itemBytes,
          downloadedFiles: local.downloaded,
          matchedFiles: local.matched,
        };
      },
    );

    return {
      date,
      gameKey: bundle.gamekey,
      name: bundle.product.human_name,
      totalBytes: bundleTotalBytes,
      unmigratedLegacy: isUnmigratedLegacyBundle(bundle),
      items,
      unredeemedKeys: extractUnredeemedKeyNames(bundle),
    };
  });

  if (jsonOutput) {
    console.log(
      JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2),
    );
    return true;
  }

  for (const r of reports) {
    console.log(`\n${cyan(`=== ${r.name} ===`)}`);
    console.log(
      `  Key: ${r.gameKey} | Date: ${r.date || "unknown"} | Total size: ${
        format(r.totalBytes)
      }${r.unmigratedLegacy ? ` ${cyan("[Unmigrated Legacy]")}` : ""}`,
    );
    if (r.items.length === 0) {
      console.log("  (No downloadable items)");
    } else {
      for (const item of r.items) {
        const idxStr = `#${item.index}`.padStart(4);
        const fmtStr = item.formats.length > 0
          ? item.formats.join(", ")
          : item.platforms.join(", ") || "none";
        const dlBadge = item.matchedFiles > 0
          ? (item.downloadedFiles === item.matchedFiles
            ? green(`[${item.downloadedFiles}/${item.matchedFiles}]`)
            : yellow(`[${item.downloadedFiles}/${item.matchedFiles}]`))
          : "[0/0]";
        console.log(
          `  ${idxStr} | ${dlBadge} | ${
            format(item.totalBytes).padStart(9)
          } | ${item.name} (${fmtStr})`,
        );
      }
    }
    if (r.unredeemedKeys.length > 0) {
      console.log(
        `  Unredeemed keys (${r.unredeemedKeys.length}): ${
          r.unredeemedKeys.join(", ")
        }`,
      );
    }
  }
  console.log("");
  return true;
}

export interface SearchResultEntry {
  kind: "download" | "key";
  bundle: string;
  gameKey: string;
  date: string;
  itemIndex?: number;
  product: string;
  platforms: string[];
  formats: string[];
  bytes: number;
}

/**
 * Searches across all purchased bundles, downloadable items, and unredeemed keys (`search` command).
 */
export function buildSearchResults(
  bundles: Bundle[],
  query: string,
  options?: Partial<Options>,
): SearchResultEntry[] {
  const filters = options
    ? compileItemFilters({ ...options, filter: undefined })
    : undefined;
  const keywords = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matchesKeywords = (...fields: (string | undefined)[]): boolean => {
    if (keywords.length === 0) return true;
    const haystack = fields.filter(Boolean).join(" ").toLowerCase();
    return keywords.every((kw) => haystack.includes(kw));
  };

  const results: SearchResultEntry[] = [];
  for (const b of bundles) {
    if (filters && !filters.matchesBundleKey(b.gamekey ?? "")) continue;
    const createdDate = new Date(b.created);
    if (filters && !filters.matchesDate(createdDate)) continue;
    const date = isNaN(createdDate.getTime())
      ? ""
      : createdDate.toISOString().split("T")[0];

    for (let idx = 0; idx < (b.subproducts ?? []).length; idx++) {
      const sp = b.subproducts[idx];
      const platforms = new Set<string>();
      const formats = new Set<string>();
      const filenames: string[] = [];
      let bytes = 0;
      for (const dl of sp.downloads ?? []) {
        platforms.add(dl.platform);
        for (const st of dl.download_struct ?? []) {
          if (st.name) formats.add(st.name);
          if (st.url?.web) filenames.push(st.url.web);
          bytes += st.file_size ?? 0;
        }
      }
      if (
        filters &&
        !filters.matchesText(
          b.product.human_name,
          sp.human_name,
          sp.machine_name,
        )
      ) {
        continue;
      }
      if (
        matchesKeywords(
          b.product.human_name,
          sp.human_name,
          sp.machine_name,
          sp.payee?.human_name,
          ...filenames,
        )
      ) {
        results.push({
          kind: "download",
          bundle: b.product.human_name,
          gameKey: b.gamekey,
          date,
          itemIndex: idx + 1,
          product: sp.human_name,
          platforms: [...platforms],
          formats: [...formats],
          bytes,
        });
      }
    }

    for (const keyTitle of extractUnredeemedKeyNames(b)) {
      if (
        filters &&
        !filters.matchesText(b.product.human_name, keyTitle)
      ) {
        continue;
      }
      if (matchesKeywords(b.product.human_name, keyTitle)) {
        results.push({
          kind: "key",
          bundle: b.product.human_name,
          gameKey: b.gamekey,
          date,
          product: keyTitle,
          platforms: ["key"],
          formats: [],
          bytes: 0,
        });
      }
    }
  }
  return results;
}

/**
 * Prints `search` command results as formatted rows or JSON.
 */
export function printSearchResults(
  bundles: Bundle[],
  query: string,
  jsonOutput = false,
  options?: Partial<Options>,
): void {
  const results = buildSearchResults(bundles, query, options);
  if (jsonOutput) {
    console.log(JSON.stringify(results, null, 2));
    return;
  }

  console.log(
    `\n${
      cyan(
        `=== Search Results${
          query ? ` for "${query}"` : ""
        } (${results.length}) ===`,
      )
    }`,
  );
  if (results.length === 0) {
    console.log("  No matching products or keys found.\n");
    return;
  }
  for (const r of results) {
    const tag = r.kind === "key"
      ? yellow("[KEY]")
      : green(`#${r.itemIndex ?? 0}`);
    const detail = r.kind === "key"
      ? "unredeemed key"
      : `${r.formats.join(", ") || r.platforms.join(", ")} | ${
        format(r.bytes)
      }`;
    console.log(
      `  ${
        tag.padEnd(6)
      } | ${r.product} (${detail}) — ${r.bundle} [${r.gameKey}]`,
    );
  }
  console.log("");
}

/**
 * Prints Humble Choice monthly titles (`choices` command).
 */
export function printHumbleChoices(
  choice: HumbleChoiceMonth,
  jsonOutput = false,
): void {
  if (jsonOutput) {
    console.log(JSON.stringify(choice, null, 2));
    return;
  }

  console.log(
    `\n${
      cyan(
        `=== Humble Choice (${choice.period}) — ${choice.products.length} title(s) ===`,
      )
    }`,
  );
  if (choice.products.length === 0) {
    console.log("  No titles found for this period.");
  } else {
    for (let i = 0; i < choice.products.length; i++) {
      const p = choice.products[i];
      const meta = [
        p.publisher,
        p.deliveryMethods?.length ? p.deliveryMethods.join(", ") : undefined,
      ]
        .filter(Boolean)
        .join(" | ");
      console.log(
        `  ${String(i + 1).padStart(2)}. ${p.title}${meta ? ` (${meta})` : ""}`,
      );
    }
  }
  console.log(
    `\n  Keys and reveal state: https://www.humblebundle.com/home/keys\n`,
  );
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
      !filters.matchesText(
        b.product.human_name,
        b.product.machine_name,
        ...(b.subproducts ?? []).map((sp) => sp.human_name),
      )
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
  const filters = compileItemFilters(options);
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
    if (
      !filters.matchesBundleKey(b.gamekey) ||
      !filters.matchesDate(createdDate) ||
      !filters.matchesText(
        b.product.human_name,
        b.product.machine_name,
        ...(b.subproducts ?? []).map((sp) => sp.human_name),
      )
    ) {
      continue;
    }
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

  // Check disk presence for ALL filtered items so files deleted from disk while still in
  // checksums.json are accurately reported as pending downloads.
  const existingItems = await checkItemsExistOnDisk(filteredBundles);
  let pendingBytes = 0;
  for (let i = 0; i < filteredBundles.length; i++) {
    const item = filteredBundles[i];
    if (!existingItems[i]) {
      pendingBytes += item.file_size ?? 0;
      newDownloads.push({
        bundle: item.bundle,
        fileName: item.fileName,
        filePath: item.filePath,
      });
      continue;
    }

    const cacheKey = getChecksumCacheKey(
      item.filePath,
      item.fileName,
      options.downloadFolder,
    );
    const cached = checksums[cacheKey] ?? checksums[item.fileName];
    if (cached && hasExpectedHash(item)) {
      const expectedFp = getExpectedApiHashFingerprint(item);
      const skipRecordedMismatch = Boolean(
        cached.hashErrors &&
          cached.hashErrors > 0 &&
          cached.acceptedApiMismatch !== false &&
          (!cached.failedApiHash || cached.failedApiHash === expectedFp),
      );
      const hashChanged = !skipRecordedMismatch &&
        !isHashVerified(item, cached);
      if (hashChanged) {
        pendingBytes += item.file_size ?? 0;
        changedDownloads.push({
          bundle: item.bundle,
          fileName: item.fileName,
          filePath: item.filePath,
        });
      }
    }
  }

  const removedFiles: string[] = [];
  if (!filters.hasSubsetFilter) {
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
    writeRawStdout(`${JSON.stringify(report, null, 2)}\n`);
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

  log(`New Files to Download:  ${green(newDownloads.length.toString())}`);
  log(`Changed Hashes/Files:   ${yellow(changedDownloads.length.toString())}`);
  if (pendingBytes > 0) {
    log(`Pending Transfer Size:  ${cyan(format(pendingBytes))}`);
  }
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
  if (totals.verifyBreakdown) {
    const { missing, checksum, corrupt } = totals.verifyBreakdown;
    if (missing > 0 || checksum > 0 || corrupt > 0) {
      console.log(
        `Verify Issues:       ${
          yellow(
            `${missing} missing, ${checksum} hash mismatch, ${corrupt} corrupt`,
          )
        }`,
      );
    }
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

/**
 * Returns available free disk space (in bytes) for the filesystem containing `targetDir`,
 * or `undefined` if it cannot be queried on the current platform.
 */
export async function getAvailableDiskSpaceBytes(
  targetDir: string,
): Promise<number | undefined> {
  let probeDir = resolve(targetDir);
  while (true) {
    try {
      const st = await Deno.stat(probeDir);
      if (st.isDirectory) break;
    } catch {
      // Walk up to existing parent
    }
    const parent = dirname(probeDir);
    if (parent === probeDir) break;
    probeDir = parent;
  }

  if (Deno.build.os === "windows") {
    try {
      const driveMatch = probeDir.match(/^([a-zA-Z]):/);
      const driveLetter = driveMatch?.[1];
      if (!driveLetter) return undefined;
      const { success, stdout } = await new Deno.Command("powershell", {
        args: [
          "-NoProfile",
          "-Command",
          `(Get-PSDrive -Name '${driveLetter}').Free`,
        ],
        stdout: "piped",
        stderr: "null",
      }).output();
      if (!success) return undefined;
      const free = Number(new TextDecoder().decode(stdout).trim());
      return Number.isFinite(free) && free >= 0 ? free : undefined;
    } catch {
      return undefined;
    }
  }

  try {
    const { success, stdout } = await new Deno.Command("df", {
      args: ["-kP", probeDir],
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!success) return undefined;
    const lines = new TextDecoder().decode(stdout).trim().split(/\r?\n/);
    if (lines.length < 2) return undefined;
    const cols = lines[lines.length - 1].trim().split(/\s+/);
    // POSIX `df -kP`: Filesystem 1024-blocks Used Available Capacity Mounted-on
    const availKb = Number(cols[3]);
    return Number.isFinite(availKb) && availKb >= 0
      ? availKb * 1024
      : undefined;
  } catch {
    return undefined;
  }
}

export interface DoctorCheckItem {
  name: string;
  status: "ok" | "warn" | "error";
  detail: string;
}

export interface DoctorReport {
  healthy: boolean;
  downloadFolder: string;
  checks: DoctorCheckItem[];
}

/**
 * Runs local health diagnostics for the `doctor` command: validates folder access,
 * auth cookie presence & expiry, JSON cache integrity, orphaned `.part` / `.trash` files,
 * advisory lockfile state, and available disk space.
 */
export async function runDoctorDiagnostics(
  options: Options,
  cookieExpiry?: CookieExpiryInfo,
): Promise<DoctorReport> {
  const checks: DoctorCheckItem[] = [];
  const rootDir = resolve(options.downloadFolder);

  // 1. Download folder existence & writability
  try {
    const st = await Deno.stat(rootDir);
    if (!st.isDirectory) {
      checks.push({
        name: "downloadFolder",
        status: "error",
        detail: `${rootDir} exists but is not a directory`,
      });
    } else {
      const probePath = resolve(
        rootDir,
        `.doctor-probe-${crypto.randomUUID().slice(0, 6)}.tmp`,
      );
      try {
        await Deno.writeTextFile(probePath, "ok");
        await Deno.remove(probePath);
        checks.push({
          name: "downloadFolder",
          status: "ok",
          detail: `${rootDir} is readable and writable`,
        });
      } catch (err) {
        checks.push({
          name: "downloadFolder",
          status: "error",
          detail: `Directory is not writable: ${
            err instanceof Error ? err.message : String(err)
          }`,
        });
      }
    }
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      checks.push({
        name: "downloadFolder",
        status: "warn",
        detail: `${rootDir} does not exist yet (will be created on sync)`,
      });
    } else {
      checks.push({
        name: "downloadFolder",
        status: "error",
        detail: `Cannot access ${rootDir}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      });
    }
  }

  // 2. Authentication token & cookie expiry
  if (!options.authToken) {
    checks.push({
      name: "authToken",
      status: "warn",
      detail: "No auth token or cookie.txt detected (offline commands only)",
    });
  } else if (
    cookieExpiry?.hasExpiredAuthCookie && !cookieExpiry.earliestAuthExpiresAt
  ) {
    checks.push({
      name: "authToken",
      status: "error",
      detail: "Auth cookie in cookie.txt is already expired — refresh cookies",
    });
  } else if (cookieExpiry?.earliestAuthExpiresAt) {
    const hoursLeft = Math.round(
      (cookieExpiry.earliestAuthExpiresAt.getTime() - Date.now()) / 3600_000,
    );
    checks.push({
      name: "authToken",
      status: hoursLeft <= 48 ? "warn" : "ok",
      detail:
        `Auth cookie valid (~${hoursLeft}h remaining, expires ${cookieExpiry.earliestAuthExpiresAt.toISOString()})`,
    });
  } else {
    checks.push({
      name: "authToken",
      status: "ok",
      detail:
        "Auth cookie/token present (use --check-auth for live verification)",
    });
  }

  // 3. JSON state files integrity
  const jsonChecks: Array<{ file: string; expectArray?: boolean }> = [
    { file: cacheFileName },
    { file: "bundles.json", expectArray: true },
    { file: optionsFileName },
    { file: "failed.json", expectArray: true },
  ];
  for (const jc of jsonChecks) {
    const filePath = resolve(rootDir, jc.file);
    const res = await readJsonFileStrict<unknown>(filePath);
    if (!res.exists) {
      checks.push({
        name: jc.file,
        status: "ok",
        detail: "Not present",
      });
    } else if (res.error) {
      checks.push({
        name: jc.file,
        status: "error",
        detail: `Corrupt JSON: ${res.error}`,
      });
    } else if (jc.expectArray && !Array.isArray(res.data)) {
      checks.push({
        name: jc.file,
        status: "error",
        detail: "Expected JSON array",
      });
    } else {
      const count = Array.isArray(res.data)
        ? res.data.length
        : (res.data && typeof res.data === "object"
          ? Object.keys(res.data).length
          : 0);
      const isFailedWarn = jc.file === "failed.json" && count > 0;
      checks.push({
        name: jc.file,
        status: isFailedWarn ? "warn" : "ok",
        detail: isFailedWarn
          ? `${count} failed item(s) pending (run with --retry-failed)`
          : `Valid JSON (${count} entries)`,
      });
    }
  }

  // 4. Advisory lockfile check
  const lockPath = resolve(rootDir, LOCK_FILE_NAME);
  const lockRes = await readJsonFileStrict<
    { pid?: number; createdAt?: string }
  >(
    lockPath,
  );
  if (lockRes.exists) {
    checks.push({
      name: "lockfile",
      status: "warn",
      detail: `Active or stale lockfile present at ${lockPath} (PID ${
        lockRes.data?.pid ?? "unknown"
      })`,
    });
  } else {
    checks.push({
      name: "lockfile",
      status: "ok",
      detail: "No lockfile present",
    });
  }

  // 5. Orphaned .part files and .trash usage
  let partCount = 0;
  let partBytes = 0;
  let trashCount = 0;
  let trashBytes = 0;
  try {
    for await (
      const entry of walk(rootDir, {
        includeDirs: false,
        includeSymlinks: false,
        exts: [".part"],
        skip: [/[\\/]\.trash([\\/]|$)/i],
      })
    ) {
      partCount++;
      try {
        partBytes += (await Deno.stat(entry.path)).size;
      } catch {
        // ignore
      }
    }
  } catch {
    // folder may not exist
  }
  checks.push({
    name: "partFiles",
    status: partCount > 0 ? "warn" : "ok",
    detail: partCount > 0
      ? `${partCount} incomplete .part file(s) (${format(partBytes)})`
      : "No orphaned .part files",
  });

  try {
    const trashRoot = resolve(rootDir, ".trash");
    const st = await Deno.stat(trashRoot);
    if (st.isDirectory) {
      for await (
        const entry of walk(trashRoot, {
          includeDirs: false,
          includeSymlinks: false,
        })
      ) {
        trashCount++;
        try {
          trashBytes += (await Deno.stat(entry.path)).size;
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // no .trash dir
  }
  checks.push({
    name: "trash",
    status: "ok",
    detail: trashCount > 0
      ? `${trashCount} trashed file(s) (${format(trashBytes)})`
      : "Trash empty",
  });

  // 6. Free disk space check
  const freeBytes = await getAvailableDiskSpaceBytes(rootDir);
  const minFreeBytes = parseSize(options.minFreeSpace);
  if (freeBytes === undefined) {
    checks.push({
      name: "diskSpace",
      status: "warn",
      detail: "Could not determine free disk space",
    });
  } else if (minFreeBytes !== undefined && freeBytes < minFreeBytes) {
    checks.push({
      name: "diskSpace",
      status: "error",
      detail: `${format(freeBytes)} free is below --min-free-space (${
        format(minFreeBytes)
      })`,
    });
  } else {
    checks.push({
      name: "diskSpace",
      status: freeBytes < 100 * 1024 * 1024 ? "warn" : "ok",
      detail: `${format(freeBytes)} available`,
    });
  }

  const healthy = !checks.some((c) => c.status === "error");
  const report: DoctorReport = {
    healthy,
    downloadFolder: rootDir,
    checks,
  };

  if (options.json) {
    writeRawStdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    console.log(`\n${cyan("=== Humble Bundle Downloader Diagnostics ===")}`);
    for (const check of checks) {
      const badge = check.status === "ok"
        ? green("[OK]  ")
        : check.status === "warn"
        ? yellow("[WARN]")
        : red("[ERR] ");
      console.log(`  ${badge} ${check.name.padEnd(16)} ${check.detail}`);
    }
    console.log("");
  }

  return report;
}

export interface ExportSumsResult {
  writtenFiles: string[];
  sha1Count: number;
  md5Count: number;
}

function formatGnuChecksumLine(hash: string, relPosix: string): string {
  const normalizedHash = hash.trim().toLowerCase();
  if (relPosix.includes("\\") || relPosix.includes("\n")) {
    const escaped = relPosix
      .replaceAll("\\", "\\\\")
      .replaceAll("\n", "\\n");
    return `\\${normalizedHash}  ${escaped}\n`;
  }
  return `${normalizedHash}  ${relPosix}\n`;
}

/**
 * Exports GNU coreutils-compatible `SHA1SUMS` and/or `MD5SUMS` manifests
 * for verified files present on disk inside `downloadFolder`.
 */
export async function exportChecksumManifests(
  checksums: Record<string, Checksums>,
  downloadFolder: string,
  algo: "sha1" | "md5" | "both",
  dryRun = false,
  progress?: MultiBarWrapper,
): Promise<ExportSumsResult> {
  const rootDir = resolve(downloadFolder);
  const wantSha1 = algo === "sha1" || algo === "both";
  const wantMd5 = algo === "md5" || algo === "both";

  const sha1Rows: Array<{ rel: string; hash: string }> = [];
  const md5Rows: Array<{ rel: string; hash: string }> = [];

  for await (
    const file of walkExistingFiles({ downloadFolder: rootDir } as Options)
  ) {
    const cacheKey = getChecksumCacheKey(file.path, file.name, rootDir);
    const entry = checksums[cacheKey] ?? checksums[file.name];
    if (!entry) continue;
    let stat: Deno.FileInfo;
    try {
      stat = await Deno.stat(file.path);
      if (!stat.isFile) continue;
    } catch {
      continue;
    }
    if (
      entry.verifiedSize !== undefined &&
      entry.verifiedSize !== stat.size
    ) {
      continue;
    }
    const relPosix = relative(rootDir, file.path).replaceAll("\\", "/");
    if (wantSha1 && entry.sha1) {
      sha1Rows.push({ rel: relPosix, hash: entry.sha1 });
    }
    if (wantMd5 && entry.md5) {
      md5Rows.push({ rel: relPosix, hash: entry.md5 });
    }
  }

  const byRel = (a: { rel: string }, b: { rel: string }) =>
    a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;
  sha1Rows.sort(byRel);
  md5Rows.sort(byRel);

  const writtenFiles: string[] = [];

  if (wantSha1) {
    const target = resolve(rootDir, "SHA1SUMS");
    const content = sha1Rows
      .map((r) => formatGnuChecksumLine(r.hash, r.rel))
      .join("");
    if (dryRun) {
      progressLog(
        progress,
        `[Dry Run] Would write ${target} (${sha1Rows.length} entries)`,
      );
    } else {
      await writeFileAtomic(target, content);
      progressLog(
        progress,
        `Exported ${sha1Rows.length} SHA-1 checksum(s) to ${target}`,
      );
    }
    writtenFiles.push(target);
  }

  if (wantMd5) {
    const target = resolve(rootDir, "MD5SUMS");
    const content = md5Rows
      .map((r) => formatGnuChecksumLine(r.hash, r.rel))
      .join("");
    if (dryRun) {
      progressLog(
        progress,
        `[Dry Run] Would write ${target} (${md5Rows.length} entries)`,
      );
    } else {
      await writeFileAtomic(target, content);
      progressLog(
        progress,
        `Exported ${md5Rows.length} MD5 checksum(s) to ${target}`,
      );
    }
    writtenFiles.push(target);
  }

  return {
    writtenFiles,
    sha1Count: sha1Rows.length,
    md5Count: md5Rows.length,
  };
}

export interface DuplicateFileEntry {
  path: string;
  relativePath: string;
  size: number;
  hardlinked: boolean;
}

export interface DuplicateGroup {
  hash: string;
  algorithm: "sha1" | "md5";
  size: number;
  files: DuplicateFileEntry[];
  wastedBytes: number;
  deduplicatedCount: number;
}

export interface DuplicatesReport {
  totalFilesScanned: number;
  duplicateGroups: DuplicateGroup[];
  totalDuplicateFiles: number;
  wastedBytes: number;
  reclaimedBytes: number;
  hardlinkedFiles: number;
  dryRun: boolean;
}

/**
 * Scans `downloadFolder` for identical files (using cached checksums plus on-demand hashing
 * for size-colliding uncached files), detects already-hardlinked files via `(dev, ino)`,
 * and optionally replaces duplicate copies with hardlinks when `options.dedupDisk` is enabled.
 */
export async function findAndDedupDuplicates(
  checksums: Record<string, Checksums>,
  downloadFolder: string,
  options: Options,
  progress?: MultiBarWrapper,
): Promise<DuplicatesReport> {
  const rootDir = resolve(downloadFolder);
  interface ScannedFile {
    path: string;
    relativePath: string;
    size: number;
    dev: number | null;
    ino: number | null;
    sha1?: string;
    md5?: string;
  }

  const scanned: ScannedFile[] = [];
  const sizeCounts = new Map<number, number>();

  for await (
    const file of walkExistingFiles({ ...options, downloadFolder: rootDir })
  ) {
    let stat: Deno.FileInfo;
    try {
      stat = await Deno.stat(file.path);
      if (!stat.isFile || stat.size === 0) continue;
    } catch {
      continue;
    }
    const cacheKey = getChecksumCacheKey(file.path, file.name, rootDir);
    const cached = checksums[cacheKey] ?? checksums[file.name];
    const cacheValid = Boolean(
      cached &&
        (cached.verifiedSize === undefined ||
          cached.verifiedSize === stat.size),
    );
    scanned.push({
      path: file.path,
      relativePath: relative(rootDir, file.path).replaceAll("\\", "/"),
      size: stat.size,
      dev: stat.dev,
      ino: stat.ino,
      sha1: cacheValid && cached?.sha1 ? cached.sha1.toLowerCase() : undefined,
      md5: cacheValid && cached?.md5 ? cached.md5.toLowerCase() : undefined,
    });
    sizeCounts.set(stat.size, (sizeCounts.get(stat.size) ?? 0) + 1);
  }

  // Only hash files whose size collides with at least one other file and that lack a SHA-1
  const needHash = scanned.filter(
    (f) => (sizeCounts.get(f.size) ?? 0) >= 2 && !f.sha1 && !f.md5,
  );
  // Also compute SHA-1 for same-size files where some have SHA-1 and others only have MD5
  const sizesWithSha1 = new Set(
    scanned.filter((f) => Boolean(f.sha1)).map((f) => f.size),
  );
  const needSha1Upgrade = scanned.filter(
    (f) =>
      (sizeCounts.get(f.size) ?? 0) >= 2 &&
      !f.sha1 &&
      Boolean(f.md5) &&
      sizesWithSha1.has(f.size),
  );
  const toHash = [...needHash, ...needSha1Upgrade];

  const HASH_BATCH = Math.max(1, Math.min(options.parallel || 4, 8));
  for (let i = 0; i < toHash.length; i += HASH_BATCH) {
    const batch = toHash.slice(i, i + HASH_BATCH);
    await Promise.all(
      batch.map(async (f) => {
        try {
          const handle = await Deno.open(f.path, { read: true });
          try {
            const digest = await computeFileHash(handle.readable, {
              sha1: true,
              md5: false,
            });
            if (digest.sha1) f.sha1 = digest.sha1.toLowerCase();
          } finally {
            try {
              handle.close();
            } catch {
              // Readable stream already closed handle
            }
          }
        } catch {
          // Ignore unreadable file
        }
      }),
    );
  }

  const byHashKey = new Map<
    string,
    { algorithm: "sha1" | "md5"; hash: string; files: ScannedFile[] }
  >();
  for (const f of scanned) {
    const algorithm: "sha1" | "md5" | undefined = f.sha1
      ? "sha1"
      : f.md5
      ? "md5"
      : undefined;
    const hash = f.sha1 ?? f.md5;
    if (!algorithm || !hash) continue;
    const key = `${algorithm}:${hash}`;
    let group = byHashKey.get(key);
    if (!group) {
      group = { algorithm, hash, files: [] };
      byHashKey.set(key, group);
    }
    group.files.push(f);
  }

  const duplicateGroups: DuplicateGroup[] = [];
  let totalDuplicateFiles = 0;
  let totalWastedBytes = 0;
  let reclaimedBytes = 0;
  let hardlinkedFiles = 0;
  const dryRun = Boolean(options.dryRun);

  for (const group of byHashKey.values()) {
    if (group.files.length < 2) continue;
    group.files.sort((a, b) =>
      a.relativePath < b.relativePath
        ? -1
        : a.relativePath > b.relativePath
        ? 1
        : 0
    );

    const canonical = group.files[0];
    const seenInodes = new Set<string>();
    if (canonical.dev !== null && canonical.ino !== null) {
      seenInodes.add(`${canonical.dev}:${canonical.ino}`);
    }

    const entries: DuplicateFileEntry[] = [
      {
        path: canonical.path,
        relativePath: canonical.relativePath,
        size: canonical.size,
        hardlinked: false,
      },
    ];
    let groupWasted = 0;
    let groupDeduped = 0;

    for (let i = 1; i < group.files.length; i++) {
      const dup = group.files[i];
      const inodeKey = dup.dev !== null && dup.ino !== null
        ? `${dup.dev}:${dup.ino}`
        : undefined;
      const alreadyHardlinked = Boolean(inodeKey && seenInodes.has(inodeKey));

      if (!alreadyHardlinked) {
        totalDuplicateFiles++;
        groupWasted += dup.size;
        totalWastedBytes += dup.size;

        if (options.dedupDisk) {
          if (dryRun) {
            groupDeduped++;
            hardlinkedFiles++;
            reclaimedBytes += dup.size;
            progressLog(
              progress,
              `[Dry Run] Would hardlink duplicate: ${dup.relativePath} -> ${canonical.relativePath}`,
            );
          } else {
            const tmpLink = `${dup.path}.${
              crypto.randomUUID().slice(0, 8)
            }.hlink.tmp`;
            try {
              await Deno.link(canonical.path, tmpLink);
              await Deno.rename(tmpLink, dup.path);
              groupDeduped++;
              hardlinkedFiles++;
              reclaimedBytes += dup.size;
              entries.push({
                path: dup.path,
                relativePath: dup.relativePath,
                size: dup.size,
                hardlinked: true,
              });
              continue;
            } catch (err) {
              await Deno.remove(tmpLink).catch(() => {});
              progressLog(
                progress,
                yellow(
                  `Warning: Could not hardlink ${dup.relativePath}: ${
                    err instanceof Error ? err.message : String(err)
                  }`,
                ),
              );
            }
          }
        }
      }

      if (inodeKey) seenInodes.add(inodeKey);
      entries.push({
        path: dup.path,
        relativePath: dup.relativePath,
        size: dup.size,
        hardlinked: alreadyHardlinked,
      });
    }

    duplicateGroups.push({
      hash: group.hash,
      algorithm: group.algorithm,
      size: canonical.size,
      files: entries,
      wastedBytes: groupWasted,
      deduplicatedCount: groupDeduped,
    });
  }

  duplicateGroups.sort((a, b) =>
    b.wastedBytes - a.wastedBytes || b.size - a.size
  );

  const report: DuplicatesReport = {
    totalFilesScanned: scanned.length,
    duplicateGroups,
    totalDuplicateFiles,
    wastedBytes: totalWastedBytes,
    reclaimedBytes,
    hardlinkedFiles,
    dryRun,
  };

  if (options.json) {
    writeRawStdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    console.log(`\n${cyan("=== Duplicate Files Report ===")}`);
    console.log(`  Files scanned     : ${scanned.length}`);
    console.log(`  Duplicate groups  : ${duplicateGroups.length}`);
    console.log(`  Unlinked copies   : ${totalDuplicateFiles}`);
    console.log(`  Wasted disk space : ${format(totalWastedBytes)}`);
    if (options.dedupDisk) {
      console.log(
        `  ${
          dryRun ? "Would hardlink   " : "Hardlinked       "
        } : ${hardlinkedFiles} file(s) (${format(reclaimedBytes)} ${
          dryRun ? "reclaimable" : "reclaimed"
        })`,
      );
    }
    for (const grp of duplicateGroups.slice(0, 25)) {
      console.log(
        `\n  ${yellow(`${grp.algorithm}:${grp.hash.slice(0, 12)}`)} (${
          format(grp.size)
        } each, ${format(grp.wastedBytes)} wasted):`,
      );
      for (let i = 0; i < grp.files.length; i++) {
        const f = grp.files[i];
        const tag = i === 0
          ? green("[keep]")
          : f.hardlinked
          ? cyan("[link]")
          : red("[dup] ");
        console.log(`    ${tag} ${f.relativePath}`);
      }
    }
    if (duplicateGroups.length > 25) {
      console.log(
        `\n  ... and ${
          duplicateGroups.length - 25
        } more duplicate group(s) (use --json for full output).`,
      );
    }
    if (totalWastedBytes > 0 && !options.dedupDisk) {
      console.log(
        `\n  Tip: Re-run with ${
          cyan("--dedup-disk")
        } to replace duplicate copies with hardlinks.`,
      );
    }
    console.log("");
  }

  return report;
}
