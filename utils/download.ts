import { newQueue } from "@henrygd/queue";
import { retry, RetryError } from "@std/async";
import { delay } from "@std/async/delay";
import { cyan } from "@std/fmt/colors";
import { resolve } from "@std/path/resolve";
import { MultiBarWrapper, progressDebug } from "./progressWrapper.ts";
import {
  extractArchiveDetailed,
  getExtractedDirPath,
  isExtractableArchive,
} from "./archives.ts";
import {
  addChecksumToHashIndex,
  buildChecksumHashIndex,
  checkSignatureMatch,
  checksum,
  computeFileHash,
  getChecksumCacheKey,
  getChecksumEntry,
  getRequiredHashOptions,
  isHashVerified,
  tryHardlinkExistingFile,
  tryRelocateExistingFile,
  validateFileStructure,
} from "./checksums.ts";
import {
  cacheFileName,
  createRetryOptions,
  retryOptions,
} from "./constants.ts";
import {
  downloadCoverArt,
  writeComicInfoSidecar,
  writeNfoSidecar,
  writeOpfSidecar,
} from "./fileUtils.ts";
import { formatBytes } from "./formatNumbers.ts";
import {
  ensureDirCached,
  isChecksumCacheDirty,
  writeJsonFile,
} from "./fsStore.ts";
import { parseSize } from "./generic.ts";
import { globalBandwidthLimiter, StreamProgress } from "./streamProgress.ts";

import { DownloadInfo, Options, Queues, Totals } from "../types/general.ts";
import { Checksums } from "../types/bundle.ts";
import { getTroveURL, parseRetryAfterMs, refreshDownloadUrl } from "./web.ts";

// Track in-flight temporary .part files so SIGINT/SIGTERM can clean them up synchronously
const activePartFiles = new Set<string>();

/**
 * Returns the read-only set of currently active `.part` file paths.
 */
export function getActivePartFiles(): ReadonlySet<string> {
  return activePartFiles;
}

function recordFailedDownload(
  totals: Totals | undefined,
  download: DownloadInfo,
  error: string,
): void {
  if (!totals) return;
  totals.failedDownloads = totals.failedDownloads ?? [];
  totals.failedDownloads.push({
    fileName: download.fileName,
    bundle: download.bundle,
    error,
  });
}

const extractionQueue = newQueue(2);
const activeExtractionPromises = new Set<Promise<void>>();
const activeChecksumFlushPromises = new Set<Promise<void>>();

export async function waitForExtractions(): Promise<void> {
  await extractionQueue.done();
  if (activeExtractionPromises.size > 0) {
    await Promise.allSettled([...activeExtractionPromises]);
  }
}

export function clearExtractionQueue(): void {
  try {
    extractionQueue.clear();
  } catch {
    // Ignore errors clearing extraction queue
  }
}

export async function waitForChecksumFlushes(): Promise<void> {
  if (activeChecksumFlushPromises.size > 0) {
    await Promise.allSettled([...activeChecksumFlushPromises]);
  }
}

function shellQuote(val: string): string {
  if (Deno.build.os === "windows") {
    return `"${val.replaceAll('"', '""')}"`;
  }
  return `'${val.replaceAll("'", "'\\''")}'`;
}

/**
 * Executes a user-configured shell hook (`--on-download` or `--post-sync`),
 * substituting template tokens with safely quoted values and exposing `HB_*` env vars.
 */
