import { newQueue } from "@henrygd/queue";
import { delay } from "@std/async/delay";
import { parseArgs } from "@std/cli/parse-args";
import { WalkEntry } from "@std/fs/walk";
import { resolve } from "@std/path";

import { readCookiesFromBrowser } from "./utils/browserCookies.ts";
import {
  checksum,
  getChecksumCacheKey,
  pruneMissingChecksums,
} from "./utils/checksums.ts";
import { generateShellCompletion } from "./utils/completions.ts";
import {
  AuthError,
  COMMAND_SCHEMA,
  COMMANDS,
  CommandSchemaEntry,
  EXIT_CODES,
  logFileName,
  parseOptions,
} from "./utils/constants.ts";
import {
  exportChecksumManifests,
  findAndDedupDuplicates,
} from "./utils/dedup.ts";
import { MOUNT_SENTINEL_FILE, runDoctorDiagnostics } from "./utils/doctor.ts";
import {
  cleanupActivePartFilesSync,
  clearExtractionQueue,
  createChecksumFlusher,
  downloadItems,
  recordEmbeddedCbzChecksum,
  verifyItems,
  waitForExtractions,
} from "./utils/download.ts";
import {
  CallbackEventSink,
  createRunContext,
  EventSink,
  NullEventSink,
  RunContext,
} from "./utils/events.ts";
import { formatWaitDuration } from "./utils/formatNumbers.ts";
import {
  acquireDownloadLock,
  DownloadLockHandle,
  ensureDirCached,
  readJsonFile,
} from "./utils/fsStore.ts";
import {
  deleteEmptyFolders,
  statFilesBatched,
  walkExistingFiles,
} from "./utils/fsWalk.ts";
import {
  hasSubsetFilter,
  parseCookieExpiry,
  parseCookieInput,
  parseDurationMs,
  parseItemIndexRanges,
} from "./utils/generic.ts";
import { applyPostDownloadSidecars, runShellHook } from "./utils/hooks.ts";
import {
  exportCatalog,
  serveOpdsCatalog,
  UiJobAction,
} from "./utils/opdsServer.ts";
import {
  checkOptions,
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
import { MultiBarWrapper, writeRawStdout } from "./utils/progressWrapper.ts";
import {
  computeAndPrintDiff,
  printBundleDetails,
  printBundlesList,
  printHumbleChoices,
  printLibraryStats,
  printRunSummary,
  printSearchResults,
  printUnclaimedReport,
} from "./utils/reports.ts";
import {
  generateAudioPlaylists,
  writeExternalLinkSidecars,
} from "./utils/sidecars.ts";
import {
  createTrackedChecksumMap,
  getFailedEntryMatchKey,
  LibraryStateStore,
  openLibraryStateStore,
  SQLITE_CATALOG_FILENAME,
} from "./utils/sqliteCatalog.ts";
import { clean, pruneTrash, restoreTrash } from "./utils/trashAndClean.ts";
import { filterTroves } from "./utils/troves.ts";
import {
  checkAuthStatus,
  fetchHumbleChoices,
  getAllBundles,
  getAllTroves,
  setDefaultHttpRetries,
  setDefaultHttpTimeoutSeconds,
} from "./utils/web.ts";
import {
  sendAlertWebhook,
  sendCompletionWebhook,
  triggerMediaServerScans,
} from "./utils/webhooks.ts";
import { CryptoWorkerPool } from "./utils/workerPool.ts";

import {
  DownloadInfo,
  FailedDownload,
  Options,
  Queues,
  Totals,
} from "./types/general.ts";
import { Bundle, Checksums } from "./types/bundle.ts";
import { Trove } from "./types/trove.ts";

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
  stateStore?: LibraryStateStore;
  ctx?: RunContext;
}

/**
 * Verifies that `<downloadFolder>` contains an existing SQLite catalog, legacy
 * JSON cache, or mount sentinel (`.humble-dl.mount-id`) when
 * `--require-existing-cache` is enabled, preventing accidental syncs or cleanup
 * runs against an unmounted USB/NAS directory.
 */
