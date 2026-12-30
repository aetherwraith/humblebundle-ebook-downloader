import { yellow } from "@std/fmt/colors";
import { basename, dirname, extname, relative, resolve } from "@std/path";
import { getExtractedDirPath, isExtractableArchive } from "./archives.ts";
import {
  ensureDirCached,
  IS_CASE_INSENSITIVE_FS,
  normalizeFsKey,
  renameWithWindowsRetry,
} from "./fsStore.ts";
import { replaceFileExtension, stripFileExtension } from "./generic.ts";
import {
  createStreamHasher,
  hashFileDirect,
  ONE_SHOT_HASH_MAX_BYTES,
} from "./hasher.ts";
import { MultiBarWrapper, progressDebug } from "./progressWrapper.ts";
import { unwrapChecksumsMap } from "./sqliteCatalog.ts";
import type { CryptoWorkerPool } from "./workerPool.ts";

import { DownloadInfo, Totals } from "../types/general.ts";
import { Checksums } from "../types/bundle.ts";

export interface HashOptions {
  sha1?: boolean;
  md5?: boolean;
}

/**
 * Returns true if the download metadata includes a non-empty expected SHA-1 or MD5 hash.
 */
export function hasExpectedHash(
  download: Pick<DownloadInfo, "sha1" | "md5">,
): boolean {
  return Boolean(download.sha1?.trim() || download.md5?.trim());
}

/**
 * Returns a normalized fingerprint of a download's expected API hashes (`sha1|md5`).
 */
export function getExpectedApiHashFingerprint(
  download: Pick<DownloadInfo, "sha1" | "md5">,
): string {
  return `${download.sha1?.trim().toLowerCase() ?? ""}|${
    download.md5?.trim().toLowerCase() ?? ""
  }`;
}

let cachedRawDownloadFolder: string | undefined;
let cachedResolvedDownloadFolder = "";

function resolveDownloadFolderFast(downloadFolder: string): string {
  if (downloadFolder === cachedRawDownloadFolder) {
    return cachedResolvedDownloadFolder;
  }
  cachedRawDownloadFolder = downloadFolder;
  cachedResolvedDownloadFolder = resolve(downloadFolder);
  return cachedResolvedDownloadFolder;
}

/**
 * Determines which hash algorithm(s) to compute on the hot path for `download`.
 * When a 40-char SHA-1 is present (even alongside a 32-char MD5), hashes SHA-1 ONLY
 * first to maximize hardware SHA-1 throughput (~4x faster than dual SHA-1+MD5);
 * callers invoke `verifyHashWithLazyMd5Fallback` if SHA-1 mismatches so Humble's
 * occasional stale-SHA1 / valid-MD5 entries still verify cleanly.
 */
export function getRequiredHashOptions(
  download: Pick<DownloadInfo, "sha1" | "md5">,
): HashOptions {
  const expSha1Len = download.sha1?.trim().length ?? 0;
  const expMd5Len = download.md5?.trim().length ?? 0;
  const has40CharSha1 = expSha1Len === 40 || expMd5Len === 40;
  const has32CharMd5 = expMd5Len === 32 || expSha1Len === 32;

  if (has40CharSha1) {
    return { sha1: true, md5: false };
  }
  if (has32CharMd5) {
    return { sha1: false, md5: true };
  }
  // No expected hashes (or unusual lengths): default to fast hardware SHA-1
  return { sha1: true, md5: false };
}

/**
 * Checks whether `download` has an expected 32-char MD5 hash that could still
 * satisfy verification if a SHA-1-only hot-path check did not match.
 */
export function hasExpectedMd5(
  download: Pick<DownloadInfo, "sha1" | "md5">,
): boolean {
  const expSha1Len = download.sha1?.trim().length ?? 0;
  const expMd5Len = download.md5?.trim().length ?? 0;
  return expMd5Len === 32 || expSha1Len === 32;
}

/**
 * Verifies `hash` against `download`, lazily computing MD5 from `filePath` when
 * a SHA-1-only check failed AND Humble also provided an expected MD5 hash
 * (handles Humble's occasional stale-SHA1 / valid-MD5 entries without paying
 * software MD5 cost on the 99%+ of files where SHA-1 matches).
 */
export async function verifyHashWithLazyMd5Fallback(
  download: Pick<DownloadInfo, "sha1" | "md5" | "fileName">,
  filePath: string,
  fileSize: number,
  hash: Checksums,
  progress: MultiBarWrapper,
  totals?: Totals,
  workerPool?: CryptoWorkerPool,
): Promise<{ verified: boolean; hash: Checksums; computedMd5?: boolean }> {
  if (!hasExpectedHash(download)) return { verified: true, hash };
  if (isHashVerified(download, hash)) return { verified: true, hash };

  if (!hash.md5 && hasExpectedMd5(download)) {
    progressDebug(
      progress,
      `SHA-1 did not match for ${download.fileName}; computing fallback MD5 check`,
    );
    const md5Res = workerPool
      ? await workerPool.hashFile(filePath, fileSize, {
        sha1: false,
        md5: true,
      })
      : await checksum(filePath, progress, fileSize, {
        sha1: false,
        md5: true,
      });
    if (totals) totals.checksums++;
    const merged: Checksums = { ...hash, md5: md5Res.md5 };
    return {
      verified: isHashVerified(download, merged),
      hash: merged,
      computedMd5: true,
    };
  }

  return { verified: false, hash };
}

/**
 * Returns the canonical cache key for a file (relative path from downloadFolder if provided,
 * otherwise fileName).
 */
export function getChecksumCacheKey(
  filePath: string,
  fileName: string,
  downloadFolder?: string,
): string {
  if (downloadFolder) {
    const rel = relative(
      resolveDownloadFolderFast(downloadFolder),
      resolve(filePath),
    );
    if (
      rel && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\")
    ) {
      return rel.replace(/\\/g, "/");
    }
  }
  return fileName;
}