export async function runShellHook(
  template: string,
  vars: Record<string, string>,
  progress?: MultiBarWrapper,
): Promise<boolean> {
  const rendered = template.replace(
    /\{([a-zA-Z0-9_]+)\}/g,
    (match, key) => Object.hasOwn(vars, key) ? shellQuote(vars[key]) : match,
  );
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) {
    env[`HB_${k.toUpperCase()}`] = v;
  }
  try {
    const isWin = Deno.build.os === "windows";
    const { success, code } = await new Deno.Command(isWin ? "cmd" : "sh", {
      args: isWin ? ["/c", rendered] : ["-c", rendered],
      env,
      stdout: "null",
      stderr: "null",
    }).output();
    if (!success) {
      progressDebug(progress, `Hook exited with code ${code}: ${rendered}`);
    }
    return success;
  } catch (err) {
    progressDebug(
      progress,
      `Hook execution failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
}

async function extractAndMaybeClean(
  filePath: string,
  overwrite: boolean,
  progress: MultiBarWrapper,
  options?: Options,
  totals?: Totals,
): Promise<void> {
  const result = await extractArchiveDetailed(filePath, overwrite, progress)
    .catch(() => "failed" as const);
  if (result === "extracted") {
    if (totals) {
      totals.extractedArchives = (totals.extractedArchives ?? 0) + 1;
    }
  }
  if (
    (result === "extracted" || result === "already_exists") &&
    options?.extractClean
  ) {
    await Deno.remove(filePath).catch(() => {});
  }
}

/**
 * Removes any currently active `.part` files synchronously (called on SIGINT/SIGTERM).
 */
export function cleanupActivePartFilesSync(): void {
  for (const partPath of activePartFiles) {
    try {
      Deno.removeSync(partPath);
    } catch {
      // Ignore if already removed or renamed
    }
  }
  activePartFiles.clear();
}

/**
 * Downloads a single file from Humble Bundle to a temporary `.part` file,
 * tracks stream progress, calculates and verifies checksums on the fly,
 * and atomically renames the file to its final path on completion.
 * If authentication on the URL has expired (401/403), attempts to refresh the URL.
 *
 * @param download Target download item
 * @param progress MultiBarWrapper progress logger
 * @param checksums Checksum cache dictionary to update with calculated hash
 * @param signal Optional AbortSignal to cancel download
 * @param options Runtime options for URL refreshing
 * @param totals Optional Totals counter
 */
export async function doDownload(
  download: DownloadInfo,
  progress: MultiBarWrapper,
  checksums: Record<string, Checksums>,
  signal?: AbortSignal,
  options?: Options,
  totals?: Totals,
  onBytesTransferred?: (bytes: number) => void,
): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  // Sign Vault/Bundle URLs lazily right before downloading
  if (download.webFilename && options) {
    download.url = download.entitlementId
      ? await refreshDownloadUrl(download, options, false, signal)
      : await getTroveURL(
        download.machineName,
        download.webFilename,
        options,
        download.subProductId,
      );
  }
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }

  const filePath = resolve(download.filePath);
  const resumePartPath = `${filePath}.part`;
  await ensureDirCached(download.downloadPath);

  // Claim the resumable .part path before inspecting/requesting HTTP Range so
  // concurrent workers never send Range against a file owned by another worker.
  const canResumePart = !activePartFiles.has(resumePartPath);
  const partPath = canResumePart
    ? resumePartPath
    : `${filePath}.${crypto.randomUUID()}.part`;
  activePartFiles.add(partPath);

  let saveFile: Deno.FsFile | undefined;
  let existingPartSize = 0;

  try {
    if (canResumePart) {
      try {
        const partStat = await Deno.stat(partPath);
        if (partStat.isFile && partStat.size > 0) {
          existingPartSize = partStat.size;
        }
      } catch {
        // No existing .part file
      }
    }

    const stallController = new AbortController();
    const effectiveSignal = signal
      ? AbortSignal.any([signal, stallController.signal])
      : stallController.signal;
    const stallTimeoutMs = (options?.stallTimeout ?? 60) * 1000;

    const fetchWithRange = (url: URL, offset: number) => {
      const headers = new Headers();
      if (offset > 0) {
        headers.set("Range", `bytes=${offset}-`);
      }
      return fetch(url, { signal: effectiveSignal, headers });
    };

    let alreadyCompletePart = false;
    const handle416 = async (
      resp: Response,
      url: URL,
    ): Promise<Response> => {
      if (resp.status === 416 && existingPartSize > 0) {
        const cr = resp.headers.get("content-range");
        const totalMatch = cr?.match(/\/(\d+)$/);
        const remoteTotal = totalMatch
          ? Number(totalMatch[1])
          : download.file_size;
        await resp.body?.cancel().catch(() => {});
        if (
          remoteTotal && remoteTotal > 0 && existingPartSize === remoteTotal
        ) {
          alreadyCompletePart = true;
          return resp;
        }
        await Deno.remove(partPath).catch(() => {});
        existingPartSize = 0;
        return fetchWithRange(url, 0);
      }
      return resp;
    };

    const handleRateLimitOrRefresh = async (
      resp: Response,
      offset: number,
    ): Promise<Response> => {
      if (resp.status === 429 || resp.status === 503) {
        const waitMs = parseRetryAfterMs(resp.headers.get("retry-after")) ??
          2000;
        await resp.body?.cancel().catch(() => {});
        await delay(waitMs, { signal });
        throw new Error(`HTTP ${resp.status}: ${resp.statusText}`);
      }
      if (!resp.ok) {
        if (
          (resp.status === 403 || resp.status === 401 || resp.status === 404) &&
          options
        ) {
          await resp.body?.cancel().catch(() => {});
          progressDebug(
            progress,
            `URL expired for ${download.fileName}, refreshing...`,
          );
          if (signal?.aborted) {
            throw signal.reason ?? new DOMException("Aborted", "AbortError");
          }
          download.url = download.webFilename && !download.entitlementId
            ? await getTroveURL(
              download.machineName,
              download.webFilename,
              options,
              download.subProductId,
              true,
            )
            : await refreshDownloadUrl(download, options, true, signal);
          const refreshed = await handle416(
            await fetchWithRange(download.url, offset),
            download.url,
          );
          if (alreadyCompletePart) {
            return refreshed;
          }
          if (refreshed.status === 429 || refreshed.status === 503) {
            const waitMs =
              parseRetryAfterMs(refreshed.headers.get("retry-after")) ?? 2000;
            await refreshed.body?.cancel().catch(() => {});
            await delay(waitMs, { signal });
            throw new Error(
              `HTTP ${refreshed.status}: ${refreshed.statusText}`,
            );
          }
          if (!refreshed.ok) {
            await refreshed.body?.cancel().catch(() => {});
            throw new Error(
              `Failed to download after refresh: HTTP ${refreshed.status} ${refreshed.statusText}`,
            );
          }
          return refreshed;
        }
        await resp.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${resp.status}: ${resp.statusText}`);
      }
      return resp;
    };

    let req = await handle416(
      await fetchWithRange(download.url, existingPartSize),
      download.url,
    );
    if (!alreadyCompletePart) {
      req = await handleRateLimitOrRefresh(req, existingPartSize);
    }

    let isPartial = !alreadyCompletePart && req.status === 206 &&
      existingPartSize > 0;
    if (isPartial) {
      const cr = req.headers.get("content-range");
      const rangeMatch = cr?.match(/^bytes\s+(\d+)-\d+\/(\d+|\*)$/i);
      const startMismatch = Boolean(
        rangeMatch && Number(rangeMatch[1]) !== existingPartSize,
      );
      const totalMismatch = Boolean(
        download.file_size &&
          download.file_size > 0 &&
          rangeMatch &&
          rangeMatch[2] !== "*" &&
          Number(rangeMatch[2]) !== download.file_size,
      );
      if (!cr || !rangeMatch || startMismatch || totalMismatch) {
        await req.body?.cancel().catch(() => {});
        await Deno.remove(partPath).catch(() => {});
        existingPartSize = 0;
        isPartial = false;
        req = await handleRateLimitOrRefresh(
          await fetchWithRange(download.url, 0),
          0,
        );
      }
    }
    const contentLength = alreadyCompletePart
      ? 0
      : Number(req.headers.get("content-length")) || 0;
    const expectedTotalSize = alreadyCompletePart
      ? existingPartSize
      : isPartial
      ? (contentLength > 0 ? existingPartSize + contentLength : 0)
      : contentLength;

    // Only compute the hash algorithm(s) actually needed by `download` (handling swapped lengths)
    const hashOptions = getRequiredHashOptions(download);

    let hash: Checksums;
    if (alreadyCompletePart) {
      const fullFile = await Deno.open(partPath, { read: true });
      try {
        hash = await computeFileHash(fullFile.readable, hashOptions);
      } finally {
        try {
          fullFile.close();
        } catch {
          // Already closed by readable stream
        }
      }
    } else {
      if (!req.body) {
        throw new Error("Response body is empty");
      }

      saveFile = await Deno.open(
        partPath,
        isPartial
          ? { read: true, write: true, create: true, append: true }
          : { read: true, write: true, create: true, truncate: true },
      );

      const fileStream = saveFile.writable;
      const downloadStream = req.body.pipeThrough(
        new StreamProgress(
          contentLength,
          download.filePath,
          progress,
          isPartial ? "Resuming" : "Downloading",
          cyan,
          globalBandwidthLimiter,
          effectiveSignal,
          {
            onBytes: onBytesTransferred,
            stallTimeoutMs,
            onStall: () =>
              stallController.abort(
                new Error(
                  `Download stalled for ${
                    options?.stallTimeout ?? 60
                  }s: ${download.fileName}`,
                ),
              ),
          },
        ),
      );

      if (isPartial && partPath === resumePartPath) {
        await downloadStream.pipeTo(fileStream);
        const fullFile = await Deno.open(partPath, { read: true });
        try {
          hash = await computeFileHash(fullFile.readable, hashOptions);
        } finally {
          try {
            fullFile.close();
          } catch {
            // Already closed by readable stream
          }
        }
      } else {
        const [writeStream, checksumStream] = downloadStream.tee();
        try {
          const [streamHash] = await Promise.all([
            computeFileHash(checksumStream, hashOptions),
            writeStream.pipeTo(fileStream),
          ]);
          hash = streamHash;
        } catch (streamErr) {
          await writeStream.cancel().catch(() => {});
          await checksumStream.cancel().catch(() => {});
          throw streamErr;
        }
      }
    }

    const stat = await Deno.stat(partPath);
    const hasContentEncoding = !alreadyCompletePart &&
      Boolean(req.headers.get("content-encoding"));
    if (
      expectedTotalSize > 0 &&
      !hasContentEncoding &&
      stat.size !== expectedTotalSize
    ) {
      throw new Error(
        `Incomplete download for ${download.fileName}: received ${stat.size} of ${expectedTotalSize} bytes`,
      );
    }

    const cacheKey = getChecksumCacheKey(
      download.filePath,
      download.fileName,
      options?.downloadFolder,
    );
    const existingEntry = getChecksumEntry(
      checksums,
      cacheKey,
      download.fileName,
    );
    const previousErrors = existingEntry?.hashErrors ?? 0;

    hash.verifiedSize = stat.size;
    if ((download.sha1 || download.md5) && !isHashVerified(download, hash)) {
      const errorCount = previousErrors + 1;
      hash.hashErrors = errorCount;
      hash.failedApiHash = `${download.sha1?.trim().toLowerCase() ?? ""}|${
        download.md5?.trim().toLowerCase() ?? ""
      }`;
      if (totals) {
        totals.hashErrors = (totals.hashErrors ?? 0) + 1;
      }
      if (options?.strictChecksums) {
        await Deno.remove(partPath).catch(() => {});
        throw new Error(
          `Strict checksum mismatch for ${download.fileName} (calculated sha1=${
            hash.sha1 ?? "none"
          } md5=${hash.md5 ?? "none"}, expected sha1=${
            download.sha1 ?? "none"
          } md5=${download.md5 ?? "none"})`,
        );
      }
      progressDebug(
        progress,
        `Warning: API checksum mismatch #${errorCount} for ${download.fileName} (calculated sha1=${
          hash.sha1 ?? "none"
        } md5=${hash.md5 ?? "none"}, API expected sha1=${
          download.sha1 ?? "none"
        } md5=${download.md5 ?? "none"}). Keeping downloaded file.`,
      );
    }

    await Deno.rename(partPath, filePath);
    if (totals) {
      totals.downloadedBytes = (totals.downloadedBytes ?? 0) + stat.size;
    }
    if (options?.preserveMtime && !isNaN(download.date.getTime())) {
      await Deno.utime(filePath, download.date, download.date).catch(() => {});
      hash.verifiedMtime = download.date.getTime();
    } else if (stat.mtime) {
      hash.verifiedMtime = stat.mtime.getTime();
    }
    checksums[cacheKey] = hash;
    await applyPostDownloadSidecars(download, true, options, signal);
    if (options?.onDownload && !options?.dryRun) {
      await runShellHook(
        options.onDownload,
        {
          file: filePath,
          dir: download.downloadPath,
          bundle: download.bundle,
          product: download.name,
          format: download.structName,
        },
        progress,
      );
    }
    if (options?.extract) {
      const extPromise = extractionQueue.add(() =>
        extractAndMaybeClean(filePath, true, progress, options, totals)
      );
      activeExtractionPromises.add(extPromise);
      extPromise.finally(() => activeExtractionPromises.delete(extPromise));
    }
  } catch (err) {
    if (saveFile) {
      try {
        saveFile.close();
      } catch {
        // Already closed by writable stream
      }
    }
    // Remove non-resumable unique temp files; keep resumePartPath if partial bytes were written so retry can resume
    if (partPath !== resumePartPath) {
      await Deno.remove(partPath).catch(() => {});
    }
    throw err;
  } finally {
    activePartFiles.delete(partPath);
  }
}

