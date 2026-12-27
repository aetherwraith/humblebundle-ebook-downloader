import { newQueue } from "@henrygd/queue";
import { delay } from "@std/async/delay";
import { parseArgs } from "@std/cli/parse-args";
import { WalkEntry } from "@std/fs/walk";
import { resolve } from "@std/path";

import { MultiBarWrapper, writeRawStdout } from "./utils/progressWrapper.ts";
import { readCookiesFromBrowser } from "./utils/browserCookies.ts";
import {
  checksum,
  getChecksumCacheKey,
  pruneMissingChecksums,
} from "./utils/checksums.ts";
import { CryptoWorkerPool } from "./utils/workerPool.ts";
import {
  AuthError,
  cacheFileName,
  COMMAND_SCHEMA,
  COMMANDS,
  CommandSchemaEntry,
  EXIT_CODES,
  logFileName,
  optionsFileName,
  parseOptions,
} from "./utils/constants.ts";
import {
  cleanupActivePartFilesSync,
  clearExtractionQueue,
  createChecksumFlusher,
  downloadItems,
  getActivePartFiles,
  recordEmbeddedCbzChecksum,
  runShellHook,
  verifyItems,
  waitForChecksumFlushes,
  waitForExtractions,
} from "./utils/download.ts";
import { CallbackEventSink } from "./utils/events.ts";
import {
  clean,
  computeAndPrintDiff,
  deleteEmptyFolders,
  exportCatalog,
  exportChecksumManifests,
  findAndDedupDuplicates,
  generateAudioPlaylists,
  MOUNT_SENTINEL_FILE,
  printBundleDetails,
  printBundlesList,
  printHumbleChoices,
  printLibraryStats,
  printRunSummary,
  printSearchResults,
  printUnclaimedReport,
  pruneTrash,
  restoreTrash,
  runDoctorDiagnostics,
  serveOpdsCatalog,
  statFilesBatched,
  walkExistingFiles,
  writeExternalLinkSidecars,
} from "./utils/fileUtils.ts";
import { applyPostDownloadSidecars } from "./utils/hooks.ts";
import {
  searchSqliteCatalog,
  syncCatalogToSqlite,
} from "./utils/sqliteCatalog.ts";
import { formatWaitDuration } from "./utils/formatNumbers.ts";
import {
  acquireDownloadLock,
  DownloadLockHandle,
  ensureDirCached,
  isChecksumCacheDirty,
  loadChecksumCache,
  readJsonFile,
  writeJsonFile,
  writeJsonFileSync,
} from "./utils/fsStore.ts";
import {
  hasSubsetFilter,
  parseCookieExpiry,
  parseCookieInput,
  parseDurationMs,
  parseItemIndexRanges,
} from "./utils/generic.ts";
import {
  checkOptions,
  generateShellCompletion,
  getDetectedBrowserCookieError,
  getDetectedCookieExpiry,
  getDetectedCookieFilePath,
  handleUnknownCliArg,
  isOptionExplicitlySet,
} from "./utils/options.ts";
import {
  filterAudio,
  filterBundles,
  filterEbooks,
  filterVideos,
} from "./utils/orders.ts";

import {
  checkAuthStatus,
  fetchHumbleChoices,
  getAllBundles,
  getAllTroves,
  sendAlertWebhook,
  sendCompletionWebhook,
  setDefaultHttpRetries,
  setDefaultHttpTimeoutSeconds,
  triggerMediaServerScans,
} from "./utils/web.ts";
import {
  DownloadInfo,
  FailedDownload,
  Options,
  Queues,
  Totals,
} from "./types/general.ts";
import { Bundle, Checksums } from "./types/bundle.ts";
import { Trove } from "./types/trove.ts";
import { filterTroves } from "./utils/troves.ts";

let activeProgress: MultiBarWrapper | undefined;
let activeLock: DownloadLockHandle | undefined;

/**
 * Sleeps for `totalMs` in chunks of at most 24 hours so delays >= 24.85 days
 * never overflow V8/Deno's 32-bit `setTimeout` limit.
 */
async function sleepAbortable(
  totalMs: number,
  signal: AbortSignal,
): Promise<void> {
  const MAX_CHUNK_MS = 24 * 60 * 60 * 1000;
  let remaining = totalMs;
  while (remaining > 0 && !signal.aborted) {
    const step = Math.min(remaining, MAX_CHUNK_MS);
    await delay(step, { signal });
    remaining -= step;
  }
}

interface ActiveCycleState {
  queues?: Queues;
  checksums?: Record<string, Checksums>;
  canSaveChecksumCache?: boolean;
  totals?: Totals;
  workerPool?: CryptoWorkerPool;
}

function getFailedEntryMatchKey(
  item: Pick<FailedDownload, "bundle" | "fileName" | "gameKey" | "machineName">,
): string {
  if (item.gameKey && item.machineName) {
    return `${item.gameKey}::${item.machineName}::${item.fileName}`
      .toLowerCase();
  }
  return `${item.bundle}::${item.fileName}`.toLowerCase();
}

function getFailedLegacyMatchKey(
  item: Pick<FailedDownload, "bundle" | "fileName">,
): string {
  return `${item.bundle}::${item.fileName}`.toLowerCase();
}

/**
 * Verifies that `<downloadFolder>` contains an existing cache or mount sentinel
 * (`.humble-dl.mount-id`, `bundles.json`, `checksums.json`, or `options.json`)
 * when `--require-existing-cache` is enabled, preventing accidental syncs or
 * cleanup runs against an unmounted USB/NAS directory.
 */
async function checkMountGuard(downloadFolder: string): Promise<boolean> {
  const probes = [
    MOUNT_SENTINEL_FILE,
    "bundles.json",
    cacheFileName,
    optionsFileName,
  ];
  for (const name of probes) {
    try {
      const st = await Deno.stat(resolve(downloadFolder, name));
      if (st.isFile) return true;
    } catch {
      // keep checking
    }
  }
  return false;
}

async function ensureMountSentinel(downloadFolder: string): Promise<void> {
  const sentinelPath = resolve(downloadFolder, MOUNT_SENTINEL_FILE);
  try {
    await Deno.stat(sentinelPath);
  } catch {
    try {
      await ensureDirCached(downloadFolder);
      await Deno.writeTextFile(sentinelPath, `${crypto.randomUUID()}\n`);
    } catch {
      // Non-fatal if mount sentinel cannot be written
    }
  }
}

