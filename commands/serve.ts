import { resolve } from "@std/path";
import { readCookiesFromBrowser } from "../utils/browserCookies.ts";
import { COMMAND_SCHEMA, COMMANDS, EXIT_CODES } from "../utils/constants.ts";
import { CallbackEventSink, EventSink } from "../utils/events.ts";
import { parseCookieInput } from "../utils/generic.ts";
import { serveOpdsCatalog, UiJobAction } from "../utils/opdsServer.ts";
import { filterBundles } from "../utils/orders.ts";
import { MultiBarWrapper } from "../utils/progressWrapper.ts";
import {
  LibraryStateStore,
  openLibraryStateStore,
  RunHistoryRecord,
} from "../utils/sqliteCatalog.ts";
import { DownloadInfo, Options, Totals } from "../types/general.ts";

export interface ServeCommandDeps {
  filteredBundles: DownloadInfo[];
  options: Options;
  totals: Totals;
  progress: MultiBarWrapper;
  signal: AbortSignal;
  stateStore?: LibraryStateStore;
  clearActiveStateStore: () => void;
  runCycleFn: (
    jobOptions: Options,
    mappedCmd: string,
    mappedBehavior: (typeof COMMAND_SCHEMA)[string],
    combinedSignal: AbortSignal,
    sink: EventSink,
  ) => Promise<number>;
}

/**
 * Runs the built-in OPDS 1.2 + Web Control UI HTTP server (`serve` command) with:
 * - Live SQLite `run_history` queries,
 * - Dynamic catalog/allowlist refresh after UI jobs finish,
 * - Clean SIGINT/SIGTERM abort of any active UI job,
 * - Single authoritative `cycle:complete` SSE event emitted by `runCycle`.
 */
export async function runServeCommand(deps: ServeCommandDeps): Promise<number> {
  const {
    filteredBundles,
    options,
    progress,
    signal,
    stateStore,
    clearActiveStateStore,
    runCycleFn,
  } = deps;

  progress.stop();
  // Close read store before serving so UI-triggered jobs can acquire write lock cleanly
  stateStore?.close();
  clearActiveStateStore();

  const eventSink = new CallbackEventSink();
  let activeJobCtrl: AbortController | undefined;
  let activeJobAction: UiJobAction | undefined;
  let activeJobPromise: Promise<void> | undefined;
  let refreshHandlerCatalog:
    | ((items: DownloadInfo[]) => Promise<void>)
    | undefined;

  // Propagate parent SIGINT/SIGTERM directly into any in-flight UI job
  const onParentAbort = () => {
    activeJobCtrl?.abort(
      signal.reason ?? new DOMException("Aborted", "AbortError"),
    );
  };
  signal.addEventListener("abort", onParentAbort, { once: true });

  const refreshLiveCatalogFromDb = async () => {
    if (!refreshHandlerCatalog || !options.downloadFolder) return;
    let store: LibraryStateStore | undefined;
    try {
      store = await openLibraryStateStore(options.downloadFolder, {
        skipMigration: true,
      });
      const bundles = store.loadBundles();
      const dummyTotals: Totals = {
        bundles: bundles.length,
        checksums: 0,
        checksumsLoaded: 0,
        hashErrors: 0,
        preFilteredDownloads: 0,
        filteredDownloads: 0,
        removedFiles: 0,
        removedChecksums: 0,
        downloads: 0,
        doneDownloads: 0,
      };
      const silentProgress = {
        log: () => {},
        debug: () => {},
      } as unknown as MultiBarWrapper;
      const nextItems = filterBundles(
        bundles,
        options,
        dummyTotals,
        silentProgress,
      );
      await refreshHandlerCatalog(nextItems);
    } catch {
      // Ignore refresh error if DB temporarily locked
    } finally {
      store?.close();
    }
  };

  let cachedHistory: RunHistoryRecord[] = [];
  const reloadHistoryFromDb = async () => {
    if (!options.downloadFolder) return;
    let store: LibraryStateStore | undefined;
    try {
      store = await openLibraryStateStore(options.downloadFolder, {
        skipMigration: true,
      });
      cachedHistory = store.loadRunHistory(20);
    } catch {
      // Ignore if DB unavailable
    } finally {
      store?.close();
    }
  };
  await reloadHistoryFromDb();

  const startUiJob = (
    action: UiJobAction,
  ): Promise<{ ok: boolean; message: string }> => {
    if (activeJobCtrl && !activeJobCtrl.signal.aborted) {
      return Promise.resolve({
        ok: false,
        message: `Job "${activeJobAction}" is already running`,
      });
    }
    // Preserve user's configured platform scope on UI "Sync" (use `all`, never hardcoded `ebooks`
    // which would cause `clean()` to delete audio/video/game items in a multi-platform library!)
    const mappedCmd = action === "sync" ? COMMANDS.all : action;
    const mappedBehavior = COMMAND_SCHEMA[mappedCmd] ?? { description: "" };
    const jobCtrl = new AbortController();
    const combinedSignal = AbortSignal.any([signal, jobCtrl.signal]);
    activeJobCtrl = jobCtrl;
    activeJobAction = action;

    const runJob = async () => {
      let jobOptions = { ...options, command: mappedCmd };
      let refreshedCookie = false;
      try {
        const uiCookie = await Deno.readTextFile(
          resolve(options.downloadFolder, "cookie.txt"),
        );
        const header = parseCookieInput(uiCookie);
        if (header) {
          jobOptions = { ...jobOptions, authToken: header };
          refreshedCookie = true;
        }
      } catch {
        // No UI-uploaded cookie.txt in downloadFolder
      }
      if (!refreshedCookie && options.cookiesFromBrowser) {
        try {
          const browserRes = await readCookiesFromBrowser(
            options.cookiesFromBrowser,
          );
          if (browserRes.cookieHeader) {
            jobOptions = { ...jobOptions, authToken: browserRes.cookieHeader };
          }
        } catch {
          // Keep existing token if browser cookies unreadable
        }
      }
      if (action === "sync") {
        jobOptions = { ...jobOptions, update: true };
      }
      try {
        await runCycleFn(
          jobOptions,
          mappedCmd,
          mappedBehavior,
          combinedSignal,
          eventSink,
        );
      } catch (err) {
        eventSink.emit({
          type: "log",
          level: "error",
          message: `Job ${action} failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        });
        eventSink.emit({
          type: "cycle:complete",
          command: mappedCmd,
          totals: {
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
          },
          exitCode: EXIT_CODES.PARTIAL_FAILURE,
        });
      } finally {
        if (activeJobCtrl === jobCtrl) {
          activeJobCtrl = undefined;
          activeJobAction = undefined;
        }
        if (!signal.aborted) {
          await reloadHistoryFromDb();
          await refreshLiveCatalogFromDb();
        }
      }
    };

    activeJobPromise = runJob();
    return Promise.resolve({
      ok: true,
      message: `Started ${action} job`,
    });
  };

  try {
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
        getRunHistory: () => cachedHistory,
        onRegisterRefresh: (fn) => {
          refreshHandlerCatalog = fn;
        },
      },
    );
  } finally {
    signal.removeEventListener("abort", onParentAbort);
    activeJobCtrl?.abort(new Error("Server shutting down"));
    if (activeJobPromise) {
      await Promise.race([
        activeJobPromise.catch(() => {}),
        new Promise<void>((r) => setTimeout(r, 1500)),
      ]);
    }
  }
  return EXIT_CODES.OK;
}