async function applyPostDownloadSidecars(
  download: DownloadInfo,
  overwrite: boolean,
  options?: Options,
  signal?: AbortSignal,
): Promise<void> {
  // Run cover art first so `.opf` / `.nfo` can discover embedded/extracted covers on first run
  if (options?.covers) {
    await downloadCoverArt(download, overwrite, signal).catch(() => {});
  }
  const metadataTasks: Promise<unknown>[] = [];
  if (options?.opf) {
    metadataTasks.push(writeOpfSidecar(download, overwrite).catch(() => {}));
  }
  if (options?.nfo) {
    metadataTasks.push(writeNfoSidecar(download, overwrite).catch(() => {}));
  }
  if (options?.comicInfo) {
    metadataTasks.push(
      writeComicInfoSidecar(download, overwrite).catch(() => {}),
    );
  }
  if (metadataTasks.length > 0) {
    await Promise.all(metadataTasks);
  }
}

/**
 * Creates a debounced periodic checkpoint flusher for `checksums.json`.
 */
export function createChecksumFlusher(
  options: Options | undefined,
  checksums: Record<string, Checksums>,
  batchSize = 20,
): () => Promise<void> {
  let pendingCacheUpdates = 0;
  let flushInFlight = false;
  return async () => {
    pendingCacheUpdates++;
    if (
      options?.downloadFolder &&
      !options.dryRun &&
      pendingCacheUpdates >= batchSize &&
      !flushInFlight &&
      isChecksumCacheDirty(checksums)
    ) {
      pendingCacheUpdates = 0;
      flushInFlight = true;
      const flushPromise = writeJsonFile(
        options.downloadFolder,
        cacheFileName,
        checksums,
      )
        .catch(() => {})
        .finally(() => {
          flushInFlight = false;
          activeChecksumFlushPromises.delete(flushPromise);
        });
      activeChecksumFlushPromises.add(flushPromise);
      await flushPromise;
    }
  };
}

