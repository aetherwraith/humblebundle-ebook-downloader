import { newQueue } from "@henrygd/queue";
import { delay } from "@std/async/delay";
import { parseArgs } from "@std/cli/parse-args";
import { red } from "@std/fmt/colors";
import { resolve } from "@std/path";

import {
  runAuditMediaCommand,
  runCalibreImportCommand,
  runCbr2CbzCommand,
  runChecksumsCommand,
  runCleanupTrashCommand,
  runDuplicatesCommand,
  runEnrichCommand,
  runHistoryCommand,
  runMirrorCommand,
  runOptimizeCbzCommand,
  runOptimizePdfCommand,
  runRestoreTrashCommand,
  runSidecarsCommand,
  runUpgradesCommand,
} from "./commands/maintenance.ts";
import { runServeCommand } from "./commands/serve.ts";
import { readCookiesFromBrowser } from "./utils/browserCookies.ts";
import { importToCalibre } from "./utils/calibre.ts";
import { generateShellCompletion } from "./utils/completions.ts";
import {
  AuthError,
  CliOptionError,
  COMMAND_SCHEMA,
  COMMANDS,
  CommandSchemaEntry,
  EXIT_CODES,
  logFileName,
  parseOptions,
} from "./utils/constants.ts";
import { exportChecksumManifests } from "./utils/dedup.ts";
import {
  checkMountGuard,
  MOUNT_SENTINEL_FILE,
  runDoctorDiagnostics,
} from "./utils/doctor.ts";
import {
  cleanupActivePartFilesSync,
  clearExtractionQueue,
  downloadItems,
  verifyItems,
  waitForExtractions,
} from "./utils/download.ts";
import {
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
  inspectFilesystemCapabilities,
  statFilesBatched,
} from "./utils/fsWalk.ts";
import {
  hasSubsetFilter,
  parseCookieExpiry,
  parseCookieInput,
  parseDurationMs,
  parseItemIndexRanges,
} from "./utils/generic.ts";
import { runShellHook } from "./utils/hooks.ts";
import { exportCatalog } from "./utils/opdsServer.ts";
import {
  checkOptions,
  getDetectedBrowserCookieError,
  getDetectedCookieExpiry,
  getDetectedCookieFilePath,
  handleUnknownCliArg,
  isOptionExplicitlySet,
  usage,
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
  printSqliteSearchResults,
  printUnclaimedReport,
} from "./utils/reports.ts";
import {
  generateAudioPlaylists,
  writeExternalLinkSidecars,
  writeReadingListsCbl,
} from "./utils/sidecars.ts";
import {
  createTrackedChecksumMap,
  type FileHistoryRecord,
  getFailedEntryMatchKey,
  LibraryStateStore,
  openLibraryStateStore,
  SQLITE_CATALOG_FILENAME,
} from "./utils/sqliteCatalog.ts";
import { clean } from "./utils/trashAndClean.ts";
import { filterTroves } from "./utils/troves.ts";
import {
  checkAuthStatus,
  fetchHumbleChoices,
  getAllBundles,
  getAllTroves,
  setDefaultHttpRetries,
  setDefaultHttpTimeoutSeconds,
  setWebStateStore,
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

/**
 * Compares previous vs current bundles and produces `file_history` records whenever
 * an existing item gains a new format or receives a revised file hash on Humble CDN.
 */
function detectFileRevisionHistory(
  prevBundles: Bundle[],
  currBundles: Bundle[],
): FileHistoryRecord[] {
  if (prevBundles.length === 0 || currBundles.length === 0) return [];
  const prevMap = new Map<
    string,
    {
      formats: Set<string>;
      hashes: Map<string, { hash: string; size: number }>;
    }
  >();
  for (const b of prevBundles) {
    for (const sp of b.subproducts ?? []) {
      const key = `${b.gamekey}::${sp.machine_name}`.toLowerCase();
      const formats = new Set<string>();
      const hashes = new Map<string, { hash: string; size: number }>();
      for (const dl of sp.downloads ?? []) {
        for (const st of dl.download_struct ?? []) {
          const fmt = (st.name || dl.platform || "").trim().toUpperCase();
          if (fmt) formats.add(fmt);
          const h = (st.sha1 || st.md5 || "").toLowerCase();
          if (fmt && h) hashes.set(fmt, { hash: h, size: st.file_size ?? 0 });
        }
      }
      prevMap.set(key, { formats, hashes });
    }
  }

  const nowIso = new Date().toISOString();
  const records: FileHistoryRecord[] = [];
  for (const b of currBundles) {
    for (const sp of b.subproducts ?? []) {
      const key = `${b.gamekey}::${sp.machine_name}`.toLowerCase();
      const prev = prevMap.get(key);
      if (!prev) continue;
      for (const dl of sp.downloads ?? []) {
        for (const st of dl.download_struct ?? []) {
          const fmt = (st.name || dl.platform || "").trim().toUpperCase();
          if (!fmt) continue;
          const h = (st.sha1 || st.md5 || "").toLowerCase();
          if (!prev.formats.has(fmt)) {
            records.push({
              gamekey: b.gamekey,
              machineName: sp.machine_name,
              itemName: sp.human_name || sp.machine_name,
              bundleTitle: b.product?.human_name || b.gamekey,
              eventType: "format_upgrade",
              oldFormat: [...prev.formats].sort().join(","),
              newFormat: fmt,
              newHash: h || undefined,
              newSize: st.file_size,
              recordedAt: nowIso,
            });
          } else if (h) {
            const oldInfo = prev.hashes.get(fmt);
            if (oldInfo && oldInfo.hash && oldInfo.hash !== h) {
              records.push({
                gamekey: b.gamekey,
                machineName: sp.machine_name,
                itemName: sp.human_name || sp.machine_name,
                bundleTitle: b.product?.human_name || b.gamekey,
                eventType: "hash_revision",
                oldFormat: fmt,
                newFormat: fmt,
                oldHash: oldInfo.hash,
                newHash: h,
                oldSize: oldInfo.size,
                newSize: st.file_size,
                recordedAt: nowIso,
              });
            }
          }
        }
      }
    }
  }
  return records;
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

  // Always evaluate `--check-auth` BEFORE `doctor` / `choices` so `--check-auth` works reliably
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
            const bExp = refreshed.expiry;
            const bExpired = Boolean(
              bExp?.hasExpiredAuthCookie && !bExp.earliestAuthExpiresAt,
            );
            const bExpAt = bExpired
              ? undefined
              : (bExp?.earliestAuthExpiresAt ?? bExp?.earliestExpiresAt);
            const bSoon = Boolean(
              bExpAt && bExpAt.getTime() - Date.now() < 48 * 3600_000,
            );
            await maybeSendCookieAlert(bExpired, bSoon, bExpAt);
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
          console.error(
            `[Watch] Cycle #${cycle} authentication error: ${err.message} (will retry on next cycle after cookies are refreshed)`,
          );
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
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[Watch] Cycle #${cycle} failed: ${msg}`);
        }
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
  const startedAtIso = new Date().toISOString();
  const startedPerfMs = performance.now();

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
  // Avoid creating <downloadFolder>/humblebundle.log on disk under `--dry-run` unless `--log-file` was explicitly requested
  const resolvedLogFile = options.logFile
    ? resolve(options.logFile)
    : options.dryRun
    ? undefined
    : resolve(options.downloadFolder, logFileName);

  const progress = new MultiBarWrapper({
    verbose: Boolean(options.verbose),
    logFilePath: resolvedLogFile,
    quietTerminal: Boolean(options.json || isMachineReadableFieldOutput),
  });
  // Forward progress.log() to EventSink (e.g. serve --ui SSE live stream) when subscribed
  if (!(sink instanceof NullEventSink)) {
    const origLog = progress.log.bind(progress);
    progress.log = (...msgs: unknown[]) => {
      origLog(...msgs);
      const text = msgs
        .map((m) => (typeof m === "string" ? m : String(m)))
        .join(" ");
      sink.emit({ type: "log", level: "info", message: text });
    };
  }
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
  setWebStateStore(stateStore);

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
  const deferredWatchFailedEntries: FailedDownload[] = [];
  const attemptedFailedKeys = new Set<string>();
  let commandForcedExitCode: number | undefined;
  let mediaMutatedCount = 0;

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
      await runCleanupTrashCommand(options, totals, progress, stateStore);
    } else if (command === COMMANDS.restoreTrash) {
      const res = await runRestoreTrashCommand(options, progress, stateStore);
      printedJson = res.printedJson;
    } else if (command === COMMANDS.duplicates) {
      const res = await runDuplicatesCommand(checksums, options, progress);
      printedJson = res.printedJson;
    } else if (command === COMMANDS.history) {
      const res = runHistoryCommand(options, progress, stateStore);
      printedJson = res.printedJson;
    } else if (
      command === COMMANDS.search &&
      !options.update &&
      !options.forceUpdate &&
      !options.diff &&
      stateStore &&
      stateStore.countBundles() > 0 &&
      (options._?.slice(1).map(String).join(" ") || options.filter || "")
        .trim()
    ) {
      // Sub-millisecond SQLite FTS5 fast path: skips deserializing 1,000+ bundle JSON blobs
      progress.stop();
      const query = (options._?.slice(1).map(String).join(" ") ||
        options.filter || "").trim();
      const ftsRes = stateStore.searchAll(query, {
        ...options,
        filter: undefined,
        limit: options.limit ?? 200,
      });
      printSqliteSearchResults(ftsRes, query, Boolean(options.json));
      printedJson = Boolean(options.json);
    } else if (command === COMMANDS.checksums) {
      await runChecksumsCommand(
        options,
        checksums,
        queues,
        totals,
        progress,
        signal,
        workerPool,
        stateStore,
      );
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
        const troves = await getAllTroves(options, stateStore);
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
        if (
          command !== COMMANDS.unclaimed &&
          command !== COMMANDS.search &&
          command !== COMMANDS.upgrades
        ) {
          if (
            command === COMMANDS.ebooks ||
            command === COMMANDS.cleanupEbooks ||
            command === COMMANDS.calibreImport ||
            command === COMMANDS.cbr2cbz ||
            command === COMMANDS.optimizeCbz ||
            command === COMMANDS.optimizePdf ||
            command === COMMANDS.enrich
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
              deferredWatchFailedEntries.push(f);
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
        if (options.dbSnapshot) {
          if (options.dryRun) {
            progress.log(
              `[Dry Run] Would export portable SQLite snapshot to ${
                resolve(options.dbSnapshot)
              }`,
            );
          } else if (stateStore) {
            const dest = await stateStore.exportSnapshot(options.dbSnapshot);
            progress.log(`Exported portable SQLite snapshot to ${dest}`);
          } else {
            progress.log(
              "Warning: Cannot export --db-snapshot because library.db is not initialized.",
            );
          }
        }
        const extraFormats = [
          options.opds ? "opds.xml" : "",
          options.html ? "catalog.html" : "",
        ].filter(Boolean);
        const extraLabel = extraFormats.length > 0
          ? `, ${extraFormats.join(", ")}`
          : "";
        if (options.dryRun) {
          progress.log(
            `[Dry Run] Would export ${filteredBundles.length} items to catalog.json, catalog.csv${extraLabel} in ${options.downloadFolder}`,
          );
        } else {
          await exportCatalog(filteredBundles, options.downloadFolder, {
            opds: Boolean(options.opds),
            html: Boolean(options.html),
          });
          progress.log(
            `Exported ${filteredBundles.length} items to catalog.json, catalog.csv${extraLabel} in ${options.downloadFolder}`,
          );
        }
      } else if (command === COMMANDS.serve) {
        return await runServeCommand({
          filteredBundles,
          options,
          totals,
          progress,
          signal,
          stateStore,
          clearActiveStateStore: () => {
            activeState.stateStore = undefined;
          },
          runCycleFn: (
            jobOptions,
            mappedCmd,
            mappedBehavior,
            combinedSignal,
            eventSink,
          ) =>
            runCycle(
              jobOptions,
              mappedCmd,
              mappedBehavior,
              combinedSignal,
              activeState,
              1,
              eventSink,
            ),
        });
      } else if (command === COMMANDS.sidecars) {
        await runSidecarsCommand(
          allBundles,
          filteredBundles,
          checksums,
          queues,
          totals,
          options,
          progress,
          signal,
          stateStore,
        );
      } else if (command === COMMANDS.calibreImport) {
        const res = await runCalibreImportCommand(
          filteredBundles,
          checksums,
          totals,
          options,
          progress,
          signal,
        );
        printedJson = res.printedJson;
      } else if (command === COMMANDS.cbr2cbz) {
        const res = await runCbr2CbzCommand(
          filteredBundles,
          checksums,
          totals,
          options,
          progress,
          signal,
        );
        printedJson = res.printedJson;
        mediaMutatedCount += res.converted;
      } else if (command === COMMANDS.auditMedia) {
        const res = await runAuditMediaCommand(
          filteredBundles,
          options,
          progress,
          signal,
        );
        printedJson = res.printedJson;
        if (res.issueCount > 0) {
          commandForcedExitCode = EXIT_CODES.PARTIAL_FAILURE;
        }
      } else if (command === COMMANDS.optimizeCbz) {
        const res = await runOptimizeCbzCommand(
          filteredBundles,
          checksums,
          totals,
          options,
          progress,
          signal,
          stateStore,
        );
        printedJson = res.printedJson;
        mediaMutatedCount += res.optimized;
      } else if (command === COMMANDS.optimizePdf) {
        const res = await runOptimizePdfCommand(
          filteredBundles,
          checksums,
          totals,
          options,
          progress,
          signal,
          stateStore,
        );
        printedJson = res.printedJson;
        mediaMutatedCount += res.optimized;
      } else if (command === COMMANDS.enrich) {
        const res = await runEnrichCommand(
          filteredBundles,
          stateStore,
          totals,
          options,
          progress,
          signal,
        );
        printedJson = res.printedJson;
      } else if (command === COMMANDS.mirror) {
        const destDir = options._?.[1]?.toString()?.trim();
        if (!destDir) {
          progress.stop();
          const msg =
            "Please specify a destination directory for mirror (e.g. `mirror /mnt/backup -d ./books`).";
          if (options.json) {
            writeRawStdout(`${JSON.stringify({ error: msg }, null, 2)}\n`);
          } else {
            console.error(red(`Error: ${msg}`));
          }
          return EXIT_CODES.CLI_ERROR;
        }
        const res = await runMirrorCommand(
          filteredBundles,
          checksums,
          stateStore,
          destDir,
          totals,
          options,
          progress,
          signal,
        );
        printedJson = res.printedJson;
      } else if (command === COMMANDS.upgrades) {
        const res = runUpgradesCommand(
          allBundles,
          stateStore,
          options,
          progress,
        );
        printedJson = res.printedJson;
      } else if (command === COMMANDS.stats) {
        progress.stop();
        if (!printedDiffJson) {
          await printLibraryStats(
            filteredBundles,
            checksums,
            options.downloadFolder,
            totals.bundles,
            Boolean(options.json),
            options,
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
          // Use sub-ms SQLite FTS5 index when querying a populated library.db
          if (
            query.trim() &&
            stateStore &&
            stateStore.countBundles() > 0 &&
            !options.update &&
            !options.forceUpdate
          ) {
            const ftsRes = stateStore.searchAll(query, {
              ...options,
              filter: undefined,
              limit: options.limit ?? 200,
            });
            printSqliteSearchResults(ftsRes, query, Boolean(options.json));
          } else {
            printSearchResults(
              allBundles,
              query,
              Boolean(options.json),
              options,
            );
          }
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
        // USB / filesystem portability pre-flight check before starting downloads
        if (!options.dryRun && filteredBundles.length > 0) {
          const fsCaps = await inspectFilesystemCapabilities(
            options.downloadFolder,
            filteredBundles,
            Boolean(options.linkDuplicates),
          );
          for (const w of fsCaps.warnings) {
            progress.log(`Warning: ${w}`);
          }
        }
        // Record cross-sync format upgrades / hash revisions in SQLite file_history
        if (
          stateStore &&
          !options.dryRun &&
          previousBundlesForDiff.length > 0 &&
          allBundles.length > 0
        ) {
          const revRecords = detectFileRevisionHistory(
            previousBundlesForDiff,
            allBundles,
          );
          if (revRecords.length > 0) {
            try {
              stateStore.recordFileHistory(revRecords);
            } catch {
              // Non-fatal
            }
          }
        }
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
      if (options.readingList) {
        const lists = await writeReadingListsCbl(
          filteredBundles,
          options,
          progress,
        );
        if (lists.length > 0) {
          progress.log(
            `${
              options.dryRun ? "[Dry Run] Would generate" : "Generated"
            } ${lists.length} .cbl comic reading list(s)`,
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
          stateStore,
        );
      }
      if (
        options.calibreAutoadd &&
        !options.dryRun &&
        !behavior.cleanupOnly &&
        filteredBundles.length > 0
      ) {
        await importToCalibre(
          filteredBundles,
          checksums,
          options,
          progress,
          signal,
          { silentJson: true },
        ).catch(() => {});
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
      } else if (
        currentFailed.length > 0 || deferredWatchFailedEntries.length > 0
      ) {
        const mergedMap = new Map<string, FailedDownload>();
        for (const f of deferredWatchFailedEntries) {
          mergedMap.set(getFailedEntryMatchKey(f), f);
        }
        for (const f of currentFailed) {
          mergedMap.set(getFailedEntryMatchKey(f), f);
        }
        stateStore.saveFailedDownloads([...mergedMap.values()]);
      } else if (!subsetFilterActive && (totals.skippedDownloads ?? 0) === 0) {
        stateStore.clearFailedDownloads();
      }
    }

    // Targeted UPDATE for local_path links in SQLite items table (ONLY for items actually present on disk,
    // excluding failed/skipped items and cleanup-only runs).
    if (
      stateStore &&
      !options.dryRun &&
      !behavior.readOnly &&
      !behavior.cleanupOnly &&
      filteredBundles.length > 0 &&
      !subsetFilterActive
    ) {
      const failedKeySet = new Set(
        (totals.failedDownloads ?? []).map((f) => getFailedEntryMatchKey(f)),
      );
      const candidates = filteredBundles.filter((d) =>
        !failedKeySet.has(getFailedEntryMatchKey(d))
      );
      const statMap = await statFilesBatched(candidates.map((d) => d.filePath));
      const presentOnDisk = candidates.filter((d) => {
        const st = statMap.get(d.filePath);
        return Boolean(st?.isFile && st.size > 0);
      });
      if (presentOnDisk.length > 0) {
        stateStore.updateItemLocalPaths(presentOnDisk);
      }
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
        (totals.movedFiles ?? 0) > 0 ||
        mediaMutatedCount > 0 ||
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

    const exitCode = commandForcedExitCode ??
      ((totals.failedDownloads?.length ?? 0) > 0
        ? EXIT_CODES.PARTIAL_FAILURE
        : EXIT_CODES.OK);

    // Persist completed run summary into SQLite `run_history`
    if (
      stateStore &&
      !options.dryRun &&
      command !== COMMANDS.history &&
      (!behavior.readOnly ||
        command === COMMANDS.verify ||
        command === COMMANDS.repair ||
        command === COMMANDS.sidecars ||
        command === COMMANDS.calibreImport ||
        command === COMMANDS.cbr2cbz ||
        command === COMMANDS.auditMedia ||
        command === COMMANDS.optimizeCbz ||
        command === COMMANDS.optimizePdf ||
        command === COMMANDS.enrich ||
        command === COMMANDS.mirror ||
        command === COMMANDS.checksums)
    ) {
      try {
        stateStore.recordRunHistory({
          command,
          startedAt: startedAtIso,
          finishedAt: new Date().toISOString(),
          durationMs: Math.round(performance.now() - startedPerfMs),
          exitCode,
          bundles: totals.bundles,
          downloaded: totals.doneDownloads,
          downloadedBytes: totals.downloadedBytes ?? 0,
          failed: totals.failedDownloads?.length ?? 0,
          summaryJson: JSON.stringify({
            downloads: totals.downloads,
            movedFiles: totals.movedFiles ?? 0,
            linkedFiles: totals.linkedFiles ?? 0,
            removedFiles: totals.removedFiles,
            hashErrors: totals.hashErrors,
          }),
        });
      } catch {
        // Non-fatal
      }
    }

    sink.emit({ type: "cycle:complete", command, totals, exitCode });
    return exitCode;
  } finally {
    setWebStateStore(undefined);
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
    if (err instanceof CliOptionError) {
      console.error(red(`Error: ${err.message}`));
      if (err.showUsage) usage();
      Deno.exit(err.exitCode);
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.error(msg);
    Deno.exit(
      err instanceof AuthError
        ? EXIT_CODES.AUTH_ERROR
        : EXIT_CODES.PARTIAL_FAILURE,
    );
  });
}