/**
 * Computes SHA-1 and/or MD5 hashes from a readable byte stream in a single pass
 * without `ReadableStream.tee()`, using hardware-accelerated SHA-1 (OpenSSL FFI when
 * available) and native Rust MD5 (`node:crypto`).
 *
 * @param stream ReadableStream of file chunks
 * @param hashOptions Optional flags indicating which hashes to compute (defaults to both)
 * @returns Object containing requested hex-encoded sha1 and/or md5 hashes
 */
export async function computeFileHash(
  stream: ReadableStream<Uint8Array>,
  hashOptions: HashOptions = { sha1: true, md5: true },
): Promise<Checksums> {
  const hasher = createStreamHasher(hashOptions);
  const reader = stream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        hasher.update(value);
      }
    }
    return await hasher.digest();
  } catch (err) {
    hasher.dispose();
    await reader.cancel(err).catch(() => {});
    throw err;
  } finally {
    hasher.dispose();
    reader.releaseLock();
  }
}

/**
 * Calculates the checksum of a file on disk while displaying progress.
 * Uses a fast single-read hardware WebCrypto/OpenSSL path for files <= 16 MiB
 * and a direct 1 MiB reusable-buffer read loop for larger files.
 *
 * @param file Absolute or relative path to the file
 * @param progress MultiBarWrapper instance to display hashing progress
 * @param knownSize Optional pre-stat'd file size in bytes
 * @param hashOptions Optional flags indicating which hashes to compute
 * @returns Object containing sha1 and/or md5 hashes
 */
export async function checksum(
  file: string,
  progress: MultiBarWrapper,
  knownSize?: number,
  hashOptions?: HashOptions,
): Promise<Checksums> {
  const filePath = resolve(file);
  const size = knownSize ?? (await Deno.stat(filePath)).size;

  if (size <= ONE_SHOT_HASH_MAX_BYTES) {
    return await hashFileDirect(filePath, size, hashOptions);
  }

  const bar = progress?.create
    ? progress.create(size, 0, {
      file: `${yellow("Hashing")} ${file}`,
      type: "bytes",
    })
    : undefined;
  try {
    return await hashFileDirect(
      filePath,
      size,
      hashOptions,
      (_delta, total) => {
        bar?.update(total);
      },
    );
  } finally {
    if (bar && progress?.remove) {
      progress.remove(bar);
    }
  }
}

/**
 * Checks if a downloaded file already exists on disk and matches the expected checksums.
 * Uses cached checksums if available to avoid redundant disk reads.
 * If a file previously completed downloading with an API checksum mismatch (`hashErrors > 0`),
 * verifies that the file on disk still matches that verified download (by size and hash)
 * so it is not endlessly re-downloaded on subsequent runs.
 *
 * @param download Download item metadata
 * @param checksums In-memory checksum cache dictionary
 * @param progress Progress bar wrapper for logging
 * @param totals Totals accumulator
 * @param downloadFolder Optional root download folder for relative path cache keys
 * @returns True if the file exists and passes hash verification
 */
/**
 * Checks whether a `.cbr` item was converted to a sibling `.cbz` via `cbr2cbz --delete-original`
 * whose recorded `originalApiHash` still matches the expected Humble Bundle API hash.
 */
export async function resolveConvertedCbzSibling(
  download: DownloadInfo,
  rawCache: Record<string, Checksums>,
  downloadFolder?: string,
): Promise<
  | {
    cbzPath: string;
    cbzCacheKey: string;
    entry: Checksums;
    stat: Deno.FileInfo;
  }
  | undefined
> {
  if (!download.filePath.toLowerCase().endsWith(".cbr")) return undefined;
  const cbzPath = resolve(replaceFileExtension(download.filePath, ".cbz"));
  const cbzBase = basename(cbzPath);
  const cbzCacheKey = getChecksumCacheKey(cbzPath, cbzBase, downloadFolder);
  const entry = rawCache[cbzCacheKey] ?? rawCache[cbzBase];
  if (!entry?.originalApiHash) return undefined;
  const expectedFp = getExpectedApiHashFingerprint(download);
  if (expectedFp && entry.originalApiHash !== expectedFp) return undefined;
  try {
    const stat = await Deno.stat(cbzPath);
    if (!stat.isFile || stat.size === 0) return undefined;
    return { cbzPath, cbzCacheKey, entry, stat };
  } catch {
    return undefined;
  }
}

