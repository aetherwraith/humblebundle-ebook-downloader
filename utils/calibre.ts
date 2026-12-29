import { DatabaseSync } from "node:sqlite";
import { basename, extname, resolve } from "@std/path";
import { cyan, green, yellow } from "@std/fmt/colors";
import { normalizeCanonicalTitle } from "./canonicalDedup.ts";
import { COVER_EXTENSIONS, getChecksumCacheKey } from "./checksums.ts";
import { ensureDirCached, renameWithWindowsRetry } from "./fsStore.ts";
import { statFilesBatched } from "./fsWalk.ts";
import { replaceFileExtension, stripFileExtension } from "./generic.ts";
import {
  MultiBarWrapper,
  progressDebug,
  progressLog,
  writeRawStdout,
} from "./progressWrapper.ts";
import { unwrapChecksumsMap } from "./sqliteCatalog.ts";
import { Checksums } from "../types/bundle.ts";
import { DownloadInfo, Options } from "../types/general.ts";

const CALIBRE_IMPORTABLE_EXT_RE =
  /\.(epub|pdf|mobi|prc|azw3|cbz|cbr|cb7|cbt|cba)$/i;
const CALIBRE_BATCH_SIZE = 50;
const utf8Decoder = new TextDecoder();

export interface CalibreBookRecord {
  id: number;
  title: string;
  normalizedTitle: string;
  humbleIds: string[];
  isbns: string[];
  formats: string[];
  fileNames: string[];
}

export interface CalibreLibraryIndex {
  libraryDir: string;
  dbPath: string;
  totalBooks: number;
  byHumbleId: Map<string, CalibreBookRecord>;
  byIsbn: Map<string, CalibreBookRecord>;
  byTitle: Map<string, CalibreBookRecord[]>;
  byStem: Map<string, CalibreBookRecord[]>;
}