async function main(): Promise<void> {
  // Parse and check options
  const options: Options = parseArgs(Deno.args, {
    ...parseOptions,
    unknown: handleUnknownCliArg,
  });
  await checkOptions(options);

  const command = options.command ?? COMMANDS.ebooks;
  if (command === COMMANDS.completions) {
    let detectedShell = options._?.[1]?.toString();
    if (!detectedShell) {
      try {
        detectedShell = Deno.env
          .get("SHELL")
          ?.split(/[/\\]/)
          .pop()
          ?.replace(/\.exe$/i, "");
      } catch {
        // Ignore if --allow-env is not granted
      }
    }
    if (
      detectedShell &&
      !["bash", "zsh", "fish"].includes(detectedShell.toLowerCase())
    ) {
      console.error(
        `Unsupported shell "${detectedShell}". Supported shells: bash, zsh, fish`,
      );
      Deno.exit(EXIT_CODES.CLI_ERROR);
    }
    writeRawStdout(generateShellCompletion(detectedShell));
    Deno.exit(EXIT_CODES.OK);
  }

  const behavior = COMMAND_SCHEMA[command] ?? { description: "" };

  setDefaultHttpTimeoutSeconds(options.httpTimeout);
  setDefaultHttpRetries(options.retries);

  const cookieExpiry = getDetectedCookieExpiry();
  const authCookieAlreadyExpired = Boolean(
    cookieExpiry?.hasExpiredAuthCookie && !cookieExpiry.earliestAuthExpiresAt,
  );
  const authExpiresAt = authCookieAlreadyExpired
    ? undefined
    : (cookieExpiry?.earliestAuthExpiresAt ?? cookieExpiry?.earliestExpiresAt);
  const expiresSoon = Boolean(
    authExpiresAt && authExpiresAt.getTime() - Date.now() < 48 * 3600_000,
  );

  if (command === COMMANDS.doctor) {
    const report = await runDoctorDiagnostics(
      options,
      cookieExpiry,
      getDetectedBrowserCookieError(),
    );
    Deno.exit(report.healthy ? EXIT_CODES.OK : EXIT_CODES.PARTIAL_FAILURE);
  }

  if (command === COMMANDS.choices) {
    const period = options._?.[1]?.toString() || "home";
    const choice = await fetchHumbleChoices(options, period);
    printHumbleChoices(choice, Boolean(options.json));
    Deno.exit(EXIT_CODES.OK);
  }

  if (options.checkAuth) {
    const browserErr = getDetectedBrowserCookieError();
    const status = options.authToken ? await checkAuthStatus(options) : {
      authenticated: false,
      reason: browserErr?.message ?? "No authentication token found",
    };
    const enrichedStatus = {
      ...status,
      ...(authCookieAlreadyExpired ? { expired: true } : {}),
      ...(authExpiresAt ? { expiresAt: authExpiresAt.toISOString() } : {}),
      ...(expiresSoon ? { expiresSoon: true } : {}),
    };
    if (options.json) {
      writeRawStdout(`${JSON.stringify(enrichedStatus, null, 2)}\n`);
    } else {
      console.log(
        status.authenticated
          ? `Authenticated (${status.email ?? "session valid"})`
          : `Not authenticated: ${
            status.reason ?? "invalid or expired session"
          }`,
      );
      if (authCookieAlreadyExpired) {
        console.warn(
          "Warning: Auth cookie in cookie.txt has already expired — export fresh cookies.",
        );
      } else if (authExpiresAt) {
        const hrsLeft = Math.max(
          0,
          Math.round((authExpiresAt.getTime() - Date.now()) / 3600_000),
        );
        console.log(
          `Cookie expires: ${authExpiresAt.toISOString()} (~${hrsLeft}h remaining)`,
        );
      }
    }
    Deno.exit(status.authenticated ? EXIT_CODES.OK : EXIT_CODES.AUTH_ERROR);
  }

  let lastCookieAlertMs = 0;
  const maybeSendCookieAlert = async (
    expired: boolean,
    soon: boolean,
    expiresAt?: Date,
  ): Promise<void> => {
    if ((!expired && !soon) || !options.webhook || options.dryRun) return;
    const now = Date.now();
    if (now - lastCookieAlertMs < 24 * 3600_000) return;
    lastCookieAlertMs = now;
    const msg = expired
      ? "Humble Bundle session cookie has already expired — export fresh cookies."
      : `Humble Bundle session cookie expires in ~${
        Math.max(
          0,
          Math.round(((expiresAt?.getTime() ?? now) - now) / 3600_000),
        )
      }h (${expiresAt?.toISOString() ?? "soon"}).`;
    await sendAlertWebhook(
      options.webhook,
      expired
        ? "Humble Bundle Cookie Expired"
        : "Humble Bundle Cookie Expiring Soon",
      msg,
      undefined,
      options.webhookHeader,
      options.webhookFormat ?? "generic",
    ).catch(() => {});
  };

  if (authCookieAlreadyExpired && !options.json) {
    console.warn(
      "Warning: Humble Bundle auth cookie in cookie.txt has already expired. Export fresh cookies if API calls fail.",
    );
  } else if (expiresSoon && authExpiresAt && !options.json) {
    const hrsLeft = Math.max(
      0,
      Math.round((authExpiresAt.getTime() - Date.now()) / 3600_000),
    );
    console.warn(
      `Warning: Humble Bundle session cookie expires in ~${hrsLeft}h (${authExpiresAt.toISOString()}). Export fresh cookies soon.`,
    );
  }
  await maybeSendCookieAlert(
    authCookieAlreadyExpired,
    expiresSoon,
    authExpiresAt,
  );

  // Enforce USB/NAS mount guard before starting any sync/cleanup/repair command
  if (options.requireExistingCache && options.downloadFolder) {
    const mounted = await checkMountGuard(options.downloadFolder);
    if (!mounted) {
      const msg = `--require-existing-cache failed: "${
        resolve(options.downloadFolder)
      }" has no existing cache or mount sentinel (${MOUNT_SENTINEL_FILE}). Is the external drive mounted?`;
      if (options.json) {
        writeRawStdout(`${JSON.stringify({ error: msg }, null, 2)}\n`);
      } else {
        console.error(`Error: ${msg}`);
      }
      Deno.exit(EXIT_CODES.CLI_ERROR);
    }
  }

  const watchIntervalMs = options.watch
    ? parseDurationMs(options.watch)
    : undefined;
  const abortController = new AbortController();
  const activeState: ActiveCycleState = {};
  let shuttingDown = false;
  let pendingExitCode: number | undefined;

  const createShutdownHandler = (exitCode: number) => async () => {
    if (shuttingDown) {
      activeLock?.release();
      Deno.exit(exitCode);
    }
    shuttingDown = true;
    pendingExitCode = exitCode;
    abortController.abort();

    if (activeState.queues) {
      for (const queue of Object.values(activeState.queues)) {
        try {
          queue.clear();
        } catch (_err) {
          // Ignore errors when clearing queues during shutdown
        }
      }
    }
    clearExtractionQueue();
    activeState.workerPool?.close();
    activeState.workerPool = undefined;

    // Give aborted in-flight workers a brief window to close open file handles (important on Windows)
    if (activeState.queues) {
      await Promise.race([
        activeState.queues.downloads.done().catch(() => {}),
        new Promise<void>((r) => setTimeout(r, 250)),
      ]);
    }

    cleanupActivePartFilesSync();
    if (
      activeState.canSaveChecksumCache &&
      activeState.checksums &&
      isChecksumCacheDirty(activeState.checksums)
    ) {
      try {
        writeJsonFileSync(
          options.downloadFolder,
          cacheFileName,
          activeState.checksums,
        );
      } catch {
        // Ignore emergency shutdown write errors
      }
    }
    activeProgress?.stop();
    activeProgress = undefined;
    activeLock?.release();
    activeLock = undefined;
    if (activeState.totals) {
      printRunSummary(activeState.totals, Boolean(options.json));
    }
    Deno.exit(exitCode);
  };

  const onSigint = createShutdownHandler(EXIT_CODES.SIGINT);
  const onSigterm = createShutdownHandler(EXIT_CODES.SIGTERM);
  Deno.addSignalListener("SIGINT", onSigint);
  if (Deno.build.os !== "windows") {
    Deno.addSignalListener("SIGTERM", onSigterm);
  }

  try {
    if (!watchIntervalMs) {
      const code = await runCycle(
        options,
        command,
        behavior,
        abortController.signal,
        activeState,
      );
      if (pendingExitCode !== undefined) {
        Deno.exit(pendingExitCode);
      }
      if (code !== EXIT_CODES.OK) {
        Deno.exit(code);
      }
      return;
    }

    const explicitTokenCli = isOptionExplicitlySet("authToken", Deno.args);
    const cookieFilePath = getDetectedCookieFilePath();
    let latestAuthToken = options.authToken;

    for (let cycle = 1; !abortController.signal.aborted; cycle++) {
      // Refresh cookies on cycle 2+ from browser or cookie.txt (unless user passed an inline CLI -t token).
      // Keep `latestAuthToken` across cycles so a transient reload error doesn't revert to stale cycle-1 cookies.
      let cycleAuthToken = latestAuthToken;
      if (cycle > 1) {
        if (options.cookiesFromBrowser && !explicitTokenCli) {
          try {
            const refreshed = await readCookiesFromBrowser(
              options.cookiesFromBrowser,
            );
            if (refreshed.cookieHeader) {
              cycleAuthToken = refreshed.cookieHeader;
              latestAuthToken = refreshed.cookieHeader;
            }
          } catch (err) {
            if (!options.json) {
              console.warn(
                `[Watch] Warning: Could not refresh browser cookies: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }
          }
        } else if (cookieFilePath) {
          try {
            const rawCookieText = await Deno.readTextFile(cookieFilePath);
            const refreshedHeader = parseCookieInput(rawCookieText);
            if (refreshedHeader) {
              cycleAuthToken = refreshedHeader;
              latestAuthToken = refreshedHeader;
            }
            const refreshedExp = parseCookieExpiry(rawCookieText);
            const refreshedExpired = Boolean(
              refreshedExp?.hasExpiredAuthCookie &&
                !refreshedExp.earliestAuthExpiresAt,
            );
            const refreshedExpAt = refreshedExpired
              ? undefined
              : (refreshedExp?.earliestAuthExpiresAt ??
                refreshedExp?.earliestExpiresAt);
            const refreshedSoon = Boolean(
              refreshedExpAt &&
                refreshedExpAt.getTime() - Date.now() < 48 * 3600_000,
            );
            await maybeSendCookieAlert(
              refreshedExpired,
              refreshedSoon,
              refreshedExpAt,
            );
          } catch {
            // Keep `latestAuthToken` if cookie.txt is temporarily unreadable
          }
        }
      }

      // Never repeat --force-update on cycle 2+; only force incremental --update
      // for network-backed commands (never force full re-hashing on `checksums`).
      const shouldForceIncrementalUpdate = cycle > 1 &&
        command !== COMMANDS.checksums &&
        command !== COMMANDS.sidecars &&
        (Boolean(cycleAuthToken) || !behavior.offlineCacheable);
      const cycleOptions: Options = cycle === 1 ? options : {
        ...options,
        authToken: cycleAuthToken,
        update: shouldForceIncrementalUpdate ? true : options.update,
        forceUpdate: false,
      };

      // Re-verify USB mount sentinel on each watch cycle if requested
      if (cycle > 1 && options.requireExistingCache && options.downloadFolder) {
        const mounted = await checkMountGuard(options.downloadFolder);
        if (!mounted) {
          console.error(
            `[Watch] Cycle #${cycle} skipped: "${
              resolve(options.downloadFolder)
            }" is missing cache/mount sentinel (${MOUNT_SENTINEL_FILE}).`,
          );
          const sleepMs = Math.max(1_000, watchIntervalMs);
          try {
            await sleepAbortable(sleepMs, abortController.signal);
          } catch {
            break;
          }
          continue;
        }
      }

      if (!options.json) {
        console.log(
          `[Watch] Starting sync cycle #${cycle} at ${
            new Date().toISOString()
          }...`,
        );
      }

      try {
        await runCycle(
          cycleOptions,
          command,
          behavior,
          abortController.signal,
          activeState,
          cycle,
        );
      } catch (err) {
        if (abortController.signal.aborted) break;
        if (err instanceof AuthError) {
          // Notify webhook before exiting watch mode so operators know cookies expired
          if (options.webhook && !options.dryRun) {
            await sendCompletionWebhook(
              options.webhook,
              `${command} (auth-expired)`,
              {
                bundles: 0,
                checksums: 0,
                checksumsLoaded: 0,
                hashErrors: 0,
                preFilteredDownloads: 0,
                filteredDownloads: 0,
                removedFiles: 0,
                removedChecksums: 0,
                downloads: 0,
                doneDownloads: 0,
                failedDownloads: [
                  {
                    fileName: "authentication",
                    bundle: "Humble Bundle Session",
                    error: err.message,
                  },
                ],
              },
              undefined,
              options.webhookHeader,
              options.webhookFormat ?? "generic",
            ).catch(() => {});
          }
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[Watch] Cycle #${cycle} failed: ${msg}`);
      }

      if (abortController.signal.aborted) break;

      const jitter = Math.round((Math.random() * 0.1 - 0.05) * watchIntervalMs);
      const sleepMs = Math.max(1_000, watchIntervalMs + jitter);
      const nextRunAt = new Date(Date.now() + sleepMs);
      if (!options.json) {
        console.log(
          `[Watch] Cycle #${cycle} complete. Next sync at ${nextRunAt.toISOString()} (in ~${
            formatWaitDuration(sleepMs)
          })`,
        );
      }
      try {
        await sleepAbortable(sleepMs, abortController.signal);
      } catch {
        break;
      }
    }

    if (pendingExitCode !== undefined) {
      Deno.exit(pendingExitCode);
    }
  } finally {
    try {
      Deno.removeSignalListener("SIGINT", onSigint);
      if (Deno.build.os !== "windows") {
        Deno.removeSignalListener("SIGTERM", onSigterm);
      }
    } catch {
      // Ignore signal listener cleanup errors
    }
  }
}

async function runCycle(
  options: Options,
  command: string,
  behavior: CommandSchemaEntry,
  signal: AbortSignal,
  activeState: ActiveCycleState,
  watchCycle = 1,
): Promise<number> {
  // Initialize the queues (respect low --parallel values like --parallel 1)
  const queues: Queues = {
    fileCheck: newQueue(options.parallel),
    orderInfo: newQueue(Math.max(1, Math.min(options.parallel, 5))),
    downloads: newQueue(options.parallel),
  };

  // Acquire advisory lockfile for mutating runs to prevent overlapping cron jobs from corrupting state
  const needsLock = !options.dryRun &&
    (Boolean(behavior.requiresLock) ||
      !behavior.readOnly ||
      (command === COMMANDS.duplicates && Boolean(options.dedupDisk)));
  if (needsLock && options.downloadFolder) {
    activeLock = await acquireDownloadLock(options.downloadFolder, command);
  }

  const totals: Totals = {
    bundles: 0,
    checksums: 0,
    checksumsLoaded: 0,
    hashErrors: 0,
    movedFiles: 0,
    linkedFiles: 0,
    preFilteredDownloads: 0,
    filteredDownloads: 0,
    removedFiles: 0,
    removedChecksums: 0,
    downloads: 0,
    doneDownloads: 0,
    failedDownloads: [],
  };

  const isMachineReadableFieldOutput = command === COMMANDS.bundles &&
    Boolean(options.field?.length);

  // Setup progress bar and file logger
  const resolvedLogFile = options.logFile
    ? resolve(options.logFile)
    : resolve(options.downloadFolder, logFileName);

  const progress = new MultiBarWrapper({
    verbose: Boolean(options.verbose),
    logFilePath: resolvedLogFile,
    quietTerminal: Boolean(options.json || isMachineReadableFieldOutput),
  });
  activeProgress = progress;

  // Load checksum cache when needed by the command (or when --export-sums is requested)
  const shouldSkipChecksumLoad = Boolean(
    behavior.skipChecksumLoad && !options.exportSums,
  );
  const checksums: Record<string, Checksums> = shouldSkipChecksumLoad
    ? {}
    : await loadChecksumCache(options, progress);
  totals.checksumsLoaded = Object.keys(checksums).length;

  const canSaveChecksumCache = !options.dryRun && !behavior.skipChecksumSave;

  activeState.queues = queues;
  activeState.checksums = checksums;
  activeState.canSaveChecksumCache = canSaveChecksumCache;
  activeState.totals = totals;

  let filteredBundles: DownloadInfo[] = [];
  let allBundles: Bundle[] = [];
  let allTroves: Trove[] = [];
  let printedJson = false;
  let loadedFailedEntries: FailedDownload[] = [];
  const attemptedFailedKeys = new Set<string>();
  const hashConcurrency = options.hashParallel ?? (options.parallel || 4);
  const needsWorkerPool = command === COMMANDS.checksums ||
    command === COMMANDS.verify ||
    command === COMMANDS.repair ||
    (!behavior.readOnly && !behavior.cleanupOnly);
  const workerPool = needsWorkerPool
    ? new CryptoWorkerPool(hashConcurrency)
    : undefined;
  activeState.workerPool = workerPool;

  try {
    if (command === COMMANDS.cleanupTrash) {
      const removed = await pruneTrash(
        options.downloadFolder,
        options.trashMaxAge,
        Boolean(options.dryRun),
        progress,
      );
      totals.removedFiles += removed;
      progress.log(
        `${
          options.dryRun ? "[Dry Run] Would remove" : "Removed"
        } ${removed} file(s) from .trash`,
      );
    } else if (command === COMMANDS.restoreTrash) {
      const { restored, skipped } = await restoreTrash(
        options.downloadFolder,
        options,
        progress,
      );
      if (options.json) {
        writeRawStdout(
          `${
            JSON.stringify(
              { restored, skipped, dryRun: Boolean(options.dryRun) },
              null,
              2,
            )
          }\n`,
        );
        printedJson = true;
      } else {
        progress.log(
          `${
            options.dryRun ? "[Dry Run] Would restore" : "Restored"
          } ${restored} file(s) from .trash${
            skipped > 0 ? ` (${skipped} skipped)` : ""
          }`,
        );
      }
    } else if (command === COMMANDS.duplicates) {
      progress.stop();
      await findAndDedupDuplicates(
        checksums,
        options.downloadFolder,
        options,
        progress,
      );
      if (options.json) printedJson = true;
    } else if (command === COMMANDS.checksums) {
      progress.log(
        `Calculating checksums of all files in ${options.downloadFolder}`,
      );
      const checksumProgress = progress.create(0, 0, {
        file: "File Hash Queue",
      });
      const maybeFlushChecksums = createChecksumFlusher(options, checksums);

      const seenCacheKeys = new Set<string>();
      const processFile = (file: WalkEntry) => {
        checksumProgress.setTotal(checksumProgress.getTotal() + 1);
        const cacheKey = getChecksumCacheKey(
          file.path,
          file.name,
          options.downloadFolder,
        );
        queues.fileCheck.add(async () => {
          try {
            if (signal.aborted) return;
            const existing = checksums[cacheKey] ?? checksums[file.name];
            const st = await Deno.stat(file.path);
            seenCacheKeys.add(cacheKey);
            if (
              !options.update &&
              existing?.sha1 &&
              existing?.md5 &&
              (existing.verifiedSize === undefined ||
                existing.verifiedSize === st.size) &&
              (existing.verifiedMtime === undefined ||
                !st.mtime ||
                existing.verifiedMtime === st.mtime.getTime())
            ) {
              if (
                (cacheKey !== file.name && !checksums[cacheKey]) ||
                existing.verifiedSize === undefined ||
                (existing.verifiedMtime === undefined && st.mtime)
              ) {
                checksums[cacheKey] = {
                  ...existing,
                  verifiedSize: st.size,
                  ...(st.mtime ? { verifiedMtime: st.mtime.getTime() } : {}),
                };
              }
              return;
            }

            const computed = workerPool
              ? await workerPool.hashFile(file.path, st.size, {
                sha1: true,
                md5: true,
              })
              : await checksum(file.path, progress, st.size);
            // Fresh hash from disk clears stale API error metadata
            checksums[cacheKey] = {
              sha1: computed.sha1,
              md5: computed.md5,
              verifiedSize: st.size,
              ...(st.mtime ? { verifiedMtime: st.mtime.getTime() } : {}),
            };
            totals.checksums++;
            await maybeFlushChecksums();
          } catch (err) {
            progress.debug(
              `Skipping checksum for ${file.path}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          } finally {
            checksumProgress.increment();
          }
        })?.catch(() => {});
      };

      for await (const file of walkExistingFiles(options)) {
        if (signal.aborted) break;
        processFile(file);
      }

      if (options.prune && !signal.aborted) {
        await queues.fileCheck.done();
        if (!signal.aborted) {
          const pruned = await pruneMissingChecksums(
            checksums,
            options.downloadFolder,
            Boolean(options.dryRun),
            progress,
            seenCacheKeys,
          );
          totals.removedChecksums += pruned;
          progress.log(
            `${
              options.dryRun ? "[Dry Run] Would prune" : "Pruned"
            } ${pruned} stale checksum entry(ies)`,
          );
        }
      }
    } else {
      let printedDiffJson = false;
      let previousBundlesForDiff: Bundle[] = [];

      if (command === COMMANDS.trove || command === COMMANDS.cleanupTrove) {
        const rawPrevTroves = !options.dryRun || options.diff
          ? await readJsonFile<Trove[]>(options.downloadFolder, "troves.json")
          : undefined;
        const previousTroves = Array.isArray(rawPrevTroves)
          ? rawPrevTroves
          : [];
        const troves = await getAllTroves(options);
        allTroves = troves;
        totals.bundles = troves.length;

        const currSet = new Set(troves.map((t) => t.machine_name));
        const retired = previousTroves.filter(
          (t) => !currSet.has(t.machine_name),
        );

        if (options.diff) {
          const prevSet = new Set(previousTroves.map((t) => t.machine_name));
          const added = troves.filter((t) => !prevSet.has(t.machine_name));
          if (options.json) {
            writeRawStdout(
              `${
                JSON.stringify(
                  {
                    added: added.map((t) => t["human-name"]),
                    retired: retired.map((t) => t["human-name"]),
                  },
                  null,
                  2,
                )
              }\n`,
            );
            printedDiffJson = true;
            printedJson = true;
          } else {
            progress.log(
              `Trove diff: +${added.length} new, -${retired.length} retired`,
            );
            for (const t of added) progress.log(`  + ${t["human-name"]}`);
            for (const t of retired) progress.log(`  - ${t["human-name"]}`);
          }
        }
        if (
          !options.dryRun &&
          command === COMMANDS.trove &&
          troves.length > 0
        ) {
          if (retired.length > 0) {
            const existingArchive = await readJsonFile<Trove[]>(
              options.downloadFolder,
              "troves.archive.json",
            );
            const archiveMap = new Map<string, Trove>();
            if (Array.isArray(existingArchive)) {
              for (const item of existingArchive) {
                archiveMap.set(item.machine_name, item);
              }
            }
            for (const item of retired) {
              archiveMap.set(item.machine_name, item);
            }
            await writeJsonFile(
              options.downloadFolder,
              "troves.archive.json",
              Array.from(archiveMap.values()),
            );
          }
          await writeJsonFile(options.downloadFolder, "troves.json", troves);
        }
        filteredBundles = filterTroves(
          troves,
          options,
          totals,
          progress,
        );
      } else {
        const rawPrevDiff = options.diff
          ? await readJsonFile<Bundle[]>(options.downloadFolder, "bundles.json")
          : undefined;
        previousBundlesForDiff = Array.isArray(rawPrevDiff) ? rawPrevDiff : [];
        allBundles = await getAllBundles(
          options,
          totals,
          queues,
          progress,
          Array.isArray(rawPrevDiff) ? rawPrevDiff : undefined,
          signal,
        );
        const parsedItemIndices = parseItemIndexRanges(options.items).indices;
        const hasBundleKeyScope = Boolean(options.bundleKey?.length);
        const bundlesForFilter = parsedItemIndices && hasBundleKeyScope
          ? allBundles.map((b) => ({
            ...b,
            subproducts: b.subproducts.filter((_, idx) =>
              parsedItemIndices.has(idx + 1)
            ),
          }))
          : allBundles;
        if (command !== COMMANDS.unclaimed && command !== COMMANDS.search) {
          if (
            command === COMMANDS.ebooks || command === COMMANDS.cleanupEbooks
          ) {
            filteredBundles = filterEbooks(
              bundlesForFilter,
              options,
              totals,
              progress,
            );
          } else if (
            command === COMMANDS.audio ||
            command === COMMANDS.cleanupAudio
          ) {
            filteredBundles = filterAudio(
              bundlesForFilter,
              options,
              totals,
              progress,
            );
          } else if (
            command === COMMANDS.videos ||
            command === COMMANDS.cleanupVideos
          ) {
            filteredBundles = filterVideos(
              bundlesForFilter,
              options,
              totals,
              progress,
            );
          } else {
            filteredBundles = filterBundles(
              bundlesForFilter,
              options,
              totals,
              progress,
            );
          }
        }
        if (parsedItemIndices && !hasBundleKeyScope) {
          filteredBundles = filteredBundles.filter((_, idx) =>
            parsedItemIndices.has(idx + 1)
          );
          totals.filteredDownloads = filteredBundles.length;
        }
      }

      if (
        (command === COMMANDS.trove || command === COMMANDS.cleanupTrove) &&
        options.items?.length
      ) {
        const parsedItemIndices = parseItemIndexRanges(options.items).indices;
        if (parsedItemIndices) {
          filteredBundles = filteredBundles.filter((_, idx) =>
            parsedItemIndices.has(idx + 1)
          );
          totals.filteredDownloads = filteredBundles.length;
        }
      }

      // Apply `--retry-failed` BEFORE `--diff` so `--diff --retry-failed` inspects the retry subset
      if (options.retryFailed) {
        const rawFailed = await readJsonFile<FailedDownload[]>(
          options.downloadFolder,
          "failed.json",
        );
        if (Array.isArray(rawFailed) && rawFailed.length > 0) {
          loadedFailedEntries = rawFailed;
          const strictKeys = new Set(
            rawFailed
              .filter((f) => f.gameKey && f.machineName)
              .map((f) => getFailedEntryMatchKey(f)),
          );
          // Only entries lacking gameKey/machineName fall back to bundle::fileName matching
          const legacyKeys = new Set(
            rawFailed
              .filter((f) => !f.gameKey || !f.machineName)
              .map((f) => getFailedLegacyMatchKey(f)),
          );
          filteredBundles = filteredBundles.filter((d) => {
            const strict = getFailedEntryMatchKey(d);
            const legacy = getFailedLegacyMatchKey(d);
            if (strictKeys.has(strict) || legacyKeys.has(legacy)) {
              attemptedFailedKeys.add(strict);
              if (legacyKeys.has(legacy)) attemptedFailedKeys.add(legacy);
              return true;
            }
            return false;
          });
          totals.filteredDownloads = filteredBundles.length;
          progress.log(
            `Retrying ${filteredBundles.length} previously failed item(s) from failed.json`,
          );
        } else {
          filteredBundles = [];
          totals.filteredDownloads = 0;
          progress.log("No failed items recorded in failed.json");
        }
      }

      // In `--watch --watch-retry-failed` cycle 2+, respect `permanent` and `nextRetryAfter`
      // backoff in `failed.json` so dead 404 URLs aren't hammered every cycle while due
      // transient failures are automatically retried.
      if (
        watchCycle > 1 &&
        options.watchRetryFailed &&
        !options.retryFailed &&
        !behavior.readOnly &&
        !behavior.cleanupOnly
      ) {
        const rawFailed = await readJsonFile<FailedDownload[]>(
          options.downloadFolder,
          "failed.json",
        );
        if (Array.isArray(rawFailed) && rawFailed.length > 0) {
          const nowMs = Date.now();
          const skipKeys = new Set<string>();
          let dueTransientCount = 0;
          for (const f of rawFailed) {
            const isCoolingDown = Boolean(
              f.nextRetryAfter && Date.parse(f.nextRetryAfter) > nowMs,
            );
            if (f.permanent || isCoolingDown) {
              skipKeys.add(getFailedEntryMatchKey(f));
              if (!f.gameKey || !f.machineName) {
                skipKeys.add(getFailedLegacyMatchKey(f));
              }
            } else {
              dueTransientCount++;
            }
          }
          if (dueTransientCount > 0) {
            progress.log(
              `[Watch] ${dueTransientCount} due transient failure(s) from failed.json eligible for retry`,
            );
          }
          if (skipKeys.size > 0) {
            const beforeCount = filteredBundles.length;
            filteredBundles = filteredBundles.filter((d) =>
              !skipKeys.has(getFailedEntryMatchKey(d)) &&
              !skipKeys.has(getFailedLegacyMatchKey(d))
            );
            const skippedBackoff = beforeCount - filteredBundles.length;
            if (skippedBackoff > 0) {
              totals.filteredDownloads = filteredBundles.length;
              progress.debug(
                `[Watch] Deferring ${skippedBackoff} permanent/cooling-down failure(s) from failed.json`,
              );
            }
          }
        }
      }

      if (
        options.diff &&
        command !== COMMANDS.trove &&
        command !== COMMANDS.cleanupTrove &&
        command !== COMMANDS.unclaimed &&
        command !== COMMANDS.search
      ) {
        await computeAndPrintDiff(
          previousBundlesForDiff,
          allBundles,
          filteredBundles,
          checksums,
          options,
          progress,
        );
        if (options.json) {
          printedDiffJson = true;
          printedJson = true;
        }
      }

      if (command === COMMANDS.export) {
        if (options.dryRun) {
          progress.log(
            `[Dry Run] Would export ${filteredBundles.length} items to catalog.json, catalog.csv${
              options.opds ? ", and opds.xml" : ""
            } in ${options.downloadFolder}`,
          );
        } else {
          await exportCatalog(filteredBundles, options.downloadFolder, {
            opds: Boolean(options.opds),
          });
          progress.log(
            `Exported ${filteredBundles.length} items to catalog.json, catalog.csv${
              options.opds ? ", and opds.xml" : ""
            } in ${options.downloadFolder}`,
          );
        }
      } else if (command === COMMANDS.serve) {
        progress.stop();
        const eventSink = new CallbackEventSink();
        await serveOpdsCatalog(
          filteredBundles,
          options.downloadFolder,
          options,
          signal,
          {
            onSubscribeEvents: (listener) => eventSink.subscribe(listener),
            onCookiesUpdated: (cookiePath) => {
              eventSink.emit({
                type: "log",
                level: "info",
                message: `Cookies updated via Web UI (${cookiePath})`,
              });
            },
          },
        );
        return EXIT_CODES.OK;
      } else if (command === COMMANDS.sidecars) {
        const hasAnySidecarFlag = Boolean(
          options.covers ||
            options.opf ||
            options.nfo ||
            options.comicInfo ||
            options.embedComicInfo ||
            options.seriesJson ||
            options.playlists ||
            options.externalLinks,
        );
        if (!hasAnySidecarFlag) {
          progress.log(
            "No sidecar flags specified (pass any of --covers, --opf, --nfo, --comic-info, --embed-comic-info, --series-json, --playlists, --external-links).",
          );
        } else {
          const statMap = await statFilesBatched(
            filteredBundles.map((d) => d.filePath),
          );
          const existingLocal = filteredBundles.filter((d) => {
            const st = statMap.get(d.filePath);
            return Boolean(st?.isFile && st.size > 0);
          });
          progress.log(
            `${
              options.dryRun ? "[Dry Run] Would backfill" : "Backfilling"
            } sidecars for ${existingLocal.length} existing local file(s)...`,
          );
          if (!options.dryRun) {
            const sidecarBar = progress.create(existingLocal.length, 0, {
              file: "Sidecar Backfill",
            });
            const maybeFlushChecksums = createChecksumFlusher(
              options,
              checksums,
            );
            const overwriteSidecars = Boolean(
              options.overwrite || options.update,
            );
            for (const item of existingLocal) {
              queues.fileCheck.add(async () => {
                try {
                  if (signal.aborted) return;
                  const res = await applyPostDownloadSidecars(
                    item,
                    overwriteSidecars,
                    options,
                    signal,
                  );
                  if (res.cbzModified) {
                    const cacheKey = getChecksumCacheKey(
                      item.filePath,
                      item.fileName,
                      options.downloadFolder,
                    );
                    await recordEmbeddedCbzChecksum(
                      item,
                      checksums,
                      cacheKey,
                      options,
                    ).catch(() => {});
                    await maybeFlushChecksums();
                  }
                  totals.doneDownloads++;
                } finally {
                  sidecarBar.increment();
                }
              })?.catch(() => {});
            }
            if (options.playlists) {
              const generated = await generateAudioPlaylists(
                existingLocal,
                false,
              );
              if (generated.length > 0) {
                progress.log(
                  `Generated ${generated.length} M3U8 playlist(s)`,
                );
              }
            }
            if (options.externalLinks && allBundles.length > 0) {
              const linkCount = await writeExternalLinkSidecars(
                allBundles,
                options,
                progress,
              );
              if (linkCount > 0) {
                progress.log(
                  `Wrote ${linkCount} external link (.url) sidecar(s)`,
                );
              }
            }
          }
        }
      } else if (command === COMMANDS.stats || command === COMMANDS.list) {
        progress.stop();
        if (!printedDiffJson) {
          await printLibraryStats(
            filteredBundles,
            checksums,
            options.downloadFolder,
            totals.bundles,
            Boolean(options.json),
          );
          if (options.json) printedJson = true;
        }
      } else if (command === COMMANDS.bundles) {
        progress.stop();
        if (!printedDiffJson) {
          await printBundlesList(
            allBundles,
            filteredBundles,
            checksums,
            options.downloadFolder,
            Boolean(options.json),
            options,
          );
          if (options.json) printedJson = true;
        }
      } else if (command === COMMANDS.details) {
        progress.stop();
        if (!printedDiffJson) {
          const target = options._?.[1]?.toString();
          const ok = await printBundleDetails(
            allBundles,
            filteredBundles,
            Boolean(options.json),
            options,
            target,
          );
          if (options.json) printedJson = true;
          if (!ok) {
            return EXIT_CODES.CLI_ERROR;
          }
        }
      } else if (command === COMMANDS.search) {
        progress.stop();
        if (!printedDiffJson) {
          const positionalQuery = options._?.slice(1).map(String).join(" ") ??
            "";
          const query = positionalQuery || options.filter || "";
          if (options.sqlite && query) {
            if (!options.dryRun && allBundles.length > 0) {
              await syncCatalogToSqlite(options.downloadFolder, {
                bundles: allBundles,
              }).catch(() => {});
            }
            const hits = searchSqliteCatalog(
              options.downloadFolder,
              query,
              options,
            );
            if (options.json) {
              writeRawStdout(
                `${
                  JSON.stringify(
                    {
                      query,
                      backend: "sqlite-fts5",
                      count: hits.length,
                      results: hits,
                    },
                    null,
                    2,
                  )
                }\n`,
              );
              printedJson = true;
            } else {
              console.log(
                `SQLite FTS5 Search for "${query}": ${hits.length} match(es)`,
              );
              for (const h of hits) {
                console.log(
                  `  ${h.name} — ${h.bundleTitle}${
                    h.publisher ? ` (${h.publisher})` : ""
                  }${h.formats ? ` [${h.formats}]` : ""}`,
                );
              }
            }
          } else {
            printSearchResults(
              allBundles,
              query,
              Boolean(options.json),
              options,
            );
            if (options.json) printedJson = true;
          }
        }
      } else if (command === COMMANDS.unclaimed) {
        progress.stop();
        if (!printedDiffJson) {
          printUnclaimedReport(allBundles, Boolean(options.json), options);
          if (options.json) printedJson = true;
        }
      } else if (command === COMMANDS.verify || command === COMMANDS.repair) {
        verifyItems(
          filteredBundles,
          progress,
          checksums,
          queues,
          totals,
          signal,
          options,
          command === COMMANDS.repair,
          workerPool,
        );
      } else if (!behavior.cleanupOnly) {
        downloadItems(
          filteredBundles,
          progress,
          checksums,
          queues,
          totals,
          signal,
          options,
          workerPool,
        );
      }
    }

    // Wait for queues sequentially: fileCheck enqueues tasks into downloads,
    // so fileCheck must drain completely before awaiting downloads.done()
    await queues.orderInfo.done();
    await queues.fileCheck.done();
    await queues.downloads.done();
    await waitForExtractions();
    await waitForChecksumFlushes();

    // CRITICAL: Stop immediately if aborted by SIGINT/SIGTERM so clean(), hooks,
    // webhooks, and failed.json mutations NEVER race with signal shutdown.
    if (signal.aborted) {
      return EXIT_CODES.SIGINT;
    }

    if (!behavior.printsJsonDirectly) {
      progress.stop();
    }

    const subsetFilterActive = hasSubsetFilter(options);

    if (!behavior.readOnly) {
      if (options.playlists) {
        const generated = await generateAudioPlaylists(
          filteredBundles,
          Boolean(options.dryRun),
        );
        if (generated.length > 0) {
          progress.log(
            `${
              options.dryRun ? "[Dry Run] Would generate" : "Generated"
            } ${generated.length} M3U8 playlist(s)`,
          );
        }
      }
      if (options.externalLinks && allBundles.length > 0) {
        const linkCount = await writeExternalLinkSidecars(
          allBundles,
          options,
          progress,
        );
        if (linkCount > 0) {
          progress.log(
            `${
              options.dryRun ? "[Dry Run] Would write" : "Wrote"
            } ${linkCount} external link (.url) sidecar(s)`,
          );
        }
      }
      if (!options.dryRun && !subsetFilterActive) {
        await writeJsonFile(
          options.downloadFolder,
          "filteredBundles.json",
          filteredBundles,
        );
      }
      // Preserve archived Trove/Vault titles that Humble rotated out of the active Vault unless `cleanuptrove` was explicitly requested
      if (command !== COMMANDS.trove) {
        await clean(
          filteredBundles,
          checksums,
          options,
          totals,
          progress,
          getActivePartFiles(),
        );
      }
    }

    if (canSaveChecksumCache) {
      if (isChecksumCacheDirty(checksums)) {
        await writeJsonFile(options.downloadFolder, cacheFileName, checksums);
      }

      if (!behavior.readOnly && !options.dryRun) {
        // Clean up empty folders
        await deleteEmptyFolders(options.downloadFolder);
      }
    }

    // Mirror catalog, checksums, and troves into SQLite WAL + FTS5 (`library.db`) in a single atomic transaction
    if (options.sqlite && !options.dryRun && options.downloadFolder) {
      const hasPayload = allBundles.length > 0 ||
        Object.keys(checksums).length > 0 ||
        allTroves.length > 0;
      if (hasPayload) {
        await syncCatalogToSqlite(options.downloadFolder, {
          bundles: allBundles.length > 0 ? allBundles : undefined,
          checksums: Object.keys(checksums).length > 0 ? checksums : undefined,
          troves: allTroves.length > 0 ? allTroves : undefined,
          filteredItems: filteredBundles.length > 0
            ? filteredBundles
            : undefined,
          pruneMissing: !subsetFilterActive,
        }).catch(() => {});
      }
    }

    // Write mount sentinel `.humble-dl.mount-id` after successful mutating runs
    if (
      !options.dryRun &&
      options.downloadFolder &&
      (!behavior.readOnly || command === COMMANDS.repair ||
        command === COMMANDS.sidecars)
    ) {
      await ensureMountSentinel(options.downloadFolder);
    }

    if (
      options.exportSums &&
      behavior.supportsExportSums &&
      !signal.aborted
    ) {
      await exportChecksumManifests(
        checksums,
        options.downloadFolder,
        options.exportSums,
        Boolean(options.dryRun),
        progress,
      );
    }

    // Persist or clear failed.json without dropping un-attempted / budget-skipped failures
    if (
      !options.dryRun &&
      (!behavior.readOnly ||
        command === COMMANDS.verify ||
        command === COMMANDS.repair)
    ) {
      const currentFailed = totals.failedDownloads ?? [];
      if (options.retryFailed) {
        // Retain any entries from loadedFailedEntries that were NOT attempted (e.g. filtered out)
        // or if budget-skipped during retry, merge them with the new failures.
        const hadSkipped = (totals.skippedDownloads ?? 0) > 0;
        const retained = hadSkipped
          ? loadedFailedEntries
          : loadedFailedEntries.filter((f) => {
            const strict = getFailedEntryMatchKey(f);
            const legacy = getFailedLegacyMatchKey(f);
            return !attemptedFailedKeys.has(strict) &&
              !attemptedFailedKeys.has(legacy);
          });
        const mergedMap = new Map<string, FailedDownload>();
        for (const f of retained) mergedMap.set(getFailedEntryMatchKey(f), f);
        for (const f of currentFailed) {
          mergedMap.set(getFailedEntryMatchKey(f), f);
        }
        const mergedFailed = [...mergedMap.values()];
        if (mergedFailed.length > 0) {
          await writeJsonFile(
            options.downloadFolder,
            "failed.json",
            mergedFailed,
          ).catch(() => {});
        } else {
          await Deno.remove(
            resolve(options.downloadFolder, "failed.json"),
          ).catch(() => {});
        }
      } else if (currentFailed.length > 0) {
        await writeJsonFile(
          options.downloadFolder,
          "failed.json",
          currentFailed,
        ).catch(() => {});
      } else if (!subsetFilterActive && (totals.skippedDownloads ?? 0) === 0) {
        // Clean up stale failed.json after a full, clean run
        await Deno.remove(
          resolve(options.downloadFolder, "failed.json"),
        ).catch(() => {});
      }
    }

    if (
      options.webhook &&
      !options.dryRun &&
      (!behavior.readOnly || command === COMMANDS.repair)
    ) {
      const hasRunChanges = (totals.downloadedBytes ?? 0) > 0 ||
        (totals.failedDownloads?.length ?? 0) > 0 ||
        totals.removedFiles > 0 ||
        (totals.extractedArchives ?? 0) > 0 ||
        (totals.movedFiles ?? 0) > 0;
      if (!options.webhookOnChange || hasRunChanges) {
        await sendCompletionWebhook(
          options.webhook,
          command,
          totals,
          progress,
          options.webhookHeader,
          options.webhookFormat ?? "generic",
        );
      }
    }

    if (
      !options.dryRun &&
      (options.notifyKomga || options.notifyKavita || options.notifyAbs) &&
      ((totals.downloadedBytes ?? 0) > 0 ||
        (totals.extractedArchives ?? 0) > 0 ||
        (command === COMMANDS.sidecars && totals.doneDownloads > 0))
    ) {
      await triggerMediaServerScans(
        {
          komga: options.notifyKomga,
          kavita: options.notifyKavita,
          abs: options.notifyAbs,
          customHeaders: options.webhookHeader,
        },
        progress,
      );
    }

    if (
      options.postSync &&
      !options.dryRun &&
      (!behavior.readOnly || command === COMMANDS.repair)
    ) {
      await runShellHook(
        options.postSync,
        {
          folder: resolve(options.downloadFolder),
          downloaded: String(totals.doneDownloads),
          failed: String(totals.failedDownloads?.length ?? 0),
          command,
        },
        progress,
        signal,
      );
    }

    if (
      !isMachineReadableFieldOutput && (!options.json || !printedJson)
    ) {
      printRunSummary(totals, Boolean(options.json));
    }

    if ((totals.failedDownloads?.length ?? 0) > 0) {
      return EXIT_CODES.PARTIAL_FAILURE;
    }
    return EXIT_CODES.OK;
  } finally {
    workerPool?.close();
    activeState.workerPool = undefined;
    progress.stop();
    activeProgress = undefined;
    activeLock?.release();
    activeLock = undefined;
    activeState.queues = undefined;
    activeState.checksums = undefined;
    activeState.canSaveChecksumCache = false;
    activeState.totals = undefined;
  }
}

if (import.meta.main) {
  main().catch((err) => {
    activeProgress?.stop();
    activeProgress = undefined;
    activeLock?.release();
    activeLock = undefined;
    const msg = err instanceof Error ? err.message : String(err);
    console.error(msg);
    Deno.exit(
      err instanceof AuthError
        ? EXIT_CODES.AUTH_ERROR
        : EXIT_CODES.PARTIAL_FAILURE,
    );
  });
}
