import { newQueue } from "@henrygd/queue";
import { retry, RetryError } from "@std/async";
import { crypto } from "@std/crypto";
import { encodeHex } from "@std/encoding/hex";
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
  getExpectedApiHashFingerprint,
  getRequiredHashOptions,
  hasExpectedHash,
  HashOptions,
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
  getAvailableDiskSpaceBytes,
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
import {
  globalBandwidthLimiter,
  globalRateLimitCoordinator,
  StreamProgress,
} from "./streamProgress.ts";

import { DownloadInfo, Options, Queues, Totals } from "../types/general.ts";
import { Checksums } from "../types/bundle.ts";
import { getTroveURL, parseRetryAfterMs, refreshDownloadUrl } from "./web.ts";

// Track in-flight temporary .part files so clean() protects them and shutdown cleans non-resumable temps
const activePartFiles = new Set<string>();
const ephemeralTempPartFiles = new Set<string>();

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
    gameKey: download.gameKey,
    machineName: download.machineName,
    filePath: download.filePath,
    lastFailedAt: new Date().toISOString(),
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
  const safeVal = val.replace(/[\r\n]+/g, " ");
  if (Deno.build.os === "windows") {
    // Escape `%` (env expansion), `\"`, and trailing backslashes for `cmd /s /c`
    const escaped = safeVal
      .replaceAll("%", "%%")
      .replace(/(\\*)"/g, '$1$1\\"')
      .replace(/(\\+)$/, "$1$1");
    return `"${escaped}"`;
  }
  return `'${safeVal.replaceAll("'", "'\\''")}'`;
}

/**
 * Executes a user-configured shell hook (`--on-download` or `--post-sync`),
 * substituting template tokens with safely quoted values and exposing `HB_*` env vars.
 */