export function isCalibreContentServerUrl(target?: string): boolean {
  return Boolean(target && /^https?:\/\//i.test(target.trim()));
}

/**
 * Normalizes a book/comic title for fuzzy cross-library matching against Calibre's `metadata.db`,
 * preserving tech tokens like `C#`, `C++`, and `.NET` via `normalizeCanonicalTitle`.
 */
export function normalizeBookTitle(raw: string): string {
  const withoutExt = raw.replace(
    /\.(hd\.pdf|hq\.pdf|epub|pdf|cbz|cbr|cb7|cbt|cba|mobi|azw3)$/i,
    "",
  );
  return normalizeCanonicalTitle(withoutExt);
}

/**
 * Builds the product-unique Humble identifier used in OPF `<dc:identifier opf:scheme="HUMBLE">`
 * and Calibre `identifiers` (`humble:<gameKey>:<machineName>`).
 */
export function getUniqueHumbleCalibreId(item: DownloadInfo): string {
  if (item.gameKey && item.machineName) {
    return `${item.gameKey}:${item.machineName}`.toLowerCase();
  }
  return (item.machineName || item.gameKey || item.fileName).trim()
    .toLowerCase();
}

/**
 * Reads Calibre's `metadata.db` strictly read-only via built-in `node:sqlite`
 * (zero locks or writes to Calibre's library) and indexes books by `HUMBLE` identifier,
 * normalized title, and stored filename stem.
 */
export function readCalibreLibrary(
  calibreDirOrDbPath: string,
): CalibreLibraryIndex {
  const resolvedInput = resolve(calibreDirOrDbPath);
  const dbPath = resolvedInput.toLowerCase().endsWith("metadata.db")
    ? resolvedInput
    : resolve(resolvedInput, "metadata.db");
  const libraryDir = resolvedInput.toLowerCase().endsWith("metadata.db")
    ? resolve(resolvedInput, "..")
    : resolvedInput;

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");

    const bookRows = db.prepare("SELECT id, title FROM books").all() as Array<{
      id: number;
      title: string;
    }>;

    const byId = new Map<number, CalibreBookRecord>();
    for (const r of bookRows) {
      byId.set(r.id, {
        id: r.id,
        title: r.title ?? "",
        normalizedTitle: normalizeBookTitle(r.title ?? ""),
        humbleIds: [],
        isbns: [],
        formats: [],
        fileNames: [],
      });
    }

    // Optional `identifiers` table (present in all standard Calibre libraries)
    try {
      const idRows = db.prepare(
        "SELECT book, type, val FROM identifiers",
      ).all() as Array<{ book: number; type: string; val: string }>;
      for (const r of idRows) {
        const rec = byId.get(r.book);
        if (!rec || !r.val) continue;
        const t = (r.type ?? "").toLowerCase();
        if (t === "humble") {
          rec.humbleIds.push(r.val.trim().toLowerCase());
        } else if (t === "isbn") {
          rec.isbns.push(r.val.replace(/[^0-9Xx]/g, "").toLowerCase());
        }
      }
    } catch {
      // Table may not exist in minimal test fixtures
    }

    // Optional `data` table (stores format + filename stems inside Calibre)
    try {
      const dataRows = db.prepare(
        "SELECT book, format, name FROM data",
      ).all() as Array<{ book: number; format: string; name: string }>;
      for (const r of dataRows) {
        const rec = byId.get(r.book);
        if (!rec) continue;
        if (r.format) rec.formats.push(r.format.toLowerCase());
        if (r.name) rec.fileNames.push(normalizeBookTitle(r.name));
      }
    } catch {
      // Table may not exist in minimal test fixtures
    }

    const byHumbleId = new Map<string, CalibreBookRecord>();
    const byIsbn = new Map<string, CalibreBookRecord>();
    const byTitle = new Map<string, CalibreBookRecord[]>();
    const byStem = new Map<string, CalibreBookRecord[]>();

    for (const rec of byId.values()) {
      for (const hid of rec.humbleIds) {
        byHumbleId.set(hid, rec);
      }
      for (const isbn of rec.isbns) {
        if (isbn) byIsbn.set(isbn, rec);
      }
      if (rec.normalizedTitle) {
        const list = byTitle.get(rec.normalizedTitle) ?? [];
        list.push(rec);
        byTitle.set(rec.normalizedTitle, list);
      }
      for (const stem of rec.fileNames) {
        if (!stem) continue;
        const list = byStem.get(stem) ?? [];
        list.push(rec);
        byStem.set(stem, list);
      }
    }

    return {
      libraryDir,
      dbPath,
      totalBooks: byId.size,
      byHumbleId,
      byIsbn,
      byTitle,
      byStem,
    };
  } finally {
    db.close();
  }
}

/**
 * Finds a matching `CalibreBookRecord` for a Humble `DownloadInfo` item.
 * Matches by product-unique `${gameKey}:${machineName}`, `machineName`, or `fileName`
 * (NEVER bare `gameKey`, which collides across all items in the same bundle!),
 * then falls back to normalized canonical title and stored filename stem.
 */
export function findCalibreBook(
  item: DownloadInfo,
  calibre: CalibreLibraryIndex,
): CalibreBookRecord | undefined {
  const uniqueId = getUniqueHumbleCalibreId(item);
  if (uniqueId) {
    const hit = calibre.byHumbleId.get(uniqueId);
    if (hit) return hit;
  }
  const machineId = item.machineName?.trim().toLowerCase();
  if (machineId && machineId !== item.gameKey?.trim().toLowerCase()) {
    const hit = calibre.byHumbleId.get(machineId);
    if (hit) return hit;
  }
  const fileId = item.fileName?.trim().toLowerCase();
  if (fileId) {
    const hit = calibre.byHumbleId.get(fileId);
    if (hit) return hit;
  }
  const normName = normalizeBookTitle(item.name || "");
  if (normName) {
    const hits = calibre.byTitle.get(normName);
    if (hits && hits.length > 0) return hits[0];
  }
  const normStem = normalizeBookTitle(stripFileExtension(item.fileName || ""));
  if (normStem) {
    const stemHits = calibre.byStem.get(normStem) ??
      calibre.byTitle.get(normStem);
    if (stemHits && stemHits.length > 0) return stemHits[0];
  }
  return undefined;
}