interface EnqueueDownloadParams {
  download: DownloadInfo;
  progress: MultiBarWrapper;
  checksums: Record<string, Checksums>;
  queues: Queues;
  totals: Totals;
  progressBar: { increment: () => void };
  signal?: AbortSignal;
  options?: Options;
  actionLabel?: string;
  onSuccess?: () => Promise<void> | void;
  onStart?: () => void;
  onFinish?: () => void;
  onBytesTransferred?: (bytes: number) => void;
}

function enqueueDownloadWithRetry({
  download,
  progress,
  checksums,
  queues,
  totals,
  progressBar,
  signal,
  options,
  actionLabel = "download",
  onSuccess,
  onStart,
  onFinish,
  onBytesTransferred,
}: EnqueueDownloadParams): void {
  const effectiveRetry = createRetryOptions(
    options?.retries ?? retryOptions.maxAttempts,
  );
  queues.downloads.add(async () => {
    if (signal?.aborted) return;
    onStart?.();

    try {
      await retry(
        async () => {
          if (signal?.aborted) {
            throw signal.reason ?? new DOMException("Aborted", "AbortError");
          }
          return await doDownload(
            download,
            progress,
            checksums,
            signal,
            options,
            totals,
            onBytesTransferred,
          ).catch((err) => {
            if (signal?.aborted) throw err;
            progressDebug(
              progress,
              `Error ${actionLabel}ing `,
              download.fileName,
            );
            progressDebug(progress, err.message);
            if (err instanceof RetryError) {
              progressDebug(progress, "Retry error :", err.message);
              progressDebug(progress, "Error cause :", err.cause);
            }
            throw err;
          });
        },
        {
          ...effectiveRetry,
          ...(signal
            ? {
              maxAttempts: signal.aborted ? 1 : effectiveRetry.maxAttempts,
            }
            : {}),
        },
      );
      totals.doneDownloads++;
      if (onSuccess) await onSuccess();
    } catch (err) {
      if (signal?.aborted) return;
      const errorMsg = err instanceof Error ? err.message : String(err);
      progress.log(
        `Failed to ${actionLabel} ${download.fileName} after ${effectiveRetry.maxAttempts} attempts: ${errorMsg}`,
      );
      recordFailedDownload(totals, download, errorMsg);
    } finally {
      onFinish?.();
      if (!signal?.aborted) {
        progressBar.increment();
      }
    }
  });
}