export async function checkSignatureMatch(
  download: DownloadInfo,
  checksums: Record<string, Checksums>,
  progress: MultiBarWrapper,
  totals: Totals,
  downloadFolder?: string,
  workerPool?: CryptoWorkerPool,
): Promise<boolean> {
  const rawCache = unwrapChecksumsMap(checksums);
  let stat: Deno.FileInfo;
  try {
    stat = await Deno.stat(download.filePath);
    if (!stat.isFile) return false;
  } catch {
    // Recognize sibling `.cbz` produced by `cbr2cbz --delete-original`
    const converted = await resolveConvertedCbzSibling(
      download,
      rawCache,
      downloadFolder,
    );
    if (!converted) return false;
    const fileMtime = converted.stat.mtime?.getTime();
    if (
      converted.entry.verifiedSize === converted.stat.size &&
      (converted.entry.verifiedMtime === undefined ||
        fileMtime === undefined ||
        converted.entry.verifiedMtime === fileMtime)
    ) {
      return true;
    }
    if (
      converted.entry.verifiedSize === converted.stat.size &&
      converted.entry.sha1
    ) {
      const diskSha = workerPool
        ? await workerPool.hashFile(converted.cbzPath, converted.stat.size, {
          sha1: true,
          md5: false,
        })
        : await checksum(converted.cbzPath, progress, converted.stat.size, {
          sha1: true,
          md5: false,
        });
      totals.checksums++;
      if (diskSha.sha1 === converted.entry.sha1) {
        checksums[converted.cbzCacheKey] = {
          ...converted.entry,
          verifiedSize: converted.stat.size,
          ...(fileMtime !== undefined ? { verifiedMtime: fileMtime } : {}),
        };
        return true;
      }
    }
    return false;
  }

  const cacheKey = getChecksumCacheKey(
    download.filePath,
    download.fileName,
    downloadFolder,
  );
  const previousEntry = rawCache[cacheKey] ?? rawCache[download.fileName];
  const fileMtime = stat.mtime?.getTime();
  const expectedApiFingerprint = getExpectedApiHashFingerprint(download);

  // Fast path: locally embedded ComicInfo.xml CBZ whose upstream API hash has not changed
  if (
    previousEntry?.embeddedComicInfo === true &&
    (!previousEntry.originalApiHash ||
      previousEntry.originalApiHash === expectedApiFingerprint)
  ) {
    if (
      previousEntry.verifiedSize === stat.size &&
      (previousEntry.verifiedMtime === undefined ||
        fileMtime === undefined ||
        previousEntry.verifiedMtime === fileMtime)
    ) {
      if (cacheKey !== download.fileName && !rawCache[cacheKey]) {
        checksums[cacheKey] = { ...previousEntry };
      }
      return true;
    }
    if (previousEntry.verifiedSize === stat.size && previousEntry.sha1) {
      const diskSha = workerPool
        ? await workerPool.hashFile(download.filePath, stat.size, {
          sha1: true,
          md5: false,
        })
        : await checksum(download.filePath, progress, stat.size, {
          sha1: true,
          md5: false,
        });
      totals.checksums++;
      if (diskSha.sha1 === previousEntry.sha1) {
        checksums[cacheKey] = {
          ...previousEntry,
          verifiedSize: stat.size,
          ...(fileMtime !== undefined ? { verifiedMtime: fileMtime } : {}),
        };
        return true;
      }
    }
  }

  // Zero-read fast path BEFORE lazy MD5: known accepted Humble API mismatch with matching size & mtime
  const apiHashUnchanged = !previousEntry?.failedApiHash ||
    previousEntry.failedApiHash === expectedApiFingerprint;
  const isAcceptedMismatch = previousEntry?.acceptedApiMismatch !== false;
  if (
    hasExpectedHash(download) &&
    previousEntry?.hashErrors &&
    previousEntry.hashErrors > 0 &&
    isAcceptedMismatch &&
    apiHashUnchanged &&
    previousEntry.verifiedSize !== undefined &&
    previousEntry.verifiedSize === stat.size &&
    previousEntry.verifiedMtime !== undefined &&
    fileMtime !== undefined &&
    previousEntry.verifiedMtime === fileMtime
  ) {
    if (cacheKey !== download.fileName && !rawCache[cacheKey]) {
      checksums[cacheKey] = { ...previousEntry };
    }
    progressDebug(
      progress,
      `Skipping ${download.fileName}: matches file on disk (${previousEntry.hashErrors} recorded API hash mismatch${
        previousEntry.hashErrors === 1 ? "" : "es"
      })`,
    );
    return true;
  }

  const { entry: initialHash, fromDisk } = await getOrComputeChecksum(
    download,
    stat.size,
    fileMtime,
    checksums,
    progress,
    totals,
    cacheKey,
    previousEntry,
    workerPool,
  );
  if (!hasExpectedHash(download)) return true;

  const lazyCheck = await verifyHashWithLazyMd5Fallback(
    download,
    download.filePath,
    stat.size,
    initialHash,
    progress,
    totals,
    workerPool,
  );
  const hash = lazyCheck.hash;
  if (hash !== initialHash) {
    checksums[cacheKey] = {
      ...rawCache[cacheKey],
      ...hash,
      verifiedSize: stat.size,
      ...(fileMtime !== undefined ? { verifiedMtime: fileMtime } : {}),
    };
  }
  if (lazyCheck.verified) return true;

  const logRecordedMismatchSkip = (count: number) => {
    progressDebug(
      progress,
      `Skipping ${download.fileName}: matches file on disk (${count} recorded API hash mismatch${
        count === 1 ? "" : "es"
      })`,
    );
  };

  let rehashedFromDisk: Checksums | undefined;
  if (
    previousEntry?.hashErrors &&
    previousEntry.hashErrors > 0 &&
    isAcceptedMismatch &&
    apiHashUnchanged
  ) {
    const alreadyMatchesPrev = (fromDisk || lazyCheck.computedMd5) &&
      ((previousEntry.sha1 && previousEntry.sha1 === hash.sha1) ||
        (previousEntry.md5 && previousEntry.md5 === hash.md5));
    const needSha1Rehash = !fromDisk && Boolean(previousEntry.sha1) &&
      !alreadyMatchesPrev;
    const needMd5Rehash = !lazyCheck.computedMd5 && !fromDisk &&
      Boolean(previousEntry.md5) && !alreadyMatchesPrev;

    if (!needSha1Rehash && !needMd5Rehash) {
      rehashedFromDisk = hash;
    } else {
      const fresh = workerPool
        ? await workerPool.hashFile(download.filePath, stat.size, {
          sha1: needSha1Rehash,
          md5: needMd5Rehash,
        })
        : await checksum(download.filePath, progress, stat.size, {
          sha1: needSha1Rehash,
          md5: needMd5Rehash,
        });
      totals.checksums++;
      rehashedFromDisk = { ...hash, ...fresh };
    }

    if (
      (!previousEntry.verifiedSize ||
        previousEntry.verifiedSize === stat.size) &&
      ((previousEntry.sha1 && previousEntry.sha1 === rehashedFromDisk.sha1) ||
        (previousEntry.md5 && previousEntry.md5 === rehashedFromDisk.md5))
    ) {
      checksums[cacheKey] = {
        ...previousEntry,
        verifiedSize: stat.size,
        ...(fileMtime !== undefined ? { verifiedMtime: fileMtime } : {}),
      };
      logRecordedMismatchSkip(previousEntry.hashErrors);
      return true;
    }
  }

  // Otherwise, re-hash stale cache entry from disk before recording a hash mismatch
  let diskHash: Checksums = { ...(rehashedFromDisk ?? hash) };
  if (previousEntry && !fromDisk && !rehashedFromDisk) {
    const reqOpts = getRequiredHashOptions(download);
    const fresh = workerPool
      ? await workerPool.hashFile(download.filePath, stat.size, reqOpts)
      : await checksum(download.filePath, progress, stat.size, reqOpts);
    totals.checksums++;
    // Carry forward any MD5 already computed from disk during the initial check to avoid a 3rd read
    const freshWithExistingMd5: Checksums = lazyCheck.computedMd5 && hash.md5
      ? { ...fresh, md5: hash.md5 }
      : fresh;
    const lazyFresh = await verifyHashWithLazyMd5Fallback(
      download,
      download.filePath,
      stat.size,
      freshWithExistingMd5,
      progress,
      totals,
      workerPool,
    );
    diskHash = { ...lazyFresh.hash };
    if (lazyFresh.verified) {
      checksums[cacheKey] = {
        ...diskHash,
        verifiedSize: stat.size,
        ...(fileMtime !== undefined ? { verifiedMtime: fileMtime } : {}),
      };
      return true;
    }
  }

  const errorCount = (previousEntry?.hashErrors ?? 0) + 1;
  diskHash.hashErrors = errorCount;
  diskHash.failedApiHash = expectedApiFingerprint;
  // Mark explicitly as NOT yet accepted from a fresh CDN download so interrupted
  // runs never permanently skip pre-existing corrupt local files.
  diskHash.acceptedApiMismatch = false;
  diskHash.verifiedSize = stat.size;
  if (fileMtime !== undefined) {
    diskHash.verifiedMtime = fileMtime;
  }
  checksums[cacheKey] = diskHash;
  totals.hashErrors = (totals.hashErrors ?? 0) + 1;

  progressDebug(
    progress,
    `Hash verification failed for ${download.fileName} (error #${errorCount})`,
  );
  progressDebug(
    progress,
    `calculated: ${diskHash.sha1 ?? ""} ${diskHash.md5 ?? ""}`,
  );
  progressDebug(
    progress,
    `expected: ${download.sha1 ?? ""} ${download.md5 ?? ""}`,
  );
  return false;
}