/**
 * Checks whether a Humble `DownloadInfo` item is already present in a Calibre library.
 */
export function isItemInCalibre(
  item: DownloadInfo,
  calibre: CalibreLibraryIndex,
): boolean {
  return Boolean(findCalibreBook(item, calibre));
}

export interface CalibreDiffReport {
  calibreLibraryDir: string;
  calibreTotalBooks: number;
  matchedItems: number;
  inCalibreCount: number;
  missingFromCalibreCount: number;
  coveragePct: number;
  missingItems: DownloadInfo[];
  bundlesMissingItems: Map<string, number>;
}

/**
 * Computes which filtered Humble items are present vs missing in a Calibre library.
 */
export function diffAgainstCalibre(
  items: DownloadInfo[],
  calibre: CalibreLibraryIndex,
): CalibreDiffReport {
  const missingItems: DownloadInfo[] = [];
  const bundlesMissingItems = new Map<string, number>();
  let inCalibreCount = 0;

  for (const item of items) {
    if (isItemInCalibre(item, calibre)) {
      inCalibreCount++;
    } else {
      missingItems.push(item);
      bundlesMissingItems.set(
        item.gameKey,
        (bundlesMissingItems.get(item.gameKey) ?? 0) + 1,
      );
    }
  }

  const coveragePct = items.length > 0
    ? Math.round((inCalibreCount / items.length) * 1000) / 10
    : 100;

  return {
    calibreLibraryDir: calibre.libraryDir,
    calibreTotalBooks: calibre.totalBooks,
    matchedItems: items.length,
    inCalibreCount,
    missingFromCalibreCount: missingItems.length,
    coveragePct,
    missingItems,
    bundlesMissingItems,
  };
}

function getCalibreImportFingerprint(
  entry: Checksums | undefined,
  stat: Deno.FileInfo,
): string {
  const hashPart = entry?.sha1 || entry?.md5 || entry?.originalApiHash || "";
  return `${hashPart}:${stat.size}:${stat.mtime?.getTime() ?? 0}`;
}

export interface CalibreImportResult {
  mode: "calibredb" | "autoadd";
  target: string;
  scanned: number;
  imported: number;
  formatsAdded: number;
  metadataSynced: number;
  skippedAlreadyImported: number;
  skippedInCalibre: number;
  skippedMissingOnDisk: number;
  failed: number;
  dryRun: boolean;
}

function buildCalibreAuthArgs(options: Options): string[] {
  const args: string[] = [];
  if (options.calibreUser) {
    args.push("--username", options.calibreUser);
  }
  if (options.calibrePassword) {
    args.push("--password", options.calibrePassword);
  }
  return args;
}

async function runCalibreDb(
  args: string[],
  signal?: AbortSignal,
): Promise<{ success: boolean; code: number; stdout: string; stderr: string }> {
  const cmd = new Deno.Command("calibredb", {
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    signal,
  });
  const out = await cmd.output();
  return {
    success: out.success,
    code: out.code,
    stdout: utf8Decoder.decode(out.stdout),
    stderr: utf8Decoder.decode(out.stderr),
  };
}

function parseAddedBookIds(stdout: string): number[] {
  const m = stdout.match(/Added book ids:\s*([0-9,\s]+)/i);
  if (!m?.[1]) return [];
  return m[1]
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
}

async function fileExistsNonEmpty(p: string): Promise<boolean> {
  try {
    const st = await Deno.stat(p);
    return st.isFile && st.size > 0;
  } catch {
    return false;
  }
}