/**
 * Enqueues a list of filtered downloads into parallel processing queues.
 * Verifies local checksums before queuing actual network downloads, and applies retry logic.
 *
 * @param filteredBundles Array of items to download
 * @param progress MultiBarWrapper progress manager
 * @param checksums Checksums dictionary
 * @param queues Worker queues
 * @param totals Statistics tracker
 * @param signal Optional AbortSignal
 * @param options Runtime options
 */
async function isExtractedArchiveVerifiedOnDisk(
  download: DownloadInfo,
  checksums: Record<string, Checksums>,
  cacheKey: string,
  options?: Options,
): Promise<boolean> {
  if (
    !options?.extract || !options?.extractClean ||
    !isExtractableArchive(download.filePath)
  ) {
    return false;
  }
  const cached = getChecksumEntry(checksums, cacheKey, download.fileName);
  if (
    !cached ||
    !((download.sha1 || download.md5)
      ? isHashVerified(download, cached)
      : Boolean(cached.verifiedSize))
  ) {
    return false;
  }
  try {
    const dirStat = await Deno.stat(getExtractedDirPath(download.filePath));
    return dirStat.isDirectory;
  } catch {
    return false;
  }
}

export function downloadItems(
  filteredBundles: DownloadInfo[],
  progress: MultiBarWrapper,
  checksums: Record<string, Checksums>,
  queues: Queues,
  totals: Totals,
  signal?: AbortSignal,
  options?: Options,
): void {
  globalBandwidthLimiter.setRate(parseSize(options?.rateLimit) ?? 0);
  const downloadProgress = progress.create(filteredBundles.length, 0, {
    file: "Download Queue",
  });

  const hashIndex = buildChecksumHashIndex(checksums);
  const activeTargetPaths = new Set(
    filteredBundles.map((d) => resolve(d.filePath).toLowerCase()),
  );
  const maybeFlushChecksums = createChecksumFlusher(options, checksums);
  const maxDownloads = options?.limit;
  const maxTotalBytes = parseSize(options?.maxBytes);
  let queuedDownloadsCount = 0;
  let queuedDownloadBytes = 0;
  let activeDownloadsCount = 0;
  let totalBytesTransferred = 0;
  const startTimeMs = Date.now();
  const inFlightByHash = new Map<string, Promise<void>>();

  const updateSummaryFooter = () => {
    if (options?.dryRun) return;
    const elapsedSec = Math.max((Date.now() - startTimeMs) / 1000, 0.1);
    const avgSpeed = formatBytes(totalBytesTransferred / elapsedSec);
    const failedCount = totals.failedDownloads?.length ?? 0;
    const queuedStr = queuedDownloadBytes > 0
      ? `/${formatBytes(queuedDownloadBytes)}`
      : "";
    progress.setSummary(
      `${activeDownloadsCount} active | ${avgSpeed}/s | ${
        formatBytes(totalBytesTransferred)
      }${queuedStr} | ${failedCount} failed`,
    );
  };

  for (const download of filteredBundles) {
    queues.fileCheck.add(async () => {
      if (signal?.aborted) return;

      const cacheKey = getChecksumCacheKey(
        download.filePath,
        download.fileName,
        options?.downloadFolder,
      );
      const prevEntryRef = checksums[cacheKey];
      let match = await checkSignatureMatch(
        download,
        checksums,
        progress,
        totals,
        options?.downloadFolder,
      );
      if (checksums[cacheKey] && checksums[cacheKey] !== prevEntryRef) {
        addChecksumToHashIndex(hashIndex, cacheKey, checksums[cacheKey]);
        await maybeFlushChecksums();
      }
      if (signal?.aborted) return;

      if (!match) {
        match = await isExtractedArchiveVerifiedOnDisk(
          download,
          checksums,
          cacheKey,
          options,
        );
      }

      if (!match) {
        // Check if the file already exists at an orphaned old path in downloadFolder
        match = await tryRelocateExistingFile(
          download,
          checksums,
          progress,
          totals,
          options?.downloadFolder,
          options?.dryRun,
          hashIndex,
          activeTargetPaths,
        );
      }

      if (!match && options?.linkDuplicates) {
        const dedupHash = download.sha1?.trim().toLowerCase() ||
          download.md5?.trim().toLowerCase();
        if (dedupHash && inFlightByHash.has(dedupHash)) {
          await inFlightByHash.get(dedupHash);
        }
        match = await tryHardlinkExistingFile(
          download,
          checksums,
          progress,
          totals,
          options?.downloadFolder,
          options?.dryRun,
          hashIndex,
        );
      }

      if (!match) {
        const itemSize = download.file_size ?? 0;
        const overLimit = maxDownloads !== undefined &&
          queuedDownloadsCount >= maxDownloads;
        const overBytes = maxTotalBytes !== undefined &&
          itemSize > 0 &&
          queuedDownloadBytes + itemSize > maxTotalBytes;
        if (overLimit || overBytes) {
          totals.skippedDownloads = (totals.skippedDownloads ?? 0) + 1;
          progressDebug(
            progress,
            `Skipping ${download.fileName}: download budget reached (--limit/--max-bytes)`,
          );
          downloadProgress.increment();
          return;
        }
        queuedDownloadsCount++;
        queuedDownloadBytes += itemSize;
        totals.queuedBytes = queuedDownloadBytes;
        totals.downloads++;
        if (options?.dryRun) {
          progress.log(`[Dry Run] Would download: ${download.filePath}`);
          totals.doneDownloads++;
          downloadProgress.increment();
          return;
        }
        let resolveHashWait: (() => void) | undefined;
        const dedupHash = options?.linkDuplicates
          ? (download.sha1?.trim().toLowerCase() ||
            download.md5?.trim().toLowerCase())
          : undefined;
        if (dedupHash && !inFlightByHash.has(dedupHash)) {
          inFlightByHash.set(
            dedupHash,
            new Promise<void>((r) => {
              resolveHashWait = r;
            }),
          );
        }
        updateSummaryFooter();
        enqueueDownloadWithRetry({
          download,
          progress,
          checksums,
          queues,
          totals,
          progressBar: downloadProgress,
          signal,
          options,
          actionLabel: "download",
          onStart: () => {
            activeDownloadsCount++;
            updateSummaryFooter();
          },
          onBytesTransferred: (bytes) => {
            totalBytesTransferred += bytes;
            updateSummaryFooter();
          },
          onFinish: () => {
            activeDownloadsCount = Math.max(0, activeDownloadsCount - 1);
            if (dedupHash && resolveHashWait) {
              inFlightByHash.delete(dedupHash);
              resolveHashWait();
            }
            updateSummaryFooter();
          },
          onSuccess: async () => {
            addChecksumToHashIndex(hashIndex, cacheKey, checksums[cacheKey]);
            await maybeFlushChecksums();
          },
        });
      } else {
        if (!options?.dryRun) {
          await applyPostDownloadSidecars(download, false, options, signal);
          if (options?.extract) {
            const extPromise = extractionQueue.add(async () => {
              if (signal?.aborted) return;
              await extractAndMaybeClean(
                download.filePath,
                false,
                progress,
                options,
                totals,
              );
            });
            activeExtractionPromises.add(extPromise);
            extPromise.finally(() =>
              activeExtractionPromises.delete(extPromise)
            );
          }
        }
        totals.doneDownloads++;
        downloadProgress.increment();
      }
    });
  }
}