export async function runShellHook(
  template: string,
  vars: Record<string, string>,
  progress?: MultiBarWrapper,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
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
    const { success, code, stderr } = await new Deno.Command(
      isWin ? "cmd" : "sh",
      {
        args: isWin ? ["/s", "/c", rendered] : ["-c", rendered],
        env,
        stdout: "null",
        stderr: "piped",
        signal,
      },
    ).output();
    if (!success) {
      const errText = new TextDecoder().decode(stderr).trim().slice(0, 300);
      progressDebug(
        progress,
        `Hook exited with code ${code}: ${rendered}${
          errText ? ` (${errText})` : ""
        }`,
      );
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
 * Removes any currently active non-resumable `.part` temp files synchronously on shutdown,
 * preserving resumable `<filePath>.part` files so subsequent runs can resume via HTTP Range.
 */
export function cleanupActivePartFilesSync(): void {
  for (const partPath of ephemeralTempPartFiles) {
    try {
      Deno.removeSync(partPath);
    } catch {
      // Ignore if already removed or renamed
    }
  }
  ephemeralTempPartFiles.clear();
  activePartFiles.clear();
}

function isVaultDownload(download: DownloadInfo): boolean {
  return Boolean(download.subProductId);
}

async function writeAllToFsFile(
  file: Deno.FsFile,
  chunk: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    offset += await file.write(chunk.subarray(offset));
  }
}

/**
 * Single-pass streaming writer + hasher: reads chunks from `downloadStream`,
 * writes directly to `saveFile`, and feeds requested SHA-1 / MD5 digest streams
 * concurrently without `ReadableStream.tee()` buffering or locked-branch leaks.
 */
async function writeAndHashSinglePass(
  downloadStream: ReadableStream<Uint8Array>,
  saveFile: Deno.FsFile,
  hashOptions: HashOptions,
  onAbort?: () => void,
): Promise<Checksums> {
  const needSha1 = hashOptions.sha1 ?? true;
  const needMd5 = hashOptions.md5 ?? true;

  let sha1Ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
  let md5Ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;

  const sha1Promise = needSha1
    ? crypto.subtle.digest(
      "SHA-1",
      new ReadableStream<Uint8Array>({
        start(c) {
          sha1Ctrl = c;
        },
      }) as unknown as AsyncIterable<BufferSource>,
    )
    : undefined;

  const md5Promise = needMd5
    ? crypto.subtle.digest(
      "MD5",
      new ReadableStream<Uint8Array>({
        start(c) {
          md5Ctrl = c;
        },
      }) as unknown as AsyncIterable<BufferSource>,
    )
    : undefined;

  const reader = downloadStream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        await writeAllToFsFile(saveFile, value);
        sha1Ctrl?.enqueue(value);
        md5Ctrl?.enqueue(value);
      }
    }
    sha1Ctrl?.close();
    md5Ctrl?.close();

    const [shaBuf, md5Buf] = await Promise.all([
      sha1Promise ?? Promise.resolve(undefined),
      md5Promise ?? Promise.resolve(undefined),
    ]);
    const result: Checksums = {};
    if (shaBuf) result.sha1 = encodeHex(shaBuf);
    if (md5Buf) result.md5 = encodeHex(md5Buf);
    return result;
  } catch (err) {
    onAbort?.();
    try {
      sha1Ctrl?.error(err);
    } catch {
      // ignore
    }
    try {
      md5Ctrl?.error(err);
    } catch {
      // ignore
    }
    await reader.cancel(err).catch(() => {});
    await Promise.allSettled([
      sha1Promise ?? Promise.resolve(),
      md5Promise ?? Promise.resolve(),
    ]);
    throw err;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Downloads a single file from Humble Bundle to a temporary `.part` file,
 * tracks stream progress, calculates and verifies checksums on the fly,
 * and atomically renames the file to its final path on completion.
 * If authentication on the URL has expired (401/403), attempts to refresh the URL.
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
  // Sign Vault or migrated Bundle URLs lazily right before downloading.
  // Legacy unmigrated bundles already hold a full https:// URL and have neither
  // `subProductId` nor `entitlementId`, so they must NOT be routed to `getTroveURL`.
  if (options) {
    if (isVaultDownload(download) && download.webFilename) {
      download.url = await getTroveURL(
        download.machineName,
        download.webFilename,
        options,
        download.subProductId,
        false,
        signal,
      );
    } else if (
      download.entitlementId ||
      (download.webFilename && !/^https?:\/\//i.test(download.webFilename))
    ) {
      download.url = await refreshDownloadUrl(download, options, false, signal);
    }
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
  if (!canResumePart) {
    ephemeralTempPartFiles.add(partPath);
  }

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

    const fetchWithRange = async (
      url: URL,
      offset: number,
    ): Promise<Response> => {
      await globalRateLimitCoordinator.waitIfPaused(effectiveSignal);
      const headers = new Headers();
      if (offset > 0) {
        headers.set("Range", `bytes=${offset}-`);
        headers.set("Accept-Encoding", "identity");
      }
      let headerTimer: ReturnType<typeof setTimeout> | undefined;
      const headerController = stallTimeoutMs > 0
        ? new AbortController()
        : undefined;
      if (headerController) {
        headerTimer = setTimeout(() => {
          headerController.abort(
            new Error(
              `Timed out waiting for response headers (${
                options?.stallTimeout ?? 60
              }s): ${download.fileName}`,
            ),
          );
        }, stallTimeoutMs);
        try {
          Deno.unrefTimer(headerTimer as unknown as number);
        } catch {
          // Ignore if unrefTimer unavailable
        }
      }
      const reqSignal = headerController
        ? AbortSignal.any([effectiveSignal, headerController.signal])
        : effectiveSignal;
      try {
        return await fetch(url, { signal: reqSignal, headers });
      } finally {
        // Clear header timeout immediately once response headers arrive so active
        // downloads taking longer than `stallTimeout` are NEVER aborted; mid-stream
        // stalls are guarded per-chunk by `StreamProgress`.
        if (headerTimer !== undefined) {
          clearTimeout(headerTimer);
        }
      }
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
        return await fetchWithRange(url, 0);
      }
      return resp;
    };

    const handleRateLimitOrRefresh = async (
      resp: Response,
      offset: number,
      allowRefresh = true,
    ): Promise<Response> => {
      if (resp.status === 429 || resp.status === 503) {
        const waitMs = parseRetryAfterMs(resp.headers.get("retry-after")) ??
          2000;
        await resp.body?.cancel().catch(() => {});
        globalRateLimitCoordinator.notifyRateLimited(waitMs);
        await globalRateLimitCoordinator.waitIfPaused(signal);
        throw new Error(`HTTP ${resp.status}: ${resp.statusText}`);
      }
      if (!resp.ok) {
        if (
          allowRefresh &&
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
          download.url = isVaultDownload(download) && download.webFilename
            ? await getTroveURL(
              download.machineName,
              download.webFilename,
              options,
              download.subProductId,
              true,
              signal,
            )
            : await refreshDownloadUrl(download, options, true, signal);
          const refreshed = await handle416(
            await fetchWithRange(download.url, offset),
            download.url,
          );
          if (alreadyCompletePart) {
            return refreshed;
          }
          return await handleRateLimitOrRefresh(refreshed, offset, false);
        }
        await resp.body?.cancel().catch(() => {});
        throw new Error(
          allowRefresh
            ? `HTTP ${resp.status}: ${resp.statusText}`
            : `Failed to download after refresh: HTTP ${resp.status} ${resp.statusText}`,
        );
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

    const contentEncodingRaw = !alreadyCompletePart
      ? req.headers.get("content-encoding")?.trim().toLowerCase()
      : undefined;
    const hasNonIdentityEncoding = Boolean(
      contentEncodingRaw && contentEncodingRaw !== "identity",
    );

    let isPartial = !alreadyCompletePart && req.status === 206 &&
      existingPartSize > 0;
    if (isPartial) {
      const cr = req.headers.get("content-range");
      const rangeMatch = cr?.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
      const startMismatch = Boolean(
        rangeMatch && Number(rangeMatch[1]) !== existingPartSize,
      );
      const endMismatch = Boolean(
        rangeMatch &&
          rangeMatch[3] !== "*" &&
          Number(rangeMatch[2]) !== Number(rangeMatch[3]) - 1,
      );
      const invalidTotal = Boolean(
        rangeMatch &&
          rangeMatch[3] !== "*" &&
          existingPartSize >= Number(rangeMatch[3]),
      );
      if (
        !cr ||
        !rangeMatch ||
        startMismatch ||
        endMismatch ||
        invalidTotal ||
        hasNonIdentityEncoding
      ) {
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
          ? { write: true, create: true, append: true }
          : { write: true, create: true, truncate: true },
      );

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
        const reader = downloadStream.getReader();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              await writeAllToFsFile(saveFile, value);
            }
          }
        } catch (err) {
          stallController.abort(err);
          await reader.cancel(err).catch(() => {});
          throw err;
        } finally {
          reader.releaseLock();
          try {
            saveFile.close();
          } catch {
            // ignore
          }
          saveFile = undefined;
        }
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
        try {
          hash = await writeAndHashSinglePass(
            downloadStream,
            saveFile,
            hashOptions,
            () => stallController.abort(),
          );
        } finally {
          try {
            saveFile.close();
          } catch {
            // ignore
          }
          saveFile = undefined;
        }
      }
    }

    const stat = await Deno.stat(partPath);
    const finalContentEncoding = !alreadyCompletePart
      ? req.headers.get("content-encoding")?.trim().toLowerCase()
      : undefined;
    const isCompressedResponse = Boolean(
      finalContentEncoding && finalContentEncoding !== "identity",
    );
    if (
      expectedTotalSize > 0 &&
      !isCompressedResponse &&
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
    if (hasExpectedHash(download) && !isHashVerified(download, hash)) {
      const errorCount = previousErrors + 1;
      hash.hashErrors = errorCount;
      hash.failedApiHash = getExpectedApiHashFingerprint(download);
      // Fresh complete CDN transfer — mark as accepted API mismatch so subsequent
      // runs skip re-downloading unless Humble updates the API hash/size.
      hash.acceptedApiMismatch = true;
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
      const matchedPreviousLocal = Boolean(
        existingEntry &&
          ((existingEntry.sha1 && existingEntry.sha1 === hash.sha1) ||
            (existingEntry.md5 && existingEntry.md5 === hash.md5)),
      );
      progressDebug(
        progress,
        matchedPreviousLocal
          ? `Warning: API checksum mismatch #${errorCount} for ${download.fileName} matches previous local hash — Humble Bundle API checksum appears stale/incorrect. Keeping file and skipping future re-downloads.`
          : `Warning: API checksum mismatch #${errorCount} for ${download.fileName} (calculated sha1=${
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
        signal,
      );
    }
    const shouldExtract = download.ruleOverrides?.extract ?? options?.extract;
    if (shouldExtract) {
      const extPromise = Promise.resolve(
        extractionQueue.add(() =>
          extractAndMaybeClean(filePath, true, progress, options, totals)
        ),
      ).catch(() => {});
      activeExtractionPromises.add(extPromise);
      extPromise.finally(() => activeExtractionPromises.delete(extPromise));
    }
  } catch (err) {
    if (saveFile) {
      try {
        saveFile.close();
      } catch {
        // Already closed
      }
    }
    // Remove non-resumable unique temp files; keep resumePartPath if partial bytes were written so retry can resume
    if (partPath !== resumePartPath) {
      await Deno.remove(partPath).catch(() => {});
    }
    throw err;
  } finally {
    activePartFiles.delete(partPath);
    ephemeralTempPartFiles.delete(partPath);
  }
}

async function applyPostDownloadSidecars(
  download: DownloadInfo,
  overwrite: boolean,
  options?: Options,
  signal?: AbortSignal,
): Promise<void> {
  const wantCovers = download.ruleOverrides?.covers ?? options?.covers;
  const wantOpf = download.ruleOverrides?.opf ?? options?.opf;
  const wantNfo = download.ruleOverrides?.nfo ?? options?.nfo;
  const wantComicInfo = download.ruleOverrides?.comicInfo ?? options?.comicInfo;

  // Run cover art first so `.opf` / `.nfo` can discover embedded/extracted covers on first run
  if (wantCovers) {
    await downloadCoverArt(download, overwrite, signal).catch(() => {});
  }
  const metadataTasks: Promise<unknown>[] = [];
  if (wantOpf) {
    metadataTasks.push(writeOpfSidecar(download, overwrite).catch(() => {}));
  }
  if (wantNfo) {
    metadataTasks.push(writeNfoSidecar(download, overwrite).catch(() => {}));
  }
  if (wantComicInfo) {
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

    let abortedDuringRetry = false;
    try {
      await retry(
        async () => {
          if (signal?.aborted) {
            abortedDuringRetry = true;
            return;
          }
          try {
            await doDownload(
              download,
              progress,
              checksums,
              signal,
              options,
              totals,
              onBytesTransferred,
            );
          } catch (err) {
            if (signal?.aborted) {
              // Return cleanly instead of throwing into `retry()`'s backoff sleep loop
              abortedDuringRetry = true;
              return;
            }
            progressDebug(
              progress,
              `Error ${actionLabel}ing `,
              download.fileName,
            );
            progressDebug(
              progress,
              err instanceof Error ? err.message : String(err),
            );
            if (err instanceof RetryError) {
              progressDebug(progress, "Retry error :", err.message);
              progressDebug(progress, "Error cause :", err.cause);
            }
            throw err;
          }
        },
        effectiveRetry,
      );
      if (abortedDuringRetry || signal?.aborted) return;
      totals.doneDownloads++;
      if (onSuccess) await onSuccess();
    } catch (err) {
      if (abortedDuringRetry || signal?.aborted) return;
      const rootErr = err instanceof RetryError && err.cause ? err.cause : err;
      const errorMsg = rootErr instanceof Error
        ? rootErr.message
        : String(rootErr);
      progress.log(
        `Failed to ${actionLabel} ${download.fileName} after ${effectiveRetry.maxAttempts} attempts: ${errorMsg}`,
      );
      recordFailedDownload(totals, download, errorMsg);
    } finally {
      onFinish?.();
      if (!abortedDuringRetry && !signal?.aborted) {
        progressBar.increment();
      }
    }
  })?.catch(() => {});
}

async function isExtractedArchiveVerifiedOnDisk(
  download: DownloadInfo,
  checksums: Record<string, Checksums>,
  cacheKey: string,
  options?: Options,
): Promise<boolean> {
  const shouldExtract = download.ruleOverrides?.extract ?? options?.extract;
  if (
    !shouldExtract || !options?.extractClean ||
    !isExtractableArchive(download.filePath)
  ) {
    return false;
  }
  const cached = getChecksumEntry(checksums, cacheKey, download.fileName);
  if (
    !cached ||
    !(hasExpectedHash(download)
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

function getDownloadDedupHashKeys(download: DownloadInfo): string[] {
  const keys: string[] = [];
  const s1 = download.sha1?.trim().toLowerCase();
  const m5 = download.md5?.trim().toLowerCase();
  if (s1) keys.push(`sha1:${s1}`);
  if (m5) keys.push(`md5:${m5}`);
  return keys;
}

/**
 * Enqueues a list of filtered downloads into parallel processing queues.
 * Verifies local checksums before queuing actual network downloads, and applies retry logic.
 */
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
  const dryRunRelocated = new Set<string>();
  const maybeFlushChecksums = createChecksumFlusher(options, checksums);
  const maxDownloads = options?.limit;
  const maxTotalBytes = parseSize(options?.maxBytes);
  const minFreeSpaceBytes = parseSize(options?.minFreeSpace);
  let queuedDownloadsCount = 0;
  let queuedDownloadBytes = 0;
  let activeDownloadsCount = 0;
  let totalBytesTransferred = 0;
  let diskSpaceExhausted = false;
  let initialFreeSpacePromise: Promise<number | undefined> | undefined;
  const startTimeMs = Date.now();
  const inFlightByHash = new Map<string, Promise<void>>();

  if (!options?.dryRun && typeof progress.setSummaryProvider === "function") {
    progress.setSummaryProvider(() => {
      if (totals.downloads === 0 && activeDownloadsCount === 0) {
        return undefined;
      }
      const elapsedSec = Math.max((Date.now() - startTimeMs) / 1000, 0.1);
      const avgSpeed = formatBytes(totalBytesTransferred / elapsedSec);
      const failedCount = totals.failedDownloads?.length ?? 0;
      const queuedStr = queuedDownloadBytes > 0
        ? `/${formatBytes(queuedDownloadBytes)}`
        : "";
      return `${activeDownloadsCount} active | ${avgSpeed}/s | ${
        formatBytes(totalBytesTransferred)
      }${queuedStr} | ${failedCount} failed`;
    });
  }

  for (const download of filteredBundles) {
    queues.fileCheck.add(async () => {
      if (signal?.aborted) return;

      let reservedKeys: string[] = [];
      let releaseReservation: (() => void) | undefined;
      const releaseHashReservation = () => {
        if (releaseReservation) {
          for (const rk of reservedKeys) {
            inFlightByHash.delete(rk);
          }
          const fn = releaseReservation;
          releaseReservation = undefined;
          reservedKeys = [];
          fn();
        }
      };

      try {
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

        // Skip relocation during --retry-failed since activeTargetPaths only covers the retry subset
        if (!match && !options?.retryFailed) {
          match = await tryRelocateExistingFile(
            download,
            checksums,
            progress,
            totals,
            options?.downloadFolder,
            options?.dryRun,
            hashIndex,
            activeTargetPaths,
            dryRunRelocated,
          );
        }

        if (!match && options?.linkDuplicates) {
          const dedupKeys = getDownloadDedupHashKeys(download);
          while (dedupKeys.length > 0) {
            const existingWait = dedupKeys
              .map((k) => inFlightByHash.get(k))
              .find(Boolean);
            if (existingWait) {
              await existingWait;
              if (signal?.aborted) return;
              continue;
            }
            // Synchronously claim all hash keys for this item before yielding to tryHardlinkExistingFile
            if (!options?.dryRun) {
              let resolver!: () => void;
              const waitPromise = new Promise<void>((r) => {
                resolver = r;
              });
              for (const k of dedupKeys) {
                inFlightByHash.set(k, waitPromise);
              }
              reservedKeys = dedupKeys;
              releaseReservation = resolver;
            }
            break;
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
          if (match) {
            releaseHashReservation();
          }
        }

        if (!match) {
          const itemSize = download.file_size ?? 0;
          const overLimit = maxDownloads !== undefined &&
            queuedDownloadsCount >= maxDownloads;
          const overBytes = maxTotalBytes !== undefined &&
            (queuedDownloadBytes >= maxTotalBytes ||
              (itemSize > 0 && queuedDownloadBytes + itemSize > maxTotalBytes));

          let overFreeSpace = diskSpaceExhausted;
          if (
            !overFreeSpace &&
            !options?.dryRun &&
            minFreeSpaceBytes !== undefined &&
            options?.downloadFolder
          ) {
            if (!initialFreeSpacePromise) {
              initialFreeSpacePromise = getAvailableDiskSpaceBytes(
                options.downloadFolder,
              );
            }
            const freeBytes = await initialFreeSpacePromise;
            if (
              freeBytes !== undefined &&
              freeBytes - (queuedDownloadBytes + itemSize) < minFreeSpaceBytes
            ) {
              diskSpaceExhausted = true;
              overFreeSpace = true;
              progress.log(
                `Warning: Stopping download queue because free space (${
                  formatBytes(freeBytes)
                }) would drop below --min-free-space (${
                  formatBytes(minFreeSpaceBytes)
                })`,
              );
            }
          }

          if (overLimit || overBytes || overFreeSpace) {
            releaseHashReservation();
            totals.skippedDownloads = (totals.skippedDownloads ?? 0) + 1;
            progressDebug(
              progress,
              `Skipping ${download.fileName}: download budget or free-space threshold reached`,
            );
            downloadProgress.increment();
            return;
          }
          queuedDownloadsCount++;
          queuedDownloadBytes += itemSize;
          totals.queuedBytes = queuedDownloadBytes;
          totals.downloads++;
          if (options?.dryRun) {
            releaseHashReservation();
            progress.log(`[Dry Run] Would download: ${download.filePath}`);
            totals.doneDownloads++;
            downloadProgress.increment();
            return;
          }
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
            },
            onBytesTransferred: (bytes) => {
              totalBytesTransferred += bytes;
            },
            onFinish: () => {
              activeDownloadsCount = Math.max(0, activeDownloadsCount - 1);
              releaseHashReservation();
            },
            onSuccess: async () => {
              addChecksumToHashIndex(hashIndex, cacheKey, checksums[cacheKey]);
              await maybeFlushChecksums();
            },
          });
        } else {
          releaseHashReservation();
          if (!options?.dryRun) {
            await applyPostDownloadSidecars(download, false, options, signal);
            const shouldExtract = download.ruleOverrides?.extract ??
              options?.extract;
            if (shouldExtract) {
              const extPromise = Promise.resolve(
                extractionQueue.add(async () => {
                  if (signal?.aborted) return;
                  await extractAndMaybeClean(
                    download.filePath,
                    false,
                    progress,
                    options,
                    totals,
                  );
                }),
              ).catch(() => {});
              activeExtractionPromises.add(extPromise);
              extPromise.finally(() =>
                activeExtractionPromises.delete(extPromise)
              );
            }
          }
          totals.doneDownloads++;
          downloadProgress.increment();
        }
      } catch (err) {
        releaseHashReservation();
        if (signal?.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        progress.log(`Failed to check ${download.fileName}: ${msg}`);
        recordFailedDownload(totals, download, msg);
        downloadProgress.increment();
      }
    })?.catch(() => {});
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
  const maxDownloads = options?.limit;
  const maxTotalBytes = parseSize(options?.maxBytes);
  let queuedRepairCount = 0;
  let queuedRepairBytes = 0;

  const enqueueRepairDownload = async (
    download: DownloadInfo,
    reason: string,
  ) => {
    const itemSize = download.file_size ?? 0;
    const overLimit = maxDownloads !== undefined &&
      queuedRepairCount >= maxDownloads;
    const overBytes = maxTotalBytes !== undefined &&
      (queuedRepairBytes >= maxTotalBytes ||
        (itemSize > 0 && queuedRepairBytes + itemSize > maxTotalBytes));
    if (overLimit || overBytes) {
      totals.skippedDownloads = (totals.skippedDownloads ?? 0) + 1;
      verifyProgress.increment();
      return;
    }
    queuedRepairCount++;
    queuedRepairBytes += itemSize;
    totals.queuedBytes = queuedRepairBytes;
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
    // Await stale .part removal before launching doDownload so it cannot race
    await Deno.remove(`${resolve(download.filePath)}.part`).catch(() => {});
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

      const failOrRepair = async (
        repairReason: string,
        failedError: string,
        category: "missing" | "checksum" | "corrupt",
      ) => {
        totals.verifyBreakdown ??= { missing: 0, checksum: 0, corrupt: 0 };
        totals.verifyBreakdown[category]++;
        if (repair) {
          await enqueueRepairDownload(download, repairReason);
        } else {
          recordFailedDownload(totals, download, failedError);
          verifyProgress.increment();
        }
      };

      try {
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
          await failOrRepair("missing on disk", "Missing on disk", "missing");
          return;
        }

        const expectedHashPresent = hasExpectedHash(download);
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
        const existing = getChecksumEntry(
          checksums,
          cacheKey,
          download.fileName,
        );
        const nextMtime = stat.mtime?.getTime();

        const expectedFp = getExpectedApiHashFingerprint(download);
        const hashMismatch = expectedHashPresent &&
          !isHashVerified(download, diskHash);
        const isKnownStaleApiHash = hashMismatch &&
          !options?.strictChecksums &&
          existing?.acceptedApiMismatch === true &&
          (!existing.failedApiHash || existing.failedApiHash === expectedFp) &&
          (existing.verifiedSize === undefined ||
            existing.verifiedSize === stat.size) &&
          ((existing.sha1 && existing.sha1 === diskHash.sha1) ||
            (existing.md5 && existing.md5 === diskHash.md5));

        if (isKnownStaleApiHash) {
          progressDebug(
            progress,
            `Accepted known stale Humble API checksum for ${download.fileName} (disk file still matches previously verified download)`,
          );
          if (
            existing.verifiedSize !== stat.size ||
            (nextMtime !== undefined && existing.verifiedMtime !== nextMtime)
          ) {
            checksums[cacheKey] = {
              ...existing,
              ...diskHash,
              verifiedSize: stat.size,
              ...(nextMtime !== undefined ? { verifiedMtime: nextMtime } : {}),
            };
            await maybeFlushChecksums();
          }
        } else if (hashMismatch) {
          if (!repair) {
            totals.hashErrors = (totals.hashErrors ?? 0) + 1;
            checksums[cacheKey] = {
              ...(checksums[cacheKey] ?? existing),
              ...diskHash,
              verifiedSize: stat.size,
              ...(nextMtime !== undefined ? { verifiedMtime: nextMtime } : {}),
              hashErrors: (existing?.hashErrors ?? 0) + 1,
              failedApiHash: expectedFp,
              // Never mark a locally corrupted file as an accepted API mismatch
              acceptedApiMismatch: false,
            };
            await maybeFlushChecksums();
          }
          progressDebug(
            progress,
            `Hash mismatch for ${download.fileName}: disk sha1=${
              diskHash.sha1 ?? "none"
            } md5=${diskHash.md5 ?? "none"}`,
          );
          await failOrRepair(
            "checksum mismatch",
            "Checksum mismatch against Humble Bundle API",
            "checksum",
          );
          return;
        } else {
          const hadStaleErrors = Boolean(
            existing?.hashErrors ||
              existing?.failedApiHash ||
              existing?.acceptedApiMismatch !== undefined,
          );
          const unchanged = existing &&
            !hadStaleErrors &&
            existing.sha1 === (diskHash.sha1 ?? existing.sha1) &&
            existing.md5 === (diskHash.md5 ?? existing.md5) &&
            existing.verifiedSize === stat.size &&
            (nextMtime === undefined || existing.verifiedMtime === nextMtime);

          if (!unchanged) {
            const cleanEntry: Checksums = {
              sha1: diskHash.sha1 ?? existing?.sha1,
              md5: diskHash.md5 ?? existing?.md5,
              verifiedSize: stat.size,
              ...(nextMtime !== undefined ? { verifiedMtime: nextMtime } : {}),
            };
            checksums[cacheKey] = cleanEntry;
            await maybeFlushChecksums();
          }
        }

        if (options?.deep || !expectedHashPresent || isKnownStaleApiHash) {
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
            await failOrRepair(reason, reason, "corrupt");
            return;
          }
        }

        totals.doneDownloads++;
        verifyProgress.increment();
      } catch (err) {
        if (signal?.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        progress.log(`Failed to verify ${download.fileName}: ${msg}`);
        recordFailedDownload(totals, download, msg);
        verifyProgress.increment();
      }
    })?.catch(() => {});
  }
}