/**
 * Retrieves the cached checksum for a file or computes and caches it.
 * Supports both relative-path keys and legacy fileName keys without mutating legacy entries in place.
 * Automatically re-hashes if `verifiedSize` is recorded and does not match the current `fileSize` on disk.
 */
async function getOrComputeChecksum(
  download: DownloadInfo,
  fileSize: number,
  fileMtime: number | undefined,
  checksums: Record<string, Checksums>,
  progress: MultiBarWrapper,
  totals: Totals,
  cacheKey: string,
  cached?: Checksums,
  workerPool?: CryptoWorkerPool,
): Promise<{ entry: Checksums; fromDisk: boolean }> {
  const hashOptions = getRequiredHashOptions(download);
  const needSha1 = Boolean(hashOptions.sha1);
  const needMd5 = Boolean(hashOptions.md5);

  const sizeMatchesCache = cached?.verifiedSize === undefined ||
    cached.verifiedSize === fileSize;

  if (
    cached &&
    sizeMatchesCache &&
    (!needSha1 || Boolean(cached.sha1)) &&
    (!needMd5 || Boolean(cached.md5))
  ) {
    const needsMetaBackfill = cached.verifiedSize === undefined ||
      (cached.verifiedMtime === undefined && fileMtime !== undefined);

    if (needsMetaBackfill) {
      const cloned: Checksums = {
        ...cached,
        verifiedSize: cached.verifiedSize ?? fileSize,
        ...(cached.verifiedMtime !== undefined
          ? {}
          : fileMtime !== undefined
          ? { verifiedMtime: fileMtime }
          : {}),
      };
      checksums[cacheKey] = cloned;
      return { entry: cloned, fromDisk: false };
    }
    return { entry: cached, fromDisk: false };
  }

  const hash = workerPool
    ? await workerPool.hashFile(download.filePath, fileSize, hashOptions)
    : await checksum(download.filePath, progress, fileSize, hashOptions);
  totals.checksums++;
  const nextEntry: Checksums = {
    ...(sizeMatchesCache ? cached : undefined),
    ...hash,
    verifiedSize: fileSize,
    ...(fileMtime !== undefined ? { verifiedMtime: fileMtime } : {}),
  };
  checksums[cacheKey] = nextEntry;
  return { entry: nextEntry, fromDisk: true };
}

/**
 * Adds or updates a single cache entry in the O(1) hash lookup index.
 */
export function addChecksumToHashIndex(
  index: Map<string, Set<string>>,
  cacheKey: string,
  entry?: Checksums,
): void {
  if (!entry) return;
  const addKey = (hashVal: string | undefined) => {
    const clean = hashVal?.trim().toLowerCase();
    if (!clean) return;
    let set = index.get(clean);
    if (!set) {
      set = new Set<string>();
      index.set(clean, set);
    }
    set.add(cacheKey);
  };
  addKey(entry.sha1);
  addKey(entry.md5);
  if (entry.acceptedApiMismatch === true && entry.failedApiHash) {
    addKey(`mismatch:${entry.failedApiHash}`);
  }
}

export function removeChecksumFromHashIndex(
  index: Map<string, Set<string>>,
  cacheKey: string,
  entry?: Checksums,
): void {
  if (!entry) return;
  const removeKey = (hashVal: string | undefined) => {
    const clean = hashVal?.trim().toLowerCase();
    if (!clean) return;
    const set = index.get(clean);
    if (!set) return;
    set.delete(cacheKey);
    if (set.size === 0) index.delete(clean);
  };
  removeKey(entry.sha1);
  removeKey(entry.md5);
  if (entry.acceptedApiMismatch === true && entry.failedApiHash) {
    removeKey(`mismatch:${entry.failedApiHash}`);
  }
}

/**
 * Builds an O(1) lookup index mapping lowercase hash strings (sha1 and md5)
 * to sets of cache keys in `checksums`.
 */