async function checkMountGuard(downloadFolder: string): Promise<boolean> {
  const probes = [
    MOUNT_SENTINEL_FILE,
    SQLITE_CATALOG_FILENAME,
    "bundles.json",
    "checksums.json",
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

async function fileExists(path: string): Promise<boolean> {
  try {
    const st = await Deno.stat(path);
    return st.isFile;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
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
      }" has no existing library.db or mount sentinel (${MOUNT_SENTINEL_FILE}). Is the external drive mounted?`;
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
        } catch {
          // Ignore errors when clearing queues during shutdown
        }
      }
    }
    clearExtractionQueue();
    activeState.workerPool?.close();
    activeState.workerPool = undefined;

    // Brief grace window for in-flight workers to close file handles (important on Windows)
    if (activeState.queues) {
      await Promise.race([
        activeState.queues.downloads.done().catch(() => {}),
        new Promise<void>((r) => setTimeout(r, 250)),
      ]);
    }

    cleanupActivePartFilesSync(activeState.ctx);
    if (
      activeState.canSaveChecksumCache &&
      activeState.checksums &&
      activeState.stateStore
    ) {
      try {
        activeState.stateStore.flushDirtyChecksums(activeState.checksums);
      } catch {
        // Ignore emergency shutdown write errors
      }
    }
    activeState.stateStore?.close();
    activeState.stateStore = undefined;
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
            // Keep latestAuthToken if cookie.txt is temporarily unreadable
          }
        }
      }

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

      if (cycle > 1 && options.requireExistingCache && options.downloadFolder) {
        const mounted = await checkMountGuard(options.downloadFolder);
        if (!mounted) {
          console.error(
            `[Watch] Cycle #${cycle} skipped: "${
              resolve(options.downloadFolder)
            }" is missing cache/mount sentinel (${MOUNT_SENTINEL_FILE}).`,
          );
          try {
            await sleepAbortable(
              Math.max(1_000, watchIntervalMs),
              abortController.signal,
            );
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
          if (options.webhook && !options.dryRun) {
            await sendAlertWebhook(
              options.webhook,
              "Humble Bundle Session Expired",
              err.message,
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
  sink: EventSink = new NullEventSink(),
): Promise<number> {
  const queues: Queues = {
    fileCheck: newQueue(options.parallel),
    orderInfo: newQueue(Math.max(1, Math.min(options.parallel, 5))),
    downloads: newQueue(options.parallel),
  };

  const needsLock = !options.dryRun &&
    (Boolean(behavior.requiresLock) ||
      !behavior.readOnly ||
      (command === COMMANDS.duplicates && Boolean(options.dedupDisk)));
  let cycleLock: DownloadLockHandle | undefined;
  if (needsLock && options.downloadFolder) {
    cycleLock = await acquireDownloadLock(options.downloadFolder, command);
    activeLock = cycleLock;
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
  const resolvedLogFile = options.logFile
    ? resolve(options.logFile)
    : resolve(options.downloadFolder, logFileName);

  const progress = new MultiBarWrapper({
    verbose: Boolean(options.verbose),
    logFilePath: resolvedLogFile,
    quietTerminal: Boolean(options.json || isMachineReadableFieldOutput),
  });
  activeProgress = progress;

  sink.emit({ type: "cycle:start", command, cycle: watchCycle });

  // Open SQLite-first primary state store (`<downloadFolder>/library.db`),
  // avoiding creating `library.db` on disk during `--dry-run` against an untouched folder.
  const dbExistsOnDisk = options.downloadFolder
    ? await fileExists(resolve(options.downloadFolder, SQLITE_CATALOG_FILENAME))
    : false;
  const shouldOpenStateStore = Boolean(options.downloadFolder) &&
    (!options.dryRun || dbExistsOnDisk);
  const stateStore = shouldOpenStateStore
    ? await openLibraryStateStore(options.downloadFolder)
    : undefined;

  const shouldSkipChecksumLoad = Boolean(
    behavior.skipChecksumLoad && !options.exportSums,
  );
  let checksums: Record<string, Checksums>;
  if (shouldSkipChecksumLoad) {
    checksums = createTrackedChecksumMap();
  } else if (stateStore) {
    checksums = stateStore.loadChecksums();
    progress.log(`${Object.keys(checksums).length} checksums loaded`);
  } else {
    const legacy = await readJsonFile<Record<string, Checksums>>(
      options.downloadFolder,
      "checksums.json",
    );
    checksums = createTrackedChecksumMap(
      legacy && typeof legacy === "object" && !Array.isArray(legacy)
        ? legacy
        : {},
    );
    progress.log(`${Object.keys(checksums).length} checksums loaded`);
  }
  totals.checksumsLoaded = Object.keys(checksums).length;

  const canSaveChecksumCache = !options.dryRun && !behavior.skipChecksumSave;
  const hashConcurrency = options.hashParallel ?? (options.parallel || 4);
  const needsWorkerPool = command === COMMANDS.checksums ||
    command === COMMANDS.verify ||
    command === COMMANDS.repair ||
    (!behavior.readOnly && !behavior.cleanupOnly);
  const workerPool = needsWorkerPool
    ? new CryptoWorkerPool(hashConcurrency)
    : undefined;

  const ctx = createRunContext(options, signal, {
    sink,
    stateStore,
    workerPool,
  });

  activeState.queues = queues;
  activeState.checksums = checksums;
  activeState.canSaveChecksumCache = canSaveChecksumCache;
  activeState.totals = totals;
  activeState.workerPool = workerPool;
  activeState.stateStore = stateStore;
  activeState.ctx = ctx;

  let filteredBundles: DownloadInfo[] = [];
  let allBundles: Bundle[] = [];
  let allTroves: Trove[] = [];
  let printedJson = false;
  let loadedFailedEntries: FailedDownload[] = [];
  const attemptedFailedKeys = new Set<string>();

  const loadStoredFailed = async (): Promise<FailedDownload[]> => {
    if (stateStore) return stateStore.loadFailedDownloads();
    const raw = await readJsonFile<FailedDownload[]>(
      options.downloadFolder,
      "failed.json",
    );
    return Array.isArray(raw) ? raw : [];
  };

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
      const maybeFlushChecksums = createChecksumFlusher(
        options,
        checksums,
        stateStore,
      );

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
            const existing = checksums[cacheKey];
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
        const previousTroves = stateStore
          ? stateStore.loadTroves(false)
          : ((await readJsonFile<Trove[]>(
            options.downloadFolder,
            "troves.json",
          )) || []);
        const prevList = Array.isArray(previousTroves) ? previousTroves : [];
        const troves = await getAllTroves(options);
        allTroves = troves;
        totals.bundles = troves.length;

        const currSet = new Set(troves.map((t) => t.machine_name));
        const retired = prevList.filter((t) => !currSet.has(t.machine_name));

        if (options.diff) {
          const prevSet = new Set(prevList.map((t) => t.machine_name));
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
          troves.length > 0 &&
          stateStore
        ) {
          stateStore.saveTroves(troves, retired);
        }
        filteredBundles = filterTroves(troves, options, totals, progress);
      } else {
        // Load existing bundles from SQLite (or read-only JSON fallback during dry-run on unmigrated folder)
        let preloadedBundles: Bundle[];
        if (stateStore) {
          preloadedBundles = stateStore.loadBundles();
        } else {
          const rawDisk = await readJsonFile<Bundle[]>(
            options.downloadFolder,
            "bundles.json",
          );
          preloadedBundles = Array.isArray(rawDisk) ? rawDisk : [];
        }
        previousBundlesForDiff = preloadedBundles;

        allBundles = await getAllBundles(
          options,
          totals,
          queues,
          progress,
          preloadedBundles,
          signal,
          stateStore,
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

      if (options.retryFailed) {
        const rawFailed = await loadStoredFailed();
        if (rawFailed.length > 0) {
          loadedFailedEntries = rawFailed;
          const strictKeys = new Set(
            rawFailed.map((f) => getFailedEntryMatchKey(f)),
          );
          filteredBundles = filteredBundles.filter((d) => {
            const key = getFailedEntryMatchKey(d);
            if (strictKeys.has(key)) {
              attemptedFailedKeys.add(key);
              return true;
            }
            // Fallback for pre-v5 failed entries lacking gameKey/machineName
            const legacyKey = `${d.bundle}::${d.fileName}`.toLowerCase();
            if (strictKeys.has(legacyKey)) {
              attemptedFailedKeys.add(legacyKey);
              return true;
            }
            return false;
          });
          totals.filteredDownloads = filteredBundles.length;
          progress.log(
            `Retrying ${filteredBundles.length} previously failed item(s)`,
          );
        } else {
          filteredBundles = [];
          totals.filteredDownloads = 0;
          progress.log("No failed items recorded in library.db");
        }
      }

      if (
        watchCycle > 1 &&
        options.watchRetryFailed &&
        !options.retryFailed &&
        !behavior.readOnly &&
        !behavior.cleanupOnly
      ) {
        const rawFailed = await loadStoredFailed();
        if (rawFailed.length > 0) {
          const nowMs = Date.now();
          const skipKeys = new Set<string>();
          let dueTransientCount = 0;
          for (const f of rawFailed) {
            const isCoolingDown = Boolean(
              f.nextRetryAfter && Date.parse(f.nextRetryAfter) > nowMs,
            );
            if (f.permanent || isCoolingDown) {
              skipKeys.add(getFailedEntryMatchKey(f));
            } else {
              dueTransientCount++;
            }
          }
          if (dueTransientCount > 0) {
            progress.log(
              `[Watch] ${dueTransientCount} due transient failure(s) eligible for retry`,
            );
          }
          if (skipKeys.size > 0) {
            const beforeCount = filteredBundles.length;
            filteredBundles = filteredBundles.filter((d) =>
              !skipKeys.has(getFailedEntryMatchKey(d))
            );
            const skippedBackoff = beforeCount - filteredBundles.length;
            if (skippedBackoff > 0) {
              totals.filteredDownloads = filteredBundles.length;
              progress.debug(
                `[Watch] Deferring ${skippedBackoff} permanent/cooling-down failure(s)`,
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
        // Close read store before serving so UI-triggered jobs can acquire write lock cleanly
        stateStore?.close();
        activeState.stateStore = undefined;

        const eventSink = new CallbackEventSink();
        let activeJobCtrl: AbortController | undefined;
        let activeJobAction: UiJobAction | undefined;

        const startUiJob = (
          action: UiJobAction,
        ): Promise<{ ok: boolean; message: string }> => {
          if (activeJobCtrl && !activeJobCtrl.signal.aborted) {
            return Promise.resolve({
              ok: false,
              message: `Job "${activeJobAction}" is already running`,
            });
          }
          const mappedCmd = action === "sync" ? COMMANDS.ebooks : action;
          const mappedBehavior = COMMAND_SCHEMA[mappedCmd] ??
            { description: "" };
          const jobCtrl = new AbortController();
          const combinedSignal = AbortSignal.any([signal, jobCtrl.signal]);
          activeJobCtrl = jobCtrl;
          activeJobAction = action;

          // Reload cookie.txt if user updated cookies via Web UI before starting sync
          const runJob = async () => {
            let jobOptions = { ...options, command: mappedCmd };
            try {
              const uiCookie = await Deno.readTextFile(
                resolve(options.downloadFolder, "cookie.txt"),
              );
              const header = parseCookieInput(uiCookie);
              if (header) jobOptions = { ...jobOptions, authToken: header };
            } catch {
              // keep existing token
            }
            if (action === "sync") {
              jobOptions = { ...jobOptions, update: true };
            }
            const jobState: ActiveCycleState = {};
            try {
              const exitCode = await runCycle(
                jobOptions,
                mappedCmd,
                mappedBehavior,
                combinedSignal,
                jobState,
                1,
                eventSink,
              );
              eventSink.emit({
                type: "cycle:complete",
                command: mappedCmd,
                totals: jobState.totals ?? totals,
                exitCode,
              });
            } catch (err) {
              eventSink.emit({
                type: "log",
                level: "error",
                message: `Job ${action} failed: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              });
            } finally {
              if (activeJobCtrl === jobCtrl) {
                activeJobCtrl = undefined;
                activeJobAction = undefined;
              }
            }
          };

          void runJob();
          return Promise.resolve({
            ok: true,
            message: `Started ${action} job`,
          });
        };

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
            onStartJob: startUiJob,
            onCancelJob: () => {
              if (!activeJobCtrl) {
                return { ok: false, message: "No active job to cancel" };
              }
              const name = activeJobAction ?? "job";
              activeJobCtrl.abort(new Error("Cancelled from Web UI"));
              return { ok: true, message: `Cancelling ${name}...` };
            },
            getActiveJob: () => ({
              running: Boolean(activeJobCtrl && !activeJobCtrl.signal.aborted),
              ...(activeJobAction ? { action: activeJobAction } : {}),
            }),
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
              stateStore,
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
      } else if (command === COMMANDS.stats) {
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
          printSearchResults(
            allBundles,
            query,
            Boolean(options.json),
            options,
          );
          if (options.json) printedJson = true;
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
          ctx,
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
          ctx,
        );
      }
    }

    await queues.orderInfo.done();
    await queues.fileCheck.done();
    await queues.downloads.done();
    await waitForExtractions();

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
      if (command !== COMMANDS.trove) {
        await clean(
          filteredBundles,
          checksums,
          options,
          totals,
          progress,
          ctx.activePartFiles,
        );
      }
    }

    if (canSaveChecksumCache && stateStore) {
      stateStore.flushDirtyChecksums(checksums);
      if (!behavior.readOnly && !options.dryRun) {
        await deleteEmptyFolders(options.downloadFolder);
      }
    }

    if (
      !options.dryRun &&
      options.downloadFolder &&
      (!behavior.readOnly ||
        command === COMMANDS.repair ||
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

    // Persist or clear failed downloads in SQLite (`failed_downloads`)
    if (
      !options.dryRun &&
      stateStore &&
      (!behavior.readOnly ||
        command === COMMANDS.verify ||
        command === COMMANDS.repair)
    ) {
      const currentFailed = totals.failedDownloads ?? [];
      if (options.retryFailed) {
        const hadSkipped = (totals.skippedDownloads ?? 0) > 0;
        const retained = hadSkipped
          ? loadedFailedEntries
          : loadedFailedEntries.filter((f) => {
            const key = getFailedEntryMatchKey(f);
            const legacyKey = `${f.bundle}::${f.fileName}`.toLowerCase();
            return !attemptedFailedKeys.has(key) &&
              !attemptedFailedKeys.has(legacyKey);
          });
        const mergedMap = new Map<string, FailedDownload>();
        for (const f of retained) mergedMap.set(getFailedEntryMatchKey(f), f);
        for (const f of currentFailed) {
          mergedMap.set(getFailedEntryMatchKey(f), f);
        }
        const mergedFailed = [...mergedMap.values()];
        if (mergedFailed.length > 0) {
          stateStore.saveFailedDownloads(mergedFailed);
        } else {
          stateStore.clearFailedDownloads();
        }
      } else if (currentFailed.length > 0) {
        stateStore.saveFailedDownloads(currentFailed);
      } else if (!subsetFilterActive && (totals.skippedDownloads ?? 0) === 0) {
        stateStore.clearFailedDownloads();
      }
    }

    // Also update local_path links in SQLite items table after mutating runs
    if (
      stateStore &&
      !options.dryRun &&
      !behavior.readOnly &&
      allBundles.length > 0 &&
      filteredBundles.length > 0 &&
      !subsetFilterActive
    ) {
      stateStore.syncBundles(allBundles, {
        filteredItems: filteredBundles,
        pruneMissing: false,
      });
    }
    void allTroves;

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

    if (!isMachineReadableFieldOutput && (!options.json || !printedJson)) {
      printRunSummary(totals, Boolean(options.json));
    }

    const exitCode = (totals.failedDownloads?.length ?? 0) > 0
      ? EXIT_CODES.PARTIAL_FAILURE
      : EXIT_CODES.OK;
    sink.emit({ type: "cycle:complete", command, totals, exitCode });
    return exitCode;
  } finally {
    workerPool?.close();
    if (activeState.workerPool === workerPool) {
      activeState.workerPool = undefined;
    }
    stateStore?.close();
    if (activeState.stateStore === stateStore) {
      activeState.stateStore = undefined;
    }
    progress.stop();
    if (activeProgress === progress) activeProgress = undefined;
    cycleLock?.release();
    if (activeLock === cycleLock) activeLock = undefined;
    if (activeState.queues === queues) {
      activeState.queues = undefined;
      activeState.checksums = undefined;
      activeState.canSaveChecksumCache = false;
      activeState.totals = undefined;
      activeState.ctx = undefined;
    }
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