async function syncBookMetadataWithOpf(
  target: string,
  bookId: number,
  item: DownloadInfo,
  authArgs: string[],
  signal?: AbortSignal,
): Promise<boolean> {
  const opfPath = resolve(replaceFileExtension(item.filePath, ".opf"));
  if (await fileExistsNonEmpty(opfPath)) {
    const res = await runCalibreDb(
      [
        "set_metadata",
        "--with-library",
        target,
        ...authArgs,
        String(bookId),
        opfPath,
      ],
      signal,
    );
    return res.success;
  }
  const fields: string[] = [];
  const uniqueId = getUniqueHumbleCalibreId(item);
  if (uniqueId) fields.push("-f", `identifiers:humble:${uniqueId}`);
  if (item.bundle) {
    fields.push("-f", `tags:${item.bundle.replaceAll(",", " ")}`);
  }
  if (item.publisher) fields.push("-f", `publisher:${item.publisher}`);
  if (fields.length === 0) return false;
  const res = await runCalibreDb(
    [
      "set_metadata",
      "--with-library",
      target,
      ...authArgs,
      ...fields,
      String(bookId),
    ],
    signal,
  );
  return res.success;
}

/**
 * Incrementally imports newly downloaded or updated ebook/comic files into Calibre:
 * - `--calibre-autoadd <dir>`: copies (never hardlinks, since Calibre deletes auto-added files!)
 *   new files + accompanying `.opf`/cover sidecars with collision-safe basenames.
 * - `--calibre <libDir|http://host:8080/#lib>`: batches `calibredb add` (50/batch with single-item
 *   fallback), merges missing formats onto existing books via `calibredb add_format` when
 *   `--calibre-add-formats` is enabled, and pushes `.opf`/identifier metadata when
 *   `--calibre-sync-metadata` is enabled.
 */