/**
 * Performs a deep integrity check (`verify` / `repair` command) across all filtered items by
 * re-computing hashes directly from disk (bypassing cached hashes) and reporting
 * any missing, truncated, or mismatched files. When `repair` is true, automatically
 * queues missing or corrupted files for re-download.
 */
export function verifyItems(
  filteredBundles: DownloadInfo[],
  progress: MultiBarWrapper,
  checksums: Record<string, Checksums>,
  queues: Queues,
  totals: Totals,
  signal?: AbortSignal,
  options?: Options,
  repair = false,
): void {
  globalBandwidthLimiter.setRate(parseSize(options?.rateLimit) ?? 0);
  const verifyProgress = progress.create(filteredBundles.length, 0, {
    file: repair ? "Repair Queue" : "Verify Queue",
  });

  const maybeFlushChecksums = createChecksumFlusher(options, checksums);

  const enqueueRepairDownload = (download: DownloadInfo, reason: string) => {
    totals.downloads++;
    if (options?.dryRun) {
      progress.log(
        `[Dry Run] Would repair (${reason}): ${download.filePath}`,
      );
      totals.doneDownloads++;
      verifyProgress.increment();
      return;
    }
    progressDebug(
      progress,
      `Queueing repair download for ${download.fileName} (${reason})`,
    );
    Deno.remove(`${resolve(download.filePath)}.part`).catch(() => {});
    enqueueDownloadWithRetry({
      download,
      progress,
      checksums,
      queues,
      totals,
      progressBar: verifyProgress,
      signal,
      options,
      actionLabel: "repair",
      onSuccess: maybeFlushChecksums,
    });
  };

  for (const download of filteredBundles) {
    queues.fileCheck.add(async () => {
      if (signal?.aborted) return;

      const failOrRepair = (
        repairReason: string,
        failedError: string,
        category: "missing" | "checksum" | "corrupt",
      ) => {
        totals.verifyBreakdown ??= { missing: 0, checksum: 0, corrupt: 0 };
        totals.verifyBreakdown[category]++;
        if (repair) {
          enqueueRepairDownload(download, repairReason);
        } else {
          recordFailedDownload(totals, download, failedError);
          verifyProgress.increment();
        }
      };

      let stat: Deno.FileInfo;
      try {
        stat = await Deno.stat(download.filePath);
        if (!stat.isFile) {
          throw new Error("Not a regular file");
        }
      } catch {
        const cacheKey = getChecksumCacheKey(
          download.filePath,
          download.fileName,
          options?.downloadFolder,
        );
        if (
          await isExtractedArchiveVerifiedOnDisk(
            download,
            checksums,
            cacheKey,
            options,
          )
        ) {
          totals.doneDownloads++;
          verifyProgress.increment();
          return;
        }
        progressDebug(progress, `Missing file on disk: ${download.filePath}`);
        failOrRepair("missing on disk", "Missing on disk", "missing");
        return;
      }

      const hasExpectedHash = Boolean(download.sha1 || download.md5);
      const diskHash = await checksum(
        download.filePath,
        progress,
        stat.size,
        getRequiredHashOptions(download),
      );
      totals.checksums++;

      const cacheKey = getChecksumCacheKey(
        download.filePath,
        download.fileName,
        options?.downloadFolder,
      );
      const existing = getChecksumEntry(checksums, cacheKey, download.fileName);
      const nextMtime = stat.mtime?.getTime();
      const unchanged = existing &&
        existing.sha1 === (diskHash.sha1 ?? existing.sha1) &&
        existing.md5 === (diskHash.md5 ?? existing.md5) &&
        existing.verifiedSize === stat.size &&
        (nextMtime === undefined || existing.verifiedMtime === nextMtime);

      const hashMismatch = hasExpectedHash &&
        !isHashVerified(download, diskHash);
      if (hashMismatch) {
        if (!repair) {
          totals.hashErrors = (totals.hashErrors ?? 0) + 1;
          checksums[cacheKey] = {
            ...(checksums[cacheKey] ?? existing),
            ...diskHash,
            verifiedSize: stat.size,
            ...(nextMtime !== undefined ? { verifiedMtime: nextMtime } : {}),
            hashErrors: (existing?.hashErrors ?? 0) + 1,
            failedApiHash: `${download.sha1?.trim().toLowerCase() ?? ""}|${
              download.md5?.trim().toLowerCase() ?? ""
            }`,
          };
          await maybeFlushChecksums();
        }
        progressDebug(
          progress,
          `Hash mismatch for ${download.fileName}: disk sha1=${
            diskHash.sha1 ?? "none"
          } md5=${diskHash.md5 ?? "none"}`,
        );
        failOrRepair(
          "checksum mismatch",
          "Checksum mismatch against Humble Bundle API",
          "checksum",
        );
        return;
      }

      if (!unchanged) {
        checksums[cacheKey] = {
          ...existing,
          ...diskHash,
          verifiedSize: stat.size,
          ...(nextMtime !== undefined ? { verifiedMtime: nextMtime } : {}),
        };
        await maybeFlushChecksums();
      }

      if (options?.deep || !hasExpectedHash) {
        const structure = await validateFileStructure(
          download.filePath,
          Boolean(options?.deep),
        );
        if (!structure.valid) {
          const reason = structure.reason ?? "Corrupt file structure";
          progressDebug(
            progress,
            `Structural validation failed for ${download.fileName}: ${reason}`,
          );
          failOrRepair(reason, reason, "corrupt");
          return;
        }
      }

      totals.doneDownloads++;
      verifyProgress.increment();
    });
  }
}