export function buildChecksumHashIndex(
  checksums: Record<string, Checksums>,
): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  for (const [key, entry] of Object.entries(unwrapChecksumsMap(checksums))) {
    addChecksumToHashIndex(index, key, entry);
  }
  return index;
}

export const COVER_EXTENSIONS = [
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".avif",
];

export const SIDECAR_EXTENSIONS = [
  ".opf",
  ".nfo",
  ".xml",
  ...COVER_EXTENSIONS,
];

function findCandidateCacheKeys(
  download: DownloadInfo,
  checksums: Record<string, Checksums>,
  hashIndex?: Map<string, Set<string>>,
  includeAcceptedMismatches = false,
): Set<string> {
  const candidateKeys = new Set<string>();
  const expectedFp = includeAcceptedMismatches
    ? getExpectedApiHashFingerprint(download)
    : "";
  if (hashIndex) {
    const expSha1 = download.sha1?.trim().toLowerCase();
    const expMd5 = download.md5?.trim().toLowerCase();
    if (expSha1) {
      hashIndex.get(expSha1)?.forEach((k) => candidateKeys.add(k));
    }
    if (expMd5) {
      hashIndex.get(expMd5)?.forEach((k) => candidateKeys.add(k));
    }
    if (includeAcceptedMismatches && expectedFp) {
      hashIndex.get(`mismatch:${expectedFp}`)?.forEach((k) =>
        candidateKeys.add(k)
      );
    }
  } else {
    for (
      const [key, cachedHash] of Object.entries(unwrapChecksumsMap(checksums))
    ) {
      if (
        isHashVerified(download, cachedHash) ||
        (includeAcceptedMismatches &&
          cachedHash.acceptedApiMismatch === true &&
          cachedHash.failedApiHash === expectedFp)
      ) {
        candidateKeys.add(key);
      }
    }
  }
  return candidateKeys;
}

/**
 * Attempts to relocate an already-downloaded file inside `downloadFolder` whose cached
 * hash in `checksums` matches `download` (for instance, when the user toggles
 * `--bundle-folders`, `--product-folders`, or `--human-file-names`), avoiding a redundant network download.
 * Skips candidates that belong to an active target path in `activeTargetPaths` (e.g. under `--no-dedup`).
 * Also relocates any accompanying `.opf` or cover art sidecar files.
 *
 * @returns True if an existing matching file was found and moved to `download.filePath`
 */
interface VerifiedCandidate {
  key: string;
  cachedHash: Checksums;
  candidatePath: string;
  stat: Deno.FileInfo;
}

const activeRelocateClaims = new Set<string>();
const activeHardlinkReaders = new Map<string, number>();

async function findVerifiedCandidateOnDisk(
  mode: "relocate" | "hardlink",
  download: DownloadInfo,
  checksums: Record<string, Checksums>,
  downloadFolder: string,
  targetLower: string,
  hashIndex?: Map<string, Set<string>>,
  activeTargetPaths?: ReadonlySet<string>,
  requireExactSize = false,
  skipCandidates?: ReadonlySet<string>,
): Promise<VerifiedCandidate | undefined> {
  const allowStaleApiRelocate = mode === "relocate";
  const candidateKeys = findCandidateCacheKeys(
    download,
    checksums,
    hashIndex,
    allowStaleApiRelocate,
  );
  const resolvedFolder = resolveDownloadFolderFast(downloadFolder);
  const rawChecksums = unwrapChecksumsMap(checksums);
  const expectedFp = allowStaleApiRelocate
    ? getExpectedApiHashFingerprint(download)
    : "";
  const targetExt = extname(download.fileName).toLowerCase();

  for (const key of candidateKeys) {
    const cachedHash = rawChecksums[key];
    if (!cachedHash) continue;
    const directVerified = isHashVerified(download, cachedHash);
    const staleApiMatch = !directVerified &&
      allowStaleApiRelocate &&
      cachedHash.acceptedApiMismatch === true &&
      cachedHash.failedApiHash === expectedFp &&
      cachedHash.verifiedSize !== undefined &&
      extname(key).toLowerCase() === targetExt;
    if (!directVerified && !staleApiMatch) continue;

    const candidatePath = resolve(resolvedFolder, key);
    const candidateKey = normalizeFsKey(candidatePath);
    if (candidateKey === targetLower) continue;
    if (activeTargetPaths?.has(candidateKey)) continue;
    if (skipCandidates?.has(candidateKey)) continue;
    if (activeRelocateClaims.has(candidateKey)) continue;
    if (
      mode === "relocate" &&
      (activeHardlinkReaders.get(candidateKey) ?? 0) > 0
    ) {
      continue;
    }

    try {
      const stat = await Deno.stat(candidatePath);
      if (!stat.isFile) continue;
      if (stat.size === 0 && download.file_size !== 0) continue;
      if (requireExactSize || staleApiMatch) {
        if (
          cachedHash.verifiedSize !== undefined &&
          cachedHash.verifiedSize !== stat.size
        ) {
          continue;
        }
        if (
          cachedHash.verifiedSize === undefined &&
          download.file_size &&
          download.file_size > 0 &&
          download.file_size !== stat.size
        ) {
          continue;
        }
      }
      return { key, cachedHash, candidatePath, stat };
    } catch {
      // Candidate file does not exist on disk
    }
  }
  return undefined;
}

export async function moveFileCrossDevice(
  src: string,
  dst: string,
): Promise<void> {
  try {
    await renameWithWindowsRetry(src, dst);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      err instanceof Deno.errors.NotSupported ||
      /cross-device|EXDEV|os error 17\b|different disk drive/i.test(msg)
    ) {
      // Atomic cross-device copy via temp file + rename so crashes never leave a truncated target
      const tmpDst = `${dst}.${crypto.randomUUID().slice(0, 8)}.tmp`;
      try {
        await Deno.copyFile(src, tmpDst);
        await renameWithWindowsRetry(tmpDst, dst);
        await Deno.remove(src);
      } catch (copyErr) {
        await Deno.remove(tmpDst).catch(() => {});
        throw copyErr;
      }
    } else {
      throw err;
    }
  }
}