export async function importToCalibre(
  items: DownloadInfo[],
  checksums: Record<string, Checksums>,
  options: Options,
  progress?: MultiBarWrapper,
  signal?: AbortSignal,
  extraOpts?: { silentJson?: boolean },
): Promise<CalibreImportResult> {
  const autoAddDir = options.calibreAutoadd?.trim();
  const calibreLibTarget = options.calibre?.trim();
  if (!autoAddDir && !calibreLibTarget) {
    throw new Error(
      "Specify either --calibre <libraryDir|serverUrl> or --calibre-autoadd <autoAddDir>.",
    );
  }

  const mode: "calibredb" | "autoadd" = autoAddDir ? "autoadd" : "calibredb";
  const isRemoteServer = !autoAddDir &&
    isCalibreContentServerUrl(calibreLibTarget);
  const target = autoAddDir
    ? resolve(autoAddDir)
    : isRemoteServer
    ? calibreLibTarget!
    : resolve(calibreLibTarget!);
  const dryRun = Boolean(options.dryRun);
  const rawChecksums = unwrapChecksumsMap(checksums);
  const authArgs = buildCalibreAuthArgs(options);

  // Local Calibre library: read metadata.db strictly read-only to detect existing books & format gaps
  let calibreIndex: CalibreLibraryIndex | undefined;
  if (calibreLibTarget && !isRemoteServer) {
    try {
      calibreIndex = readCalibreLibrary(calibreLibTarget);
    } catch (err) {
      progressDebug(
        progress,
        `Could not read Calibre metadata.db at ${calibreLibTarget} (${
          err instanceof Error ? err.message : String(err)
        }); proceeding using library.db import tracking only.`,
      );
    }
  }

  const eligible = items.filter((d) =>
    CALIBRE_IMPORTABLE_EXT_RE.test(d.fileName)
  );
  const statMap = await statFilesBatched(eligible.map((d) => d.filePath));

  let imported = 0;
  let formatsAdded = 0;
  let metadataSynced = 0;
  let skippedAlreadyImported = 0;
  let skippedInCalibre = 0;
  let skippedMissingOnDisk = 0;
  let failed = 0;

  if (mode === "autoadd" && !dryRun) {
    await ensureDirCached(target);
  }

  interface QueuedImport {
    item: DownloadInfo;
    st: Deno.FileInfo;
    cacheKey: string;
    entry: Checksums | undefined;
    fp: string;
  }

  const toAddBatch: QueuedImport[] = [];
  const usedAutoAddNames = new Set<string>();

  for (const item of eligible) {
    if (signal?.aborted) break;
    const st = statMap.get(item.filePath);
    if (!st || !st.isFile || st.size === 0) {
      skippedMissingOnDisk++;
      continue;
    }

    const cacheKey = getChecksumCacheKey(
      item.filePath,
      item.fileName,
      options.downloadFolder,
    );
    const entry = rawChecksums[cacheKey];
    const fp = getCalibreImportFingerprint(entry, st);

    if (
      !options.overwrite && entry?.calibreImportedAt &&
      entry.calibreImportedHash === fp
    ) {
      skippedAlreadyImported++;
      continue;
    }

    const existingBook = calibreIndex
      ? findCalibreBook(item, calibreIndex)
      : undefined;

    if (!options.overwrite && existingBook) {
      const itemExt = extname(item.fileName).replace(/^\./, "").toLowerCase();
      const formatMissing = Boolean(
        mode === "calibredb" &&
          options.calibreAddFormats &&
          itemExt &&
          !existingBook.formats.includes(itemExt),
      );
      if (formatMissing) {
        if (dryRun) {
          progressLog(
            progress,
            `[Dry Run] Would add format ${itemExt.toUpperCase()} to Calibre book #${existingBook.id}: ${item.filePath}`,
          );
          formatsAdded++;
          continue;
        }
        try {
          const out = await runCalibreDb(
            [
              "add_format",
              "--with-library",
              target,
              ...authArgs,
              String(existingBook.id),
              item.filePath,
            ],
            signal,
          );
          if (out.success) {
            formatsAdded++;
            existingBook.formats.push(itemExt);
            if (options.calibreSyncMetadata) {
              const synced = await syncBookMetadataWithOpf(
                target,
                existingBook.id,
                item,
                authArgs,
                signal,
              );
              if (synced) metadataSynced++;
            }
            checksums[cacheKey] = {
              ...entry,
              verifiedSize: entry?.verifiedSize ?? st.size,
              calibreImportedAt: Date.now(),
              calibreImportedHash: fp,
            };
          } else {
            failed++;
            progressLog(
              progress,
              yellow(
                `calibredb add_format failed for ${item.fileName}: ${
                  out.stderr.trim().slice(0, 300) || `exit ${out.code}`
                }`,
              ),
            );
          }
        } catch (err) {
          failed++;
          progressLog(
            progress,
            yellow(
              `Failed to invoke calibredb add_format for ${item.fileName}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            ),
          );
        }
        continue;
      }

      if (mode === "calibredb" && options.calibreSyncMetadata && !dryRun) {
        const synced = await syncBookMetadataWithOpf(
          target,
          existingBook.id,
          item,
          authArgs,
          signal,
        ).catch(() => false);
        if (synced) metadataSynced++;
      }

      skippedInCalibre++;
      if (!dryRun) {
        checksums[cacheKey] = {
          ...entry,
          verifiedSize: entry?.verifiedSize ?? st.size,
          calibreImportedAt: Date.now(),
          calibreImportedHash: fp,
        };
      }
      continue;
    }

    if (dryRun) {
      progressLog(
        progress,
        `[Dry Run] Would import into Calibre (${mode}): ${item.filePath}`,
      );
      imported++;
      continue;
    }

    if (mode === "autoadd") {
      // Never hardlink into Calibre's watched Auto-Add folder because Calibre deletes/modifies
      // files there after import; always copy atomically and disambiguate colliding basenames.
      let destBase = basename(item.filePath);
      const lowerBase = destBase.toLowerCase();
      if (usedAutoAddNames.has(lowerBase)) {
        const prefix = (item.gameKey || "hb").replace(/[^a-zA-Z0-9_-]/g, "")
          .slice(0, 10);
        destBase = `${prefix}_${destBase}`;
      }
      usedAutoAddNames.add(destBase.toLowerCase());

      const destFile = resolve(target, destBase);
      const tmpDest = `${destFile}.${crypto.randomUUID().slice(0, 8)}.tmp`;
      try {
        await Deno.copyFile(item.filePath, tmpDest);
        await renameWithWindowsRetry(tmpDest, destFile);

        // Also stage matching .opf and cover sidecars when present
        const srcOpf = resolve(replaceFileExtension(item.filePath, ".opf"));
        if (await fileExistsNonEmpty(srcOpf)) {
          const dstOpf = resolve(replaceFileExtension(destFile, ".opf"));
          await Deno.copyFile(srcOpf, dstOpf).catch(() => {});
        }
        for (const ext of COVER_EXTENSIONS) {
          const srcCover = resolve(replaceFileExtension(item.filePath, ext));
          if (await fileExistsNonEmpty(srcCover)) {
            const dstCover = resolve(replaceFileExtension(destFile, ext));
            await Deno.copyFile(srcCover, dstCover).catch(() => {});
            break;
          }
        }

        checksums[cacheKey] = {
          ...entry,
          verifiedSize: entry?.verifiedSize ?? st.size,
          calibreImportedAt: Date.now(),
          calibreImportedHash: fp,
        };
        imported++;
        progressDebug(
          progress,
          `Queued for Calibre Auto-Add: ${item.fileName}`,
        );
      } catch (err) {
        await Deno.remove(tmpDest).catch(() => {});
        failed++;
        progressLog(
          progress,
          yellow(
            `Failed to stage ${item.fileName} for Calibre Auto-Add: ${
              err instanceof Error ? err.message : String(err)
            }`,
          ),
        );
      }
    } else {
      toAddBatch.push({ item, st, cacheKey, entry, fp });
    }
  }

  // Batched `calibredb add` (50 files per invocation) with automatic single-item fallback
  const addSingleItem = async (q: QueuedImport) => {
    try {
      const args = [
        "add",
        "--with-library",
        target,
        ...authArgs,
        ...(options.overwrite ? ["--duplicates"] : []),
        ...(q.item.bundle
          ? ["--tags", q.item.bundle.replaceAll(",", " ")]
          : []),
        "--identifier",
        `humble:${getUniqueHumbleCalibreId(q.item)}`,
        q.item.filePath,
      ];
      const out = await runCalibreDb(args, signal);
      if (!out.success) {
        failed++;
        progressLog(
          progress,
          yellow(
            `calibredb failed for ${q.item.fileName}: ${
              out.stderr.trim().slice(0, 300) || `exit ${out.code}`
            }`,
          ),
        );
        return;
      }
      if (options.calibreSyncMetadata) {
        const ids = parseAddedBookIds(out.stdout);
        if (ids.length > 0) {
          const synced = await syncBookMetadataWithOpf(
            target,
            ids[0],
            q.item,
            authArgs,
            signal,
          ).catch(() => false);
          if (synced) metadataSynced++;
        }
      }
      checksums[q.cacheKey] = {
        ...q.entry,
        verifiedSize: q.entry?.verifiedSize ?? q.st.size,
        calibreImportedAt: Date.now(),
        calibreImportedHash: q.fp,
      };
      imported++;
      progressDebug(progress, `Imported into Calibre: ${q.item.fileName}`);
    } catch (err) {
      failed++;
      progressLog(
        progress,
        yellow(
          `Failed to invoke calibredb for ${q.item.fileName}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        ),
      );
    }
  };

  for (let i = 0; i < toAddBatch.length; i += CALIBRE_BATCH_SIZE) {
    if (signal?.aborted) break;
    const chunk = toAddBatch.slice(i, i + CALIBRE_BATCH_SIZE);
    if (chunk.length === 1) {
      await addSingleItem(chunk[0]);
      continue;
    }
    try {
      const args = [
        "add",
        "--with-library",
        target,
        ...authArgs,
        ...(options.overwrite ? ["--duplicates"] : []),
        ...chunk.map((c) => c.item.filePath),
      ];
      const out = await runCalibreDb(args, signal);
      if (!out.success) {
        // Fall back to single-item add so one bad file doesn't fail the entire batch
        for (const q of chunk) {
          if (signal?.aborted) break;
          await addSingleItem(q);
        }
        continue;
      }
      const addedIds = parseAddedBookIds(out.stdout);
      for (let idx = 0; idx < chunk.length; idx++) {
        const q = chunk[idx];
        const bookId = addedIds[idx];
        if (bookId && options.calibreSyncMetadata) {
          const synced = await syncBookMetadataWithOpf(
            target,
            bookId,
            q.item,
            authArgs,
            signal,
          ).catch(() => false);
          if (synced) metadataSynced++;
        } else if (bookId) {
          // Stamp unique humble identifier + bundle tag onto newly batch-added books
          await runCalibreDb(
            [
              "set_metadata",
              "--with-library",
              target,
              ...authArgs,
              "-f",
              `identifiers:humble:${getUniqueHumbleCalibreId(q.item)}`,
              ...(q.item.bundle
                ? ["-f", `tags:${q.item.bundle.replaceAll(",", " ")}`]
                : []),
              String(bookId),
            ],
            signal,
          ).catch(() => {});
        }
        checksums[q.cacheKey] = {
          ...q.entry,
          verifiedSize: q.entry?.verifiedSize ?? q.st.size,
          calibreImportedAt: Date.now(),
          calibreImportedHash: q.fp,
        };
        imported++;
      }
      progressDebug(
        progress,
        `Batch-imported ${chunk.length} book(s) into Calibre`,
      );
    } catch {
      for (const q of chunk) {
        if (signal?.aborted) break;
        await addSingleItem(q);
      }
    }
  }

  const result: CalibreImportResult = {
    mode,
    target,
    scanned: eligible.length,
    imported,
    formatsAdded,
    metadataSynced,
    skippedAlreadyImported,
    skippedInCalibre,
    skippedMissingOnDisk,
    failed,
    dryRun,
  };

  if (options.json) {
    if (!extraOpts?.silentJson) {
      writeRawStdout(`${JSON.stringify(result, null, 2)}\n`);
    }
  } else {
    console.log(`\n${cyan("=== Calibre Import Summary ===")}`);
    console.log(`  Mode:                    ${mode} (${target})`);
    console.log(`  Eligible Local Books:    ${eligible.length}`);
    console.log(
      `  ${dryRun ? "Would Import:" : "Imported:    "}           ${
        green(String(imported))
      }`,
    );
    if (formatsAdded > 0) {
      console.log(
        `  Formats Added:           ${green(String(formatsAdded))}`,
      );
    }
    if (metadataSynced > 0) {
      console.log(
        `  Metadata Synced:         ${green(String(metadataSynced))}`,
      );
    }
    console.log(`  Already Imported (DB):   ${skippedAlreadyImported}`);
    if (calibreIndex) {
      console.log(`  Already in Calibre DB:   ${skippedInCalibre}`);
    }
    if (skippedMissingOnDisk > 0) {
      console.log(`  Missing on Disk:         ${skippedMissingOnDisk}`);
    }
    if (failed > 0) {
      console.log(`  Failed:                  ${yellow(String(failed))}`);
    }
    console.log("");
  }

  return result;
}

export function isCalibreImportableExt(fileName: string): boolean {
  return CALIBRE_IMPORTABLE_EXT_RE.test(extname(fileName) || fileName);
}
