import { yellow } from "@std/fmt/colors";
import { dirname, relative, resolve } from "@std/path";
import { getExtractedDirPath, isExtractableArchive } from "./archives.ts";
import {
  ensureDirCached,
  getRawChecksumCache,
  IS_CASE_INSENSITIVE_FS,
  normalizeFsKey,
  renameWithWindowsRetry,
} from "./fsStore.ts";
import { stripFileExtension } from "./generic.ts";
import {
  createStreamHasher,
  hashFileDirect,
  ONE_SHOT_HASH_MAX_BYTES,
} from "./hasher.ts";
import { MultiBarWrapper, progressDebug } from "./progressWrapper.ts";
import {
  findZipEocd,
  hasZipEntry,
  readFileRange,
  verifyZipArchiveIntegrity,
} from "./zipReader.ts";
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
): Promise<{ verified: boolean; hash: Checksums }> {
  if (!hasExpectedHash(download)) return { verified: true, hash };
  if (isHashVerified(download, hash)) return { verified: true, hash };

  if (!hash.md5 && hasExpectedMd5(download)) {
    progressDebug(
      progress,
      `SHA-1 did not match for ${download.fileName}; computing fallback MD5 check`,
    );
    const md5Res = await checksum(filePath, progress, fileSize, {
      sha1: false,
      md5: true,
    });
    if (totals) totals.checksums++;
    const merged: Checksums = { ...hash, md5: md5Res.md5 };
    return { verified: isHashVerified(download, merged), hash: merged };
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
 * Looks up a cached checksum entry by relative cache key first, falling back to bare fileName.
 */
export function getChecksumEntry(
  checksums: Record<string, Checksums>,
  cacheKey: string,
  fileName: string,
): Checksums | undefined {
  return checksums[cacheKey] ?? checksums[fileName];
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
export async function checkSignatureMatch(
  download: DownloadInfo,
  checksums: Record<string, Checksums>,
  progress: MultiBarWrapper,
  totals: Totals,
  downloadFolder?: string,
): Promise<boolean> {
  let stat: Deno.FileInfo;
  try {
    stat = await Deno.stat(download.filePath);
    if (!stat.isFile) return false;
  } catch {
    return false;
  }

  const cacheKey = getChecksumCacheKey(
    download.filePath,
    download.fileName,
    downloadFolder,
  );
  const previousEntry = checksums[cacheKey] ?? checksums[download.fileName];

  const { entry: initialHash, fromDisk } = await getOrComputeChecksum(
    download,
    stat.size,
    stat.mtime?.getTime(),
    checksums,
    progress,
    totals,
    cacheKey,
    previousEntry,
  );
  if (!hasExpectedHash(download)) return true;
  const lazyCheck = await verifyHashWithLazyMd5Fallback(
    download,
    download.filePath,
    stat.size,
    initialHash,
    progress,
    totals,
  );
  const hash = lazyCheck.hash;
  if (hash !== initialHash) {
    checksums[cacheKey] = {
      ...checksums[cacheKey],
      ...hash,
      verifiedSize: stat.size,
      ...(stat.mtime ? { verifiedMtime: stat.mtime.getTime() } : {}),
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

  // If this file previously completed a fresh download with an accepted API hash
  // mismatch (`acceptedApiMismatch !== false`) and the file on disk still matches
  // that cached entry's hash/size AND the API hash hasn't changed, skip re-downloading.
  // Note: Do NOT compare `stat.size` against Humble's API `download.file_size`, since
  // Humble frequently leaves both `sha1`/`md5` AND `file_size` stale when updating CDN assets.
  // Corrupt pre-existing local files (`acceptedApiMismatch === false`) are NEVER skipped.
  const expectedApiFingerprint = getExpectedApiHashFingerprint(download);
  const apiHashUnchanged = !previousEntry?.failedApiHash ||
    previousEntry.failedApiHash === expectedApiFingerprint;
  const isAcceptedMismatch = previousEntry?.acceptedApiMismatch !== false;
  let rehashedFromDisk: Checksums | undefined;
  if (
    previousEntry?.hashErrors &&
    previousEntry.hashErrors > 0 &&
    isAcceptedMismatch &&
    apiHashUnchanged
  ) {
    const fileMtime = stat.mtime?.getTime();
    // Zero-read fast path: if size and mtime match the previously verified download on disk
    if (
      previousEntry.verifiedSize !== undefined &&
      previousEntry.verifiedSize === stat.size &&
      previousEntry.verifiedMtime !== undefined &&
      fileMtime !== undefined &&
      previousEntry.verifiedMtime === fileMtime
    ) {
      logRecordedMismatchSkip(previousEntry.hashErrors);
      return true;
    }

    // Reuse diskHash if getOrComputeChecksum already hashed the file and it ALREADY matches
    // previousEntry; only perform a full dual-algorithm rehash when needed.
    const alreadyMatchesPrev = fromDisk &&
      ((previousEntry.sha1 && previousEntry.sha1 === hash.sha1) ||
        (previousEntry.md5 && previousEntry.md5 === hash.md5));
    const needsFullRehash = !alreadyMatchesPrev &&
      (!fromDisk ||
        Boolean(previousEntry.sha1 && !hash.sha1) ||
        Boolean(previousEntry.md5 && !hash.md5));
    rehashedFromDisk = !needsFullRehash
      ? hash
      : await checksum(download.filePath, progress, stat.size, {
        sha1: true,
        md5: true,
      });
    if (needsFullRehash) totals.checksums++;

    if (
      (!previousEntry.verifiedSize ||
        previousEntry.verifiedSize === stat.size) &&
      ((previousEntry.sha1 && previousEntry.sha1 === rehashedFromDisk.sha1) ||
        (previousEntry.md5 && previousEntry.md5 === rehashedFromDisk.md5))
    ) {
      if (fileMtime !== undefined) {
        previousEntry.verifiedMtime = fileMtime;
        previousEntry.verifiedSize = stat.size;
        checksums[cacheKey] = previousEntry;
      }
      logRecordedMismatchSkip(previousEntry.hashErrors);
      return true;
    }
  }

  // Otherwise, record the hash mismatch and compute the actual disk file hash only if we didn't just hash from disk
  let diskHash = rehashedFromDisk ?? hash;
  if (previousEntry && !fromDisk && !rehashedFromDisk) {
    diskHash = await checksum(download.filePath, progress, stat.size, {
      sha1: true,
      md5: true,
    });
    totals.checksums++;
  }

  const errorCount = (previousEntry?.hashErrors ?? 0) + 1;
  diskHash.hashErrors = errorCount;
  diskHash.failedApiHash = expectedApiFingerprint;
  // Mark explicitly as NOT yet accepted from a fresh CDN download so interrupted
  // runs never permanently skip pre-existing corrupt local files.
  diskHash.acceptedApiMismatch = false;
  diskHash.verifiedSize = stat.size;
  if (stat.mtime) {
    diskHash.verifiedMtime = stat.mtime.getTime();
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
 * Supports both relative-path keys and legacy fileName keys.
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
    if (cached.verifiedSize === undefined) {
      cached.verifiedSize = fileSize;
    }
    if (cached.verifiedMtime === undefined && fileMtime !== undefined) {
      cached.verifiedMtime = fileMtime;
    }
    // Migrate legacy fileName key to cacheKey as an independent clone
    if (cacheKey !== download.fileName && !checksums[cacheKey]) {
      checksums[cacheKey] = { ...cached };
    }
    return { entry: cached, fromDisk: false };
  }

  const hash = await checksum(
    download.filePath,
    progress,
    fileSize,
    hashOptions,
  );
  totals.checksums++;
  checksums[cacheKey] = {
    ...(sizeMatchesCache ? cached : undefined),
    ...hash,
    verifiedSize: fileSize,
    ...(fileMtime !== undefined ? { verifiedMtime: fileMtime } : {}),
  };
  return { entry: checksums[cacheKey], fromDisk: true };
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
}

/**
 * Builds an O(1) lookup index mapping lowercase hash strings (sha1 and md5)
 * to sets of cache keys in `checksums`.
 */
export function buildChecksumHashIndex(
  checksums: Record<string, Checksums>,
): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  for (const [key, entry] of Object.entries(getRawChecksumCache(checksums))) {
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
): Set<string> {
  const candidateKeys = new Set<string>();
  if (hashIndex) {
    const expSha1 = download.sha1?.trim().toLowerCase();
    const expMd5 = download.md5?.trim().toLowerCase();
    if (expSha1) {
      hashIndex.get(expSha1)?.forEach((k) => candidateKeys.add(k));
    }
    if (expMd5) {
      hashIndex.get(expMd5)?.forEach((k) => candidateKeys.add(k));
    }
  } else {
    for (
      const [key, cachedHash] of Object.entries(getRawChecksumCache(checksums))
    ) {
      if (isHashVerified(download, cachedHash)) {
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
  const candidateKeys = findCandidateCacheKeys(download, checksums, hashIndex);
  const resolvedFolder = resolveDownloadFolderFast(downloadFolder);

  for (const key of candidateKeys) {
    const cachedHash = checksums[key];
    if (!cachedHash || !isHashVerified(download, cachedHash)) continue;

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
      if (requireExactSize) {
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

async function moveFileCrossDevice(src: string, dst: string): Promise<void> {
  try {
    await renameWithWindowsRetry(src, dst);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      err instanceof Deno.errors.NotSupported ||
      /cross-device|EXDEV/i.test(msg)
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

async function hasSiblingMediaForStem(
  candidatePath: string,
  candidateStemLower: string,
): Promise<boolean> {
  const dir = dirname(candidatePath);
  const candidateLower = candidatePath.toLowerCase();
  const sidecarSet = new Set(SIDECAR_EXTENSIONS);
  try {
    for await (const entry of Deno.readDir(dir)) {
      if (!entry.isFile) continue;
      const fullPath = resolve(dir, entry.name);
      const lower = fullPath.toLowerCase();
      if (lower === candidateLower) continue;
      if (stripFileExtension(lower) !== candidateStemLower) continue;
      const dotIdx = lower.lastIndexOf(".");
      const ext = dotIdx !== -1 ? lower.slice(dotIdx) : "";
      if (!sidecarSet.has(ext)) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

async function transferSidecars(
  candidatePath: string,
  targetPath: string,
  mode: "relocate" | "hardlink",
): Promise<void> {
  const candidateStem = stripFileExtension(candidatePath);
  const targetStem = stripFileExtension(targetPath);

  // Check which sidecars actually exist before spending a Deno.readDir on sibling checks
  const existingExts: string[] = [];
  await Promise.all(
    SIDECAR_EXTENSIONS.map(async (ext) => {
      const oldSidecar = `${candidateStem}${ext}`;
      const newSidecar = `${targetStem}${ext}`;
      if (normalizeFsKey(oldSidecar) === normalizeFsKey(newSidecar)) return;
      try {
        const st = await Deno.stat(oldSidecar);
        if (st.isFile) existingExts.push(ext);
      } catch {
        // Sidecar not present
      }
    }),
  );
  if (existingExts.length === 0) return;

  const copyInsteadOfMove = mode === "relocate" &&
    await hasSiblingMediaForStem(candidatePath, candidateStem.toLowerCase());

  await Promise.all(
    existingExts.map(async (ext) => {
      const oldSidecar = `${candidateStem}${ext}`;
      const newSidecar = `${targetStem}${ext}`;
      if (mode === "relocate" && !copyInsteadOfMove) {
        await moveFileCrossDevice(oldSidecar, newSidecar).catch(() => {});
      } else if (copyInsteadOfMove) {
        await Deno.copyFile(oldSidecar, newSidecar).catch(() => {});
      } else {
        try {
          await Deno.link(oldSidecar, newSidecar);
        } catch (err) {
          if (
            !(err instanceof Deno.errors.NotFound) &&
            !(err instanceof Deno.errors.AlreadyExists)
          ) {
            await Deno.copyFile(oldSidecar, newSidecar).catch(() => {});
          }
        }
      }
    }),
  );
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
            await Deno.remove(targetPath).catch(() => {});
            try {
              await Deno.link(candidatePath, targetPath);
            } catch {
              await Deno.copyFile(candidatePath, targetPath);
            }
          } else {
            await Deno.copyFile(candidatePath, targetPath);
          }
        }
      }

      await transferSidecars(candidatePath, targetPath, mode);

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
      return false;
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
  const keys = Object.keys(checksums);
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

const latin1Decoder = new TextDecoder("latin1");

/**
 * Validates the binary header and trailer structure of common ebook and archive formats
 * (`.pdf`, `.epub`, `.cbz`, `.zip`, `.gz`, `.tgz`, `.bz2`, `.xz`, `.mobi`, `.prc`)
 * to catch truncated or corrupted files even when API hashes are absent or stale.
 */
async function testArchiveIntegrity(
  command: "unzip" | "tar",
  args: string[],
): Promise<{ valid: boolean; reason?: string }> {
  try {
    const { success, code } = await new Deno.Command(command, {
      args,
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).output();
    // Info-ZIP `unzip -tq` returns exit code 1 for benign warnings (e.g., extra SFX bytes)
    const ok = command === "unzip" ? (code === 0 || code === 1) : success;
    return ok ? { valid: true } : {
      valid: false,
      reason: `Archive CRC/integrity test failed (${command})`,
    };
  } catch {
    // External tool unavailable; fall back to structural header/trailer result
    return { valid: true };
  }
}

export async function validateFileStructure(
  filePath: string,
  deepArchiveCheck = false,
  workerPool?: CryptoWorkerPool,
): Promise<{ valid: boolean; reason?: string }> {
  let file: Deno.FsFile;
  let size: number;
  try {
    const stat = await Deno.stat(filePath);
    if (!stat.isFile) return { valid: false, reason: "Not a regular file" };
    size = stat.size;
    if (size === 0) return { valid: false, reason: "Empty 0-byte file" };
    file = await Deno.open(filePath, { read: true });
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : "Cannot open file",
    };
  }

  let pendingDeepCheck:
    | { kind: "zip"; isEpub: boolean; isEmptyArchive: boolean }
    | { kind: "tar"; flag: string }
    | undefined;

  try {
    const lower = filePath.toLowerCase();
    const readChunk = (offset: number, length: number) =>
      readFileRange(file, offset, length);

    if (lower.endsWith(".pdf")) {
      if (size < 16) return { valid: false, reason: "PDF file too small" };
      const head = latin1Decoder.decode(
        await readChunk(0, Math.min(size, 1024)),
      );
      if (!head.includes("%PDF-")) {
        return { valid: false, reason: "Missing %PDF- header" };
      }
      const tailLen = Math.min(size, 2048);
      const tail = latin1Decoder.decode(
        await readChunk(size - tailLen, tailLen),
      );
      if (!tail.includes("%%EOF")) {
        return {
          valid: false,
          reason: "Missing %%EOF trailer (truncated PDF)",
        };
      }
      return { valid: true };
    }

    if (
      lower.endsWith(".zip") ||
      lower.endsWith(".epub") ||
      lower.endsWith(".cbz")
    ) {
      if (size < 22) {
        return { valid: false, reason: "ZIP/EPUB/CBZ archive too small" };
      }
      const head = await readChunk(0, 4);
      const isLocalHeader = head[0] === 0x50 && head[1] === 0x4b &&
        head[2] === 0x03 && head[3] === 0x04;
      const isEmptyArchive = head[0] === 0x50 && head[1] === 0x4b &&
        head[2] === 0x05 && head[3] === 0x06;
      if (!isLocalHeader && !isEmptyArchive) {
        return { valid: false, reason: "Missing PKZIP magic header" };
      }
      const tailLen = Math.min(size, 65558);
      const tail = await readChunk(size - tailLen, tailLen);
      const eocd = findZipEocd(tail);
      if (!eocd) {
        return {
          valid: false,
          reason:
            "Missing ZIP End of Central Directory record (truncated archive)",
        };
      }
      if (!isEmptyArchive) {
        if (
          eocd.cdSize !== 0xffffffff &&
          eocd.cdOffset !== 0xffffffff &&
          eocd.cdSize > 0
        ) {
          if (eocd.cdOffset + eocd.cdSize > size) {
            return {
              valid: false,
              reason: "ZIP Central Directory offset out of bounds",
            };
          }
          const cdHead = await readChunk(eocd.cdOffset, 4);
          if (
            cdHead.length < 4 ||
            cdHead[0] !== 0x50 ||
            cdHead[1] !== 0x4b ||
            cdHead[2] !== 0x01 ||
            cdHead[3] !== 0x02
          ) {
            return {
              valid: false,
              reason: "Corrupt ZIP Central Directory header",
            };
          }
        }
      }
      if (deepArchiveCheck) {
        pendingDeepCheck = {
          kind: "zip",
          isEpub: lower.endsWith(".epub"),
          isEmptyArchive,
        };
      } else {
        return { valid: true };
      }
    } else if (lower.endsWith(".cbr")) {
      if (size < 20) return { valid: false, reason: "CBR archive too small" };
      const head = await readChunk(0, 7);
      const isRar = head[0] === 0x52 &&
        head[1] === 0x61 &&
        head[2] === 0x72 &&
        head[3] === 0x21 &&
        head[4] === 0x1a &&
        head[5] === 0x07;
      // Publishers on Humble occasionally upload PKZIP archives with a .cbr extension
      const isPkZip = head[0] === 0x50 &&
        head[1] === 0x4b &&
        ((head[2] === 0x03 && head[3] === 0x04) ||
          (head[2] === 0x05 && head[3] === 0x06));
      if (!isRar && !isPkZip) {
        return { valid: false, reason: "Missing RAR/ZIP magic header on CBR" };
      }
      return { valid: true };
    } else if (lower.endsWith(".gz") || lower.endsWith(".tgz")) {
      if (size < 18) return { valid: false, reason: "Gzip archive too small" };
      const head = await readChunk(0, 2);
      if (head[0] !== 0x1f || head[1] !== 0x8b) {
        return { valid: false, reason: "Missing gzip magic header" };
      }
      if (
        deepArchiveCheck &&
        (lower.endsWith(".tar.gz") || lower.endsWith(".tgz"))
      ) {
        pendingDeepCheck = { kind: "tar", flag: "-tzf" };
      } else {
        return { valid: true };
      }
    } else if (lower.endsWith(".bz2") || lower.endsWith(".tbz2")) {
      if (size < 14) return { valid: false, reason: "Bzip2 archive too small" };
      const head = await readChunk(0, 3);
      if (head[0] !== 0x42 || head[1] !== 0x5a || head[2] !== 0x68) {
        return { valid: false, reason: "Missing BZh header" };
      }
      if (
        deepArchiveCheck &&
        (lower.endsWith(".tar.bz2") || lower.endsWith(".tbz2"))
      ) {
        pendingDeepCheck = { kind: "tar", flag: "-tjf" };
      } else {
        return { valid: true };
      }
    } else if (lower.endsWith(".xz") || lower.endsWith(".txz")) {
      if (size < 32) return { valid: false, reason: "XZ archive too small" };
      const head = await readChunk(0, 6);
      if (
        head[0] !== 0xfd ||
        head[1] !== 0x37 ||
        head[2] !== 0x7a ||
        head[3] !== 0x58 ||
        head[4] !== 0x5a ||
        head[5] !== 0x00
      ) {
        return { valid: false, reason: "Missing XZ magic header" };
      }
      const tail = await readChunk(size - 2, 2);
      if (tail[0] !== 0x59 || tail[1] !== 0x5a) {
        return { valid: false, reason: "Missing XZ YZ stream footer" };
      }
      if (
        deepArchiveCheck &&
        (lower.endsWith(".tar.xz") || lower.endsWith(".txz"))
      ) {
        pendingDeepCheck = { kind: "tar", flag: "-tJf" };
      } else {
        return { valid: true };
      }
    } else if (lower.endsWith(".tar")) {
      if (size < 512) return { valid: false, reason: "TAR archive too small" };
      const ustar = latin1Decoder.decode(await readChunk(257, 5));
      if (ustar !== "ustar") {
        if (!deepArchiveCheck) {
          return { valid: true };
        }
      }
      if (deepArchiveCheck) {
        pendingDeepCheck = { kind: "tar", flag: "-tf" };
      } else {
        return { valid: true };
      }
    } else if (lower.endsWith(".mobi") || lower.endsWith(".prc")) {
      if (size < 68) return { valid: false, reason: "MOBI file too small" };
      const ident = latin1Decoder.decode(await readChunk(60, 8));
      if (ident !== "BOOKMOBI" && ident !== "TEXtREAd") {
        return { valid: false, reason: "Missing BOOKMOBI/PalmDOC header" };
      }
      return { valid: true };
    } else if (lower.endsWith(".flac")) {
      if (size < 16) return { valid: false, reason: "FLAC file too small" };
      const head = latin1Decoder.decode(await readChunk(0, 4));
      if (head !== "fLaC") {
        return { valid: false, reason: "Missing fLaC magic header" };
      }
      return { valid: true };
    } else if (lower.endsWith(".ogg") || lower.endsWith(".opus")) {
      if (size < 28) return { valid: false, reason: "Ogg/Opus file too small" };
      const head = latin1Decoder.decode(await readChunk(0, 4));
      if (head !== "OggS") {
        return { valid: false, reason: "Missing OggS magic header" };
      }
      return { valid: true };
    } else if (lower.endsWith(".mp3")) {
      if (size < 16) return { valid: false, reason: "MP3 file too small" };
      const head = await readChunk(0, 3);
      const isId3 = head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33;
      const isSync = head[0] === 0xff && (head[1] & 0xe0) === 0xe0;
      if (!isId3 && !isSync) {
        return { valid: false, reason: "Missing ID3 or MP3 frame sync header" };
      }
      return { valid: true };
    } else if (
      lower.endsWith(".mp4") ||
      lower.endsWith(".m4a") ||
      lower.endsWith(".m4b") ||
      lower.endsWith(".m4v")
    ) {
      if (size < 16) return { valid: false, reason: "MP4/M4A file too small" };
      const ident = latin1Decoder.decode(await readChunk(4, 4));
      if (
        ident !== "ftyp" &&
        ident !== "moov" &&
        ident !== "mdat" &&
        ident !== "wide" &&
        ident !== "free"
      ) {
        return { valid: false, reason: "Missing ISO BMFF atom header" };
      }
      return { valid: true };
    } else if (lower.endsWith(".wav")) {
      if (size < 16) return { valid: false, reason: "WAV file too small" };
      const head = await readChunk(0, 12);
      const riff = latin1Decoder.decode(head.subarray(0, 4));
      const wave = latin1Decoder.decode(head.subarray(8, 12));
      if (riff !== "RIFF" || wave !== "WAVE") {
        return { valid: false, reason: "Missing RIFF/WAVE header" };
      }
      return { valid: true };
    } else if (lower.endsWith(".aiff") || lower.endsWith(".aif")) {
      if (size < 16) return { valid: false, reason: "AIFF file too small" };
      const head = await readChunk(0, 12);
      const form = latin1Decoder.decode(head.subarray(0, 4));
      const aiff = latin1Decoder.decode(head.subarray(8, 12));
      if (form !== "FORM" || (aiff !== "AIFF" && aiff !== "AIFC")) {
        return { valid: false, reason: "Missing FORM/AIFF header" };
      }
      return { valid: true };
    } else if (lower.endsWith(".mkv") || lower.endsWith(".webm")) {
      if (size < 16) return { valid: false, reason: "MKV/WebM file too small" };
      const head = await readChunk(0, 4);
      if (
        head[0] !== 0x1a ||
        head[1] !== 0x45 ||
        head[2] !== 0xdf ||
        head[3] !== 0xa3
      ) {
        return { valid: false, reason: "Missing EBML magic header" };
      }
      return { valid: true };
    } else if (lower.endsWith(".avi")) {
      if (size < 16) return { valid: false, reason: "AVI file too small" };
      const head = await readChunk(0, 12);
      const riff = latin1Decoder.decode(head.subarray(0, 4));
      const avi = latin1Decoder.decode(head.subarray(8, 12));
      if (riff !== "RIFF" || avi !== "AVI ") {
        return { valid: false, reason: "Missing RIFF/AVI header" };
      }
      return { valid: true };
    } else if (lower.endsWith(".mov")) {
      if (size < 16) return { valid: false, reason: "MOV file too small" };
      const ident = latin1Decoder.decode(await readChunk(4, 4));
      if (
        ident !== "ftyp" &&
        ident !== "moov" &&
        ident !== "mdat" &&
        ident !== "wide" &&
        ident !== "free"
      ) {
        return { valid: false, reason: "Missing QuickTime atom header" };
      }
      return { valid: true };
    } else if (lower.endsWith(".aac")) {
      if (size < 16) return { valid: false, reason: "AAC file too small" };
      const head = await readChunk(0, 3);
      const isAdts = head[0] === 0xff && (head[1] & 0xf0) === 0xf0;
      const isId3 = head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33;
      if (!isAdts && !isId3) {
        return { valid: false, reason: "Missing ADTS/ID3 header on AAC" };
      }
      return { valid: true };
    } else {
      return { valid: true };
    }
  } finally {
    file.close();
  }

  // Run pure-Deno / external deep checks after releasing `file`
  if (pendingDeepCheck?.kind === "zip") {
    if (pendingDeepCheck.isEpub) {
      if (pendingDeepCheck.isEmptyArchive) {
        return { valid: false, reason: "EPUB missing META-INF/container.xml" };
      }
      const hasContainer = await hasZipEntry(
        filePath,
        "META-INF/container.xml",
        true,
      );
      if (hasContainer !== true) {
        return {
          valid: false,
          reason: hasContainer === false
            ? "EPUB missing META-INF/container.xml"
            : "EPUB ZIP Central Directory unreadable",
        };
      }
    }
    if (!pendingDeepCheck.isEmptyArchive) {
      const pureZip = workerPool
        ? await workerPool.verifyZip(filePath)
        : await verifyZipArchiveIntegrity(filePath);
      if (!pureZip.unsupported) {
        return { valid: pureZip.valid, reason: pureZip.reason };
      }
      return await testArchiveIntegrity("unzip", ["-tq", filePath]);
    }
    return { valid: true };
  }
  if (pendingDeepCheck?.kind === "tar") {
    return await testArchiveIntegrity("tar", [pendingDeepCheck.flag, filePath]);
  }
  return { valid: true };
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