const SIDECAR_EXT_SET = new Set(SIDECAR_EXTENSIONS);

/**
 * Per-directory cached index built via a single `Deno.readDir()` pass during bulk
 * relocations/hardlinks, eliminating O(N^2) directory scans and per-sidecar `stat()`
 * probes when reorganizing flat libraries with tens of thousands of files.
 */
export interface DirMediaIndex {
  mediaByStem: Map<string, Set<string>>;
  sidecarByStemExt: Map<string, string>;
  stemLocks: Map<string, Promise<void>>;
}

function withStemLock<T>(
  idx: DirMediaIndex,
  stemKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = idx.stemLocks.get(stemKey) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((r) => {
    release = r;
  });
  const chained = prev.then(() => next);
  idx.stemLocks.set(stemKey, chained);
  return prev.then(async () => {
    try {
      return await fn();
    } finally {
      release();
      if (idx.stemLocks.get(stemKey) === chained) {
        idx.stemLocks.delete(stemKey);
      }
    }
  });
}

function getDirMediaIndex(
  dir: string,
  cache?: Map<string, Promise<DirMediaIndex>>,
): Promise<DirMediaIndex> {
  const dirKey = normalizeFsKey(dir);
  const existing = cache?.get(dirKey);
  if (existing) return existing;

  const load = (async (): Promise<DirMediaIndex> => {
    const mediaByStem = new Map<string, Set<string>>();
    const sidecarByStemExt = new Map<string, string>();
    const stemLocks = new Map<string, Promise<void>>();
    try {
      for await (const entry of Deno.readDir(dir)) {
        if (!entry.isFile) continue;
        const fullPath = resolve(dir, entry.name);
        const fsKey = normalizeFsKey(fullPath);
        const dotIdx = fsKey.lastIndexOf(".");
        const ext = dotIdx !== -1 ? fsKey.slice(dotIdx).toLowerCase() : "";
        if (SIDECAR_EXT_SET.has(ext)) {
          const stemKey = normalizeFsKey(stripFileExtension(fullPath));
          sidecarByStemExt.set(`${stemKey}${ext}`, fullPath);
        } else {
          const stemKey = normalizeFsKey(stripFileExtension(fullPath));
          let set = mediaByStem.get(stemKey);
          if (!set) {
            set = new Set<string>();
            mediaByStem.set(stemKey, set);
          }
          set.add(fsKey);
        }
      }
    } catch {
      // Directory unreadable
    }
    return { mediaByStem, sidecarByStemExt, stemLocks };
  })();

  cache?.set(dirKey, load);
  return load;
}

async function copyFileAtomic(src: string, dst: string): Promise<void> {
  const tmpDst = `${dst}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    await Deno.copyFile(src, tmpDst);
    await renameWithWindowsRetry(tmpDst, dst);
  } catch (err) {
    await Deno.remove(tmpDst).catch(() => {});
    throw err;
  }
}

async function transferSidecars(
  candidatePath: string,
  targetPath: string,
  mode: "relocate" | "hardlink",
  dirIndexCache?: Map<string, Promise<DirMediaIndex>>,
): Promise<void> {
  const candidateStem = stripFileExtension(candidatePath);
  const targetStem = stripFileExtension(targetPath);
  const candidateStemKey = normalizeFsKey(candidateStem);
  const candidateFsKey = normalizeFsKey(candidatePath);
  const targetStemKey = normalizeFsKey(targetStem);
  const targetFsKey = normalizeFsKey(targetPath);
  const srcDir = dirname(candidatePath);
  const dstDir = dirname(targetPath);

  const idx = await getDirMediaIndex(srcDir, dirIndexCache);
  // Serialize per-stem sidecar operations so concurrent relocations of `Book.pdf` + `Book.epub`
  // never race on `hasOtherMedia` vs `moveFileCrossDevice`
  await withStemLock(idx, candidateStemKey, async () => {
    if (mode === "relocate") {
      idx.mediaByStem.get(candidateStemKey)?.delete(candidateFsKey);
    }

    const existingPairs: Array<
      { ext: string; oldSidecar: string; key: string }
    > = [];
    for (const ext of SIDECAR_EXTENSIONS) {
      const lookupKey = `${candidateStemKey}${ext}`;
      const actualOld = idx.sidecarByStemExt.get(lookupKey);
      if (!actualOld) continue;
      const newSidecar = `${targetStem}${ext}`;
      if (normalizeFsKey(actualOld) === normalizeFsKey(newSidecar)) continue;
      existingPairs.push({ ext, oldSidecar: actualOld, key: lookupKey });
    }

    const dstDirKey = normalizeFsKey(dstDir);
    const dstIdxPromise = dirIndexCache?.get(dstDirKey);
    const dstIdx = dstIdxPromise ? await dstIdxPromise : undefined;
    const registerDstMedia = () => {
      if (!dstIdx) return;
      let dstSet = dstIdx.mediaByStem.get(targetStemKey);
      if (!dstSet) {
        dstSet = new Set<string>();
        dstIdx.mediaByStem.set(targetStemKey, dstSet);
      }
      dstSet.add(targetFsKey);
    };
    if (dstIdx && dstIdx !== idx) {
      await withStemLock(dstIdx, targetStemKey, () => {
        registerDstMedia();
        return Promise.resolve();
      });
    } else {
      registerDstMedia();
    }

    if (existingPairs.length === 0) return;

    const siblings = idx.mediaByStem.get(candidateStemKey);
    const hasOtherMedia = Boolean(siblings && siblings.size > 0);
    const copyInsteadOfMove = mode === "relocate" && hasOtherMedia;

    const transferredSidecars: Array<{ ext: string; newSidecar: string }> = [];
    await Promise.all(
      existingPairs.map(async ({ ext, oldSidecar, key }) => {
        const newSidecar = `${targetStem}${ext}`;
        let succeeded = false;
        if (mode === "relocate" && !copyInsteadOfMove) {
          try {
            await moveFileCrossDevice(oldSidecar, newSidecar);
            idx.sidecarByStemExt.delete(key);
            succeeded = true;
          } catch {
            // ignore
          }
        } else if (copyInsteadOfMove) {
          try {
            await copyFileAtomic(oldSidecar, newSidecar);
            succeeded = true;
          } catch {
            // ignore
          }
        } else {
          try {
            await Deno.link(oldSidecar, newSidecar);
            succeeded = true;
          } catch (err) {
            if (err instanceof Deno.errors.AlreadyExists) {
              succeeded = true;
            } else if (!(err instanceof Deno.errors.NotFound)) {
              try {
                await copyFileAtomic(oldSidecar, newSidecar);
                succeeded = true;
              } catch {
                // ignore
              }
            }
          }
        }
        if (succeeded) {
          transferredSidecars.push({ ext, newSidecar });
        }
      }),
    );

    if (dstIdx && transferredSidecars.length > 0) {
      const recordDstSidecars = () => {
        for (const { ext, newSidecar } of transferredSidecars) {
          dstIdx.sidecarByStemExt.set(`${targetStemKey}${ext}`, newSidecar);
        }
      };
      if (dstIdx !== idx) {
        await withStemLock(dstIdx, targetStemKey, () => {
          recordDstSidecars();
          return Promise.resolve();
        });
      } else {
        recordDstSidecars();
      }
    }
  });
}

async function applyExistingCandidate(
  mode: "relocate" | "hardlink",
  download: DownloadInfo,
  checksums: Record<string, Checksums>,
  progress: MultiBarWrapper,
  totals: Totals,
  downloadFolder?: string,
  dryRun = false,
  hashIndex?: Map<string, Set<string>>,
  activeTargetPaths?: ReadonlySet<string>,
  dryRunRelocated?: Set<string>,
  dirIndexCache?: Map<string, Promise<DirMediaIndex>>,
): Promise<boolean> {
  if (!downloadFolder || !hasExpectedHash(download)) return false;

  const targetPath = resolve(download.filePath);
  const targetKey = normalizeFsKey(targetPath);
  const skippedThisCall = new Set<string>(
    dryRun && mode === "relocate" && dryRunRelocated ? dryRunRelocated : [],
  );

  // Retry remaining candidates if another concurrent worker claimed the first match
  while (true) {
    const candidate = await findVerifiedCandidateOnDisk(
      mode,
      download,
      checksums,
      downloadFolder,
      targetKey,
      hashIndex,
      mode === "relocate" ? activeTargetPaths : undefined,
      true,
      skippedThisCall,
    );
    if (!candidate) return false;

    const { key, cachedHash, candidatePath, stat } = candidate;
    const claimKey = normalizeFsKey(candidatePath);
    if (activeRelocateClaims.has(claimKey)) {
      skippedThisCall.add(claimKey);
      continue;
    }
    if (mode === "relocate") {
      if ((activeHardlinkReaders.get(claimKey) ?? 0) > 0) {
        skippedThisCall.add(claimKey);
        continue;
      }
      activeRelocateClaims.add(claimKey);
    } else {
      activeHardlinkReaders.set(
        claimKey,
        (activeHardlinkReaders.get(claimKey) ?? 0) + 1,
      );
    }

    try {
      if (dryRun) {
        if (mode === "relocate") {
          if (dryRunRelocated?.has(claimKey)) {
            skippedThisCall.add(claimKey);
            continue;
          }
          dryRunRelocated?.add(claimKey);
          progress.log(
            `[Dry Run] Would relocate existing file: ${key} -> ${download.filePath}`,
          );
          totals.movedFiles = (totals.movedFiles ?? 0) + 1;
        } else {
          progress.log(
            `[Dry Run] Would hardlink duplicate file: ${key} -> ${download.filePath}`,
          );
          totals.linkedFiles = (totals.linkedFiles ?? 0) + 1;
        }
        return true;
      }

      await ensureDirCached(download.downloadPath);
      if (mode === "relocate") {
        await moveFileCrossDevice(candidatePath, targetPath);
      } else {
        try {
          await Deno.link(candidatePath, targetPath);
        } catch (err) {
          if (err instanceof Deno.errors.AlreadyExists) {
            // Atomic replacement via tmpLink + rename so crashes never leave target missing
            const tmpLink = `${targetPath}.${
              crypto.randomUUID().slice(0, 8)
            }.hlink.tmp`;
            try {
              await Deno.link(candidatePath, tmpLink);
              await renameWithWindowsRetry(tmpLink, targetPath);
            } catch {
              await Deno.remove(tmpLink).catch(() => {});
              await copyFileAtomic(candidatePath, targetPath);
            }
          } else {
            await copyFileAtomic(candidatePath, targetPath);
          }
        }
      }

      await transferSidecars(candidatePath, targetPath, mode, dirIndexCache);

      const newKey = getChecksumCacheKey(
        download.filePath,
        download.fileName,
        downloadFolder,
      );
      const updatedEntry: Checksums = {
        ...cachedHash,
        verifiedSize: stat.size,
        ...(stat.mtime ? { verifiedMtime: stat.mtime.getTime() } : {}),
      };
      if (mode === "relocate") {
        checksums[newKey] = updatedEntry;
        if (newKey !== key) {
          delete checksums[key];
          if (hashIndex) {
            removeChecksumFromHashIndex(hashIndex, key, cachedHash);
            addChecksumToHashIndex(hashIndex, newKey, updatedEntry);
          }
        }
        totals.movedFiles = (totals.movedFiles ?? 0) + 1;
        progressDebug(
          progress,
          `Relocated existing verified file: ${key} -> ${newKey}`,
        );
      } else {
        checksums[newKey] = updatedEntry;
        if (hashIndex) {
          addChecksumToHashIndex(hashIndex, newKey, updatedEntry);
        }
        totals.linkedFiles = (totals.linkedFiles ?? 0) + 1;
        progressDebug(
          progress,
          `Linked duplicate verified file: ${key} -> ${newKey}`,
        );
      }
      return true;
    } catch {
      skippedThisCall.add(claimKey);
      continue;
    } finally {
      if (mode === "relocate") {
        activeRelocateClaims.delete(claimKey);
      } else {
        const remaining = (activeHardlinkReaders.get(claimKey) ?? 1) - 1;
        if (remaining <= 0) {
          activeHardlinkReaders.delete(claimKey);
        } else {
          activeHardlinkReaders.set(claimKey, remaining);
        }
      }
    }
  }
}

export function tryRelocateExistingFile(
  download: DownloadInfo,
  checksums: Record<string, Checksums>,
  progress: MultiBarWrapper,
  totals: Totals,
  downloadFolder?: string,
  dryRun = false,
  hashIndex?: Map<string, Set<string>>,
  activeTargetPaths?: ReadonlySet<string>,
  dryRunRelocated?: Set<string>,
  dirIndexCache?: Map<string, Promise<DirMediaIndex>>,
): Promise<boolean> {
  return applyExistingCandidate(
    "relocate",
    download,
    checksums,
    progress,
    totals,
    downloadFolder,
    dryRun,
    hashIndex,
    activeTargetPaths,
    dryRunRelocated,
    dirIndexCache,
  );
}

/**
 * Hardlinks (falling back to copying across filesystems) an already-verified identical local file
 * to `download.filePath` when `--link-duplicates` is enabled, avoiding duplicate network downloads
 * and saving disk space under `--no-dedup`.
 */
export function tryHardlinkExistingFile(
  download: DownloadInfo,
  checksums: Record<string, Checksums>,
  progress: MultiBarWrapper,
  totals: Totals,
  downloadFolder?: string,
  dryRun = false,
  hashIndex?: Map<string, Set<string>>,
  dirIndexCache?: Map<string, Promise<DirMediaIndex>>,
): Promise<boolean> {
  return applyExistingCandidate(
    "hardlink",
    download,
    checksums,
    progress,
    totals,
    downloadFolder,
    dryRun,
    hashIndex,
    undefined,
    undefined,
    dirIndexCache,
  );
}

/**
 * Prunes entries from `checksums` whose corresponding files no longer exist on disk.
 * When `seenCacheKeys` is provided (e.g. from `walkExistingFiles`), avoids extra `Deno.stat` calls.
 */
async function hasExtractedDirOnDisk(
  resolvedFolder: string,
  cacheKey: string,
): Promise<boolean> {
  if (!isExtractableArchive(cacheKey)) return false;
  try {
    const st = await Deno.stat(
      getExtractedDirPath(resolve(resolvedFolder, cacheKey)),
    );
    return st.isDirectory;
  } catch {
    return false;
  }
}

export async function pruneMissingChecksums(
  checksums: Record<string, Checksums>,
  downloadFolder: string,
  dryRun = false,
  progress?: MultiBarWrapper,
  seenCacheKeys?: ReadonlySet<string>,
): Promise<number> {
  const resolvedFolder = resolveDownloadFolderFast(downloadFolder);
  const keys = Object.keys(unwrapChecksumsMap(checksums));
  let pruned = 0;

  const BATCH_SIZE = 32;
  if (seenCacheKeys) {
    const normalizedSeen = IS_CASE_INSENSITIVE_FS
      ? new Set([...seenCacheKeys].map((k) => k.toLowerCase()))
      : seenCacheKeys;
    const unseenKeys = keys.filter((k) =>
      !normalizedSeen.has(IS_CASE_INSENSITIVE_FS ? k.toLowerCase() : k)
    );
    for (let i = 0; i < unseenKeys.length; i += BATCH_SIZE) {
      const batch = unseenKeys.slice(i, i + BATCH_SIZE);
      const hasExtractedList = await Promise.all(
        batch.map((k) => hasExtractedDirOnDisk(resolvedFolder, k)),
      );
      for (let j = 0; j < batch.length; j++) {
        if (!hasExtractedList[j]) {
          pruned++;
          if (dryRun) {
            progress?.log(
              `[Dry Run] Would prune stale checksum entry: ${batch[j]}`,
            );
          } else {
            delete checksums[batch[j]];
          }
        }
      }
    }
    return pruned;
  }

  for (let i = 0; i < keys.length; i += BATCH_SIZE) {
    const batch = keys.slice(i, i + BATCH_SIZE);
    const existsList = await Promise.all(
      batch.map(async (k) => {
        try {
          const st = await Deno.stat(resolve(resolvedFolder, k));
          if (st.isFile) return true;
        } catch {
          // Check if extracted directory exists (from --extract-clean)
        }
        return await hasExtractedDirOnDisk(resolvedFolder, k);
      }),
    );
    for (let j = 0; j < batch.length; j++) {
      if (!existsList[j]) {
        pruned++;
        if (dryRun) {
          progress?.log(
            `[Dry Run] Would prune stale checksum entry: ${batch[j]}`,
          );
        } else {
          delete checksums[batch[j]];
        }
      }
    }
  }
  return pruned;
}

/**
 * Verifies if calculated hash matches expected download sha1 or md5.
 * Handles cases where Humble Bundle API swaps sha1 and md5 fields or provides
 * an outdated sha1 while md5 matches (or vice versa).
 */
export function isHashVerified(
  download: Pick<DownloadInfo, "sha1" | "md5">,
  hash: Checksums,
): boolean {
  const expSha1 = download.sha1?.trim().toLowerCase();
  const expMd5 = download.md5?.trim().toLowerCase();
  const calcSha1 = hash.sha1?.trim().toLowerCase();
  const calcMd5 = hash.md5?.trim().toLowerCase();

  // Direct match on SHA-1 or MD5
  if (expSha1 && calcSha1 && expSha1 === calcSha1) return true;
  if (expMd5 && calcMd5 && expMd5 === calcMd5) return true;

  // Cross-match in case Humble Bundle stored MD5 in the sha1 field or SHA-1 in the md5 field
  if (expSha1 && calcMd5 && expSha1 === calcMd5) return true;
  if (expMd5 && calcSha1 && expMd5 === calcSha1) return true;

  return false;
}
