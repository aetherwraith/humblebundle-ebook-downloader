import { DatabaseSync } from "node:sqlite";
import { dirname, resolve } from "@std/path";
import {
  ensureDirCached,
  readJsonFile,
  renameWithWindowsRetry,
} from "./fsStore.ts";
import {
  compileItemFilters,
  isMigratedPlatformKey,
  parseBundleKeys,
  parseDateOption,
} from "./generic.ts";
import { crc32 } from "./hasher.ts";
import {
  extractUnredeemedKeyRows,
  openCatalogDb,
  SQLITE_CATALOG_FILENAME,
} from "./sqliteSchema.ts";
import {
  createTrackedChecksumMap,
  getDirtyChecksumChanges,
  hasDirtyChecksumChanges,
  unwrapChecksumsMap,
} from "./trackedChecksums.ts";
import { Bundle, Checksums } from "../types/bundle.ts";
import { DownloadInfo, FailedDownload, Options } from "../types/general.ts";
import { Trove } from "../types/trove.ts";

export {
  createTrackedChecksumMap,
  getDirtyChecksumChanges,
  hasDirtyChecksumChanges,
  SQLITE_CATALOG_FILENAME,
  unwrapChecksumsMap,
};
const utf8Encoder = new TextEncoder();

export interface FileHistoryRecord {
  id?: number;
  gamekey: string;
  machineName: string;
  itemName: string;
  bundleTitle: string;
  eventType: "hash_revision" | "format_upgrade" | "edition_upgrade";
  oldFormat?: string;
  newFormat?: string;
  oldHash?: string;
  newHash?: string;
  oldSize?: number;
  newSize?: number;
  recordedAt: string;
}

export interface CachedMetadataRecord {
  cacheKey: string;
  source: string;
  payload: Record<string, unknown>;
  fetchedAt: string;
}

export interface RunHistoryRecord {
  id?: number;
  command: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  exitCode: number;
  bundles: number;
  downloaded: number;
  downloadedBytes: number;
  failed: number;
  summaryJson?: string;
}

export interface TrashEntryRecord {
  trashRelPath: string;
  originalRelPath: string;
  trashedAt: string;
}

export interface SqliteKeySearchHit {
  gamekey: string;
  bundleTitle: string;
  created: string;
  keyName: string;
  platform: string;
}

export interface SqliteCombinedSearchResult {
  items: SqliteSearchHit[];
  keys: SqliteKeySearchHit[];
}

export function getFailedEntryMatchKey(
  item: Pick<FailedDownload, "bundle" | "fileName" | "gameKey" | "machineName">,
): string {
  if (item.gameKey && item.machineName) {
    return `${item.gameKey}::${item.machineName}::${item.fileName}`
      .toLowerCase();
  }
  return `${item.bundle}::${item.fileName}`.toLowerCase();
}

function computeBundleDigest(bundle: Bundle): string {
  const unredeemedKeys = extractUnredeemedKeyRows(bundle).map((k) => [
    k.keyName,
    k.platform,
  ]);
  const summary = JSON.stringify({
    k: bundle.gamekey,
    t: bundle.product?.human_name ?? "",
    cat: bundle.product?.category ?? "",
    c: bundle.created ?? "",
    u: bundle.updated_at ?? "",
    cl: bundle.claimed,
    cr: bundle.choices_remaining ?? 0,
    uk: unredeemedKeys,
    s: (bundle.subproducts ?? []).map((sp) => [
      sp.machine_name,
      sp.entitlement_id ?? "",
      sp.human_name,
      sp.payee?.human_name ?? "",
      sp.icon ?? "",
      sp.url ?? "",
      (sp.downloads ?? []).map((dl) => [
        dl.platform,
        dl.machine_name ?? "",
        (dl.download_struct ?? []).map((st) => [
          st.name ?? "",
          st.file_size ?? 0,
          st.sha1 ?? "",
          st.md5 ?? "",
          st.uploaded_at ?? "",
          st.external_link ?? "",
          st.url?.web ?? "",
          st.url?.bittorrent ?? "",
        ]),
      ]),
    ]),
  });
  return crc32(utf8Encoder.encode(summary)).toString(16);
}

interface BundleUpsertStmts {
  upsertBundle: ReturnType<DatabaseSync["prepare"]>;
  selectPriorPaths: ReturnType<DatabaseSync["prepare"]>;
  deleteItems: ReturnType<DatabaseSync["prepare"]>;
  insertItem: ReturnType<DatabaseSync["prepare"]>;
  deleteKeys: ReturnType<DatabaseSync["prepare"]>;
  insertKey: ReturnType<DatabaseSync["prepare"]>;
}

function prepareBundleUpsertStmts(db: DatabaseSync): BundleUpsertStmts {
  return {
    upsertBundle: db.prepare(`
      INSERT OR REPLACE INTO bundles
        (gamekey, title, created, updated_at, category, claimed, choices_remaining, is_legacy, bundle_hash, raw_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    selectPriorPaths: db.prepare(
      "SELECT machine_name, local_path, downloaded FROM items WHERE gamekey = ? AND local_path != ''",
    ),
    deleteItems: db.prepare("DELETE FROM items WHERE gamekey = ?"),
    insertItem: db.prepare(`
      INSERT OR REPLACE INTO items
        (id, gamekey, bundle_title, created, machine_name, name, publisher, platform, formats, file_size, local_path, downloaded)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    deleteKeys: db.prepare("DELETE FROM unredeemed_keys WHERE gamekey = ?"),
    insertKey: db.prepare(`
      INSERT OR REPLACE INTO unredeemed_keys
        (id, gamekey, bundle_title, created, key_name, platform)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
  };
}

function upsertSingleBundleInTx(
  db: DatabaseSync,
  b: Bundle,
  nowIso: string,
  localPathByKey?: ReadonlyMap<string, string>,
  precomputedDigest?: string,
  stmts?: BundleUpsertStmts,
): number {
  const s = stmts ?? prepareBundleUpsertStmts(db);
  const digest = precomputedDigest ?? computeBundleDigest(b);
  const title = b.product?.human_name ?? b.gamekey;
  const isClaimed = b.claimed !== false && (b.choices_remaining ?? 0) === 0;
  s.upsertBundle.run(
    b.gamekey,
    title,
    b.created ?? "",
    b.updated_at ?? nowIso,
    b.product?.category ?? "",
    isClaimed ? 1 : 0,
    b.choices_remaining ?? 0,
    isMigratedPlatformKey(b.gamekey) ? 0 : 1,
    digest,
    JSON.stringify(b),
  );
  // ALWAYS preserve existing local_path values for items not covered by a subset `localPathByKey`
  const priorLocalPaths = new Map<
    string,
    { path: string; downloaded: number }
  >();
  for (
    const row of s.selectPriorPaths.all(b.gamekey) as Array<{
      machine_name: string;
      local_path: string;
      downloaded: number;
    }>
  ) {
    priorLocalPaths.set(row.machine_name, {
      path: row.local_path,
      downloaded: row.downloaded,
    });
  }
  s.deleteItems.run(b.gamekey);

  let itemsSynced = 0;
  for (let idx = 0; idx < (b.subproducts ?? []).length; idx++) {
    const sp = b.subproducts[idx];
    const publisher = sp.payee?.human_name ?? "";
    const platforms = new Set<string>();
    const formats = new Set<string>();
    let totalSize = 0;
    for (const dl of sp.downloads ?? []) {
      if (dl.platform) platforms.add(dl.platform);
      for (const st of dl.download_struct ?? []) {
        if (st.name) formats.add(st.name);
        if (st.file_size && st.file_size > 0) totalSize += st.file_size;
      }
    }
    const itemId = `${b.gamekey}::${sp.machine_name || "item"}::${idx}`;
    const prior = priorLocalPaths.get(sp.machine_name ?? "");
    const localPath = localPathByKey?.get(`${b.gamekey}::${sp.machine_name}`) ??
      prior?.path ?? "";
    const downloadedFlag = localPathByKey?.has(
        `${b.gamekey}::${sp.machine_name}`,
      )
      ? 1
      : (prior?.downloaded ?? 0);
    s.insertItem.run(
      itemId,
      b.gamekey,
      title,
      b.created ?? "",
      sp.machine_name ?? "",
      sp.human_name ?? "",
      publisher,
      [...platforms].join(","),
      [...formats].join(","),
      totalSize,
      localPath,
      downloadedFlag,
    );
    itemsSynced++;
  }

  // Keep unredeemed_keys + FTS5 in sync with bundle
  s.deleteKeys.run(b.gamekey);
  const keyRows = extractUnredeemedKeyRows(b);
  for (const k of keyRows) {
    s.insertKey.run(
      k.id,
      b.gamekey,
      title,
      b.created ?? "",
      k.keyName,
      k.platform,
    );
  }

  return itemsSynced;
}

function updateItemLocalPathsInTx(
  db: DatabaseSync,
  items: DownloadInfo[],
): number {
  if (items.length === 0) return 0;
  const stmt = db.prepare(`
    UPDATE items
    SET local_path = ?, downloaded = 1
    WHERE gamekey = ? AND machine_name = ? AND (local_path != ? OR downloaded != 1)
  `);
  let updated = 0;
  const seen = new Set<string>();
  for (const d of items) {
    if (!d.gameKey || !d.machineName || !d.filePath) continue;
    const key = `${d.gameKey}::${d.machineName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const res = stmt.run(d.filePath, d.gameKey, d.machineName, d.filePath);
    updated += Number(res.changes ?? 0);
  }
  return updated;
}

function syncBundlesInTx(
  db: DatabaseSync,
  bundles: Bundle[],
  filteredItems?: DownloadInfo[],
  pruneMissing = true,
): { bundlesSynced: number; itemsSynced: number; bundlesSkipped: number } {
  const nowIso = new Date().toISOString();
  const existingHashes = new Map<string, string>();
  for (
    const row of db.prepare("SELECT gamekey, bundle_hash FROM bundles")
      .all() as Array<{ gamekey: string; bundle_hash: string }>
  ) {
    existingHashes.set(row.gamekey, row.bundle_hash);
  }

  const localPathByKey = filteredItems
    ? new Map<string, string>(
      filteredItems
        .filter((d) => d.gameKey && d.machineName)
        .map((d) => [`${d.gameKey}::${d.machineName}`, d.filePath]),
    )
    : undefined;

  const bundleStmts = prepareBundleUpsertStmts(db);
  const deleteBundleItems = bundleStmts.deleteItems;
  const deleteBundleKeys = bundleStmts.deleteKeys;
  const deleteBundleRow = db.prepare("DELETE FROM bundles WHERE gamekey = ?");

  const liveKeys = new Set<string>();
  let bundlesSynced = 0;
  let bundlesSkipped = 0;
  let itemsSynced = 0;

  for (const b of bundles) {
    if (!b?.gamekey) continue;
    liveKeys.add(b.gamekey);
    const digest = computeBundleDigest(b);
    if (existingHashes.get(b.gamekey) === digest) {
      bundlesSkipped++;
      continue;
    }
    itemsSynced += upsertSingleBundleInTx(
      db,
      b,
      nowIso,
      localPathByKey,
      digest,
      bundleStmts,
    );
    bundlesSynced++;
  }

  // Targeted UPDATE for local_path instead of invalidating bundle_hash and rebuilding FTS5
  if (filteredItems && filteredItems.length > 0) {
    updateItemLocalPathsInTx(db, filteredItems);
  }

  if (pruneMissing) {
    for (const oldKey of existingHashes.keys()) {
      if (!liveKeys.has(oldKey)) {
        deleteBundleItems.run(oldKey);
        deleteBundleKeys.run(oldKey);
        deleteBundleRow.run(oldKey);
      }
    }
  }

  return { bundlesSynced, itemsSynced, bundlesSkipped };
}

function upsertChecksumEntry(
  stmt: ReturnType<DatabaseSync["prepare"]>,
  key: string,
  entry: Checksums,
): void {
  stmt.run(
    key,
    entry.sha1 ?? null,
    entry.md5 ?? null,
    entry.verifiedSize ?? null,
    entry.verifiedMtime ?? null,
    entry.hashErrors ?? null,
    entry.failedApiHash ?? null,
    entry.acceptedApiMismatch === undefined
      ? null
      : entry.acceptedApiMismatch
      ? 1
      : 0,
    entry.embeddedComicInfo === undefined
      ? null
      : entry.embeddedComicInfo
      ? 1
      : 0,
    entry.originalApiHash ?? null,
    entry.lastVerifiedAt ?? null,
    entry.calibreImportedAt ?? null,
    entry.calibreImportedHash ?? null,
  );
}

const UPSERT_CHECKSUM_SQL = `
  INSERT OR REPLACE INTO checksums
    (cache_key, sha1, md5, verified_size, verified_mtime, hash_errors, failed_api_hash,
     accepted_api_mismatch, embedded_comic_info, original_api_hash,
     last_verified_at, calibre_imported_at, calibre_imported_hash)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

function syncChecksumsInTx(
  db: DatabaseSync,
  checksums: Record<string, Checksums>,
  pruneMissing = true,
): number {
  const raw = unwrapChecksumsMap(checksums);
  const entries = Object.entries(raw);
  const upsert = db.prepare(UPSERT_CHECKSUM_SQL);
  const deleteKey = db.prepare("DELETE FROM checksums WHERE cache_key = ?");

  const liveKeys = new Set<string>();
  for (const [key, entry] of entries) {
    if (!entry) continue;
    liveKeys.add(key);
    upsertChecksumEntry(upsert, key, entry);
  }

  if (pruneMissing) {
    const existingRows = db.prepare("SELECT cache_key FROM checksums")
      .all() as Array<{ cache_key: string }>;
    for (const r of existingRows) {
      if (!liveKeys.has(r.cache_key)) {
        deleteKey.run(r.cache_key);
      }
    }
  }

  return liveKeys.size;
}

function syncTrovesInTx(
  db: DatabaseSync,
  troves: Trove[],
  retiredTroves?: Trove[],
): number {
  const upsert = db.prepare(`
    INSERT OR REPLACE INTO troves
      (machine_name, human_name, publisher, date_added, platforms, retired, raw_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  let count = 0;
  const activeNames = new Set<string>();
  for (const t of troves) {
    if (!t?.machine_name) continue;
    activeNames.add(t.machine_name);
    const platforms = Object.keys(t.downloads ?? {}).join(",");
    upsert.run(
      t.machine_name,
      t["human-name"] ?? t.machine_name,
      t.publishers?.[0]?.["publisher-name"] ?? "",
      Number(t["date-added"] ?? 0) || 0,
      platforms,
      0,
      JSON.stringify(t),
    );
    count++;
  }
  for (const t of retiredTroves ?? []) {
    if (!t?.machine_name || activeNames.has(t.machine_name)) continue;
    const platforms = Object.keys(t.downloads ?? {}).join(",");
    upsert.run(
      t.machine_name,
      t["human-name"] ?? t.machine_name,
      t.publishers?.[0]?.["publisher-name"] ?? "",
      Number(t["date-added"] ?? 0) || 0,
      platforms,
      1,
      JSON.stringify(t),
    );
    count++;
  }
  return count;
}

function saveFailedDownloadsInTx(
  db: DatabaseSync,
  entries: FailedDownload[],
): number {
  db.exec("DELETE FROM failed_downloads");
  const insert = db.prepare(`
    INSERT OR REPLACE INTO failed_downloads
      (match_key, file_name, bundle, game_key, machine_name, file_path, error, last_failed_at, attempts, permanent, next_retry_after)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  let count = 0;
  for (const f of entries) {
    if (!f?.fileName) continue;
    insert.run(
      getFailedEntryMatchKey(f),
      f.fileName,
      f.bundle ?? "",
      f.gameKey ?? null,
      f.machineName ?? null,
      f.filePath ?? null,
      f.error ?? "Unknown error",
      f.lastFailedAt ?? null,
      f.attempts ?? 1,
      f.permanent ? 1 : 0,
      f.nextRetryAfter ?? null,
    );
    count++;
  }
  return count;
}

/**
 * Primary SQLite WAL + FTS5 library state store (`<downloadFolder>/library.db`).
 * Manages bundles (including preserved unmigrated legacy orders), row-level dirty
 * checksums, Vault/Trove items, failed downloads, and instant FTS5 search.
 */
export class LibraryStateStore {
  readonly downloadFolder: string;
  readonly dbPath: string;
  private db: DatabaseSync;
  private closed = false;
  private readonly stmtGetMeta: ReturnType<DatabaseSync["prepare"]>;
  private readonly stmtSetMeta: ReturnType<DatabaseSync["prepare"]>;
  private readonly stmtUpsertChecksum: ReturnType<DatabaseSync["prepare"]>;
  private readonly stmtDeleteChecksum: ReturnType<DatabaseSync["prepare"]>;

  constructor(downloadFolder: string, db: DatabaseSync) {
    this.downloadFolder = resolve(downloadFolder);
    this.dbPath = resolve(this.downloadFolder, SQLITE_CATALOG_FILENAME);
    this.db = db;
    this.stmtGetMeta = db.prepare("SELECT value FROM meta WHERE key = ?");
    this.stmtSetMeta = db.prepare(
      "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
    );
    this.stmtUpsertChecksum = db.prepare(UPSERT_CHECKSUM_SQL);
    this.stmtDeleteChecksum = db.prepare(
      "DELETE FROM checksums WHERE cache_key = ?",
    );
  }

  getMeta(key: string): string | undefined {
    const row = this.stmtGetMeta.get(key) as { value?: string } | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.stmtSetMeta.run(key, value);
  }

  countBundles(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS c FROM bundles").get() as
      | { c?: number }
      | undefined;
    return Number(row?.c ?? 0);
  }

  updateItemLocalPaths(items: DownloadInfo[]): number {
    if (items.length === 0) return 0;
    this.db.exec("BEGIN");
    try {
      const updated = updateItemLocalPathsInTx(this.db, items);
      this.db.exec("COMMIT");
      return updated;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  loadBundles(): Bundle[] {
    const rows = this.db.prepare(
      "SELECT raw_json FROM bundles ORDER BY created DESC, gamekey ASC",
    ).all() as Array<{ raw_json: string }>;
    const bundles: Bundle[] = [];
    for (const r of rows) {
      if (!r.raw_json || r.raw_json === "{}") continue;
      try {
        const parsed = JSON.parse(r.raw_json) as Bundle;
        if (parsed?.gamekey) bundles.push(parsed);
      } catch {
        // skip corrupt row
      }
    }
    return bundles;
  }

  /**
   * Loads only bundles matching the requested `gamekeys` (case-insensitive, also matching
   * `group/<uuid>` variants) without deserializing all 1,000+ `raw_json` blobs.
   */
  loadBundlesByKeys(keys: Iterable<string>): Bundle[] {
    const expanded = new Set<string>();
    for (const raw of keys) {
      const lower = raw.trim().toLowerCase();
      if (!lower) continue;
      expanded.add(lower);
      if (lower.startsWith("group/")) {
        expanded.add(lower.slice(6));
      } else {
        expanded.add(`group/${lower}`);
      }
    }
    if (expanded.size === 0) return [];
    const list = [...expanded];
    const placeholders = list.map(() => "?").join(", ");
    const rows = this.db.prepare(
      `SELECT raw_json FROM bundles WHERE gamekey COLLATE NOCASE IN (${placeholders}) ORDER BY created DESC, gamekey ASC`,
    ).all(...list) as Array<{ raw_json: string }>;
    const bundles: Bundle[] = [];
    for (const r of rows) {
      if (!r.raw_json || r.raw_json === "{}") continue;
      try {
        const parsed = JSON.parse(r.raw_json) as Bundle;
        if (parsed?.gamekey) bundles.push(parsed);
      } catch {
        // skip
      }
    }
    return bundles;
  }

  loadLegacyBundles(): Bundle[] {
    const rows = this.db.prepare(
      "SELECT raw_json FROM bundles WHERE is_legacy = 1 ORDER BY created DESC, gamekey ASC",
    ).all() as Array<{ raw_json: string }>;
    const bundles: Bundle[] = [];
    for (const r of rows) {
      if (!r.raw_json || r.raw_json === "{}") continue;
      try {
        const parsed = JSON.parse(r.raw_json) as Bundle;
        if (parsed?.gamekey) bundles.push(parsed);
      } catch {
        // skip
      }
    }
    return bundles;
  }

  upsertBundle(bundle: Bundle): void {
    if (!bundle?.gamekey) return;
    this.db.exec("BEGIN");
    try {
      upsertSingleBundleInTx(this.db, bundle, new Date().toISOString());
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  syncBundles(
    bundles: Bundle[],
    opts?: { filteredItems?: DownloadInfo[]; pruneMissing?: boolean },
  ): { bundlesSynced: number; bundlesSkipped: number; itemsSynced: number } {
    this.db.exec("BEGIN");
    try {
      const res = syncBundlesInTx(
        this.db,
        bundles,
        opts?.filteredItems,
        opts?.pruneMissing ?? true,
      );
      this.setMeta("last_sync_at", new Date().toISOString());
      this.db.exec("COMMIT");
      return res;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  loadChecksums(): Record<string, Checksums> {
    const rows = this.db.prepare(`
      SELECT cache_key, sha1, md5, verified_size, verified_mtime,
             hash_errors, failed_api_hash, accepted_api_mismatch,
             embedded_comic_info, original_api_hash,
             last_verified_at, calibre_imported_at, calibre_imported_hash
      FROM checksums
    `).all() as Array<{
      cache_key: string;
      sha1: string | null;
      md5: string | null;
      verified_size: number | null;
      verified_mtime: number | null;
      hash_errors: number | null;
      failed_api_hash: string | null;
      accepted_api_mismatch: number | null;
      embedded_comic_info: number | null;
      original_api_hash: string | null;
      last_verified_at: number | null;
      calibre_imported_at: number | null;
      calibre_imported_hash: string | null;
    }>;

    const initial: Record<string, Checksums> = Object.create(null);
    for (const r of rows) {
      const entry: Checksums = {};
      if (r.sha1 !== null) entry.sha1 = r.sha1;
      if (r.md5 !== null) entry.md5 = r.md5;
      if (r.verified_size !== null) entry.verifiedSize = r.verified_size;
      if (r.verified_mtime !== null) entry.verifiedMtime = r.verified_mtime;
      if (r.hash_errors !== null) entry.hashErrors = r.hash_errors;
      if (r.failed_api_hash !== null) entry.failedApiHash = r.failed_api_hash;
      if (r.accepted_api_mismatch !== null) {
        entry.acceptedApiMismatch = r.accepted_api_mismatch !== 0;
      }
      if (r.embedded_comic_info !== null) {
        entry.embeddedComicInfo = r.embedded_comic_info !== 0;
      }
      if (r.original_api_hash !== null) {
        entry.originalApiHash = r.original_api_hash;
      }
      if (r.last_verified_at !== null) {
        entry.lastVerifiedAt = r.last_verified_at;
      }
      if (r.calibre_imported_at !== null) {
        entry.calibreImportedAt = r.calibre_imported_at;
      }
      if (r.calibre_imported_hash !== null) {
        entry.calibreImportedHash = r.calibre_imported_hash;
      }
      initial[r.cache_key] = entry;
    }
    return createTrackedChecksumMap(initial);
  }

  /**
   * Flushes ONLY dirty/deleted keys from a tracked checksum map in a single
   * atomic SQLite WAL transaction (~0.1ms per updated row, zero JSON rewrites).
   */
  flushDirtyChecksums(checksums: Record<string, Checksums>): number {
    const changes = getDirtyChecksumChanges(checksums);
    if (!changes) {
      // Fallback for plain untracked object
      this.db.exec("BEGIN");
      try {
        const count = syncChecksumsInTx(this.db, checksums, false);
        this.db.exec("COMMIT");
        return count;
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }
    if (changes.dirty.size === 0 && changes.deleted.size === 0) return 0;

    const raw = unwrapChecksumsMap(checksums);
    const dirtySnapshot = [...changes.dirty];
    const deletedSnapshot = [...changes.deleted];

    this.db.exec("BEGIN");
    try {
      for (const k of dirtySnapshot) {
        const entry = raw[k];
        if (entry) {
          upsertChecksumEntry(this.stmtUpsertChecksum, k, entry);
        } else {
          this.stmtDeleteChecksum.run(k);
        }
      }
      for (const k of deletedSnapshot) {
        this.stmtDeleteChecksum.run(k);
      }
      this.db.exec("COMMIT");
      // Only clear keys that were flushed (preserve any keys dirtied concurrently)
      for (const k of dirtySnapshot) changes.dirty.delete(k);
      for (const k of deletedSnapshot) changes.deleted.delete(k);
      return dirtySnapshot.length + deletedSnapshot.length;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  loadTroves(includeRetired = false): Trove[] {
    const sql = includeRetired
      ? "SELECT raw_json FROM troves ORDER BY date_added DESC"
      : "SELECT raw_json FROM troves WHERE retired = 0 ORDER BY date_added DESC";
    const rows = this.db.prepare(sql).all() as Array<{ raw_json: string }>;
    const troves: Trove[] = [];
    for (const r of rows) {
      if (!r.raw_json || r.raw_json === "{}") continue;
      try {
        const parsed = JSON.parse(r.raw_json) as Trove;
        if (parsed?.machine_name) troves.push(parsed);
      } catch {
        // skip
      }
    }
    return troves;
  }

  saveTroves(active: Trove[], retired?: Trove[]): number {
    this.db.exec("BEGIN");
    try {
      const activeNames = new Set(
        active.map((t) => t?.machine_name).filter((n): n is string =>
          Boolean(n)
        ),
      );
      // Only mark troves that actually dropped out of `active` as retired (avoid flipping unchanged rows)
      const prevActiveRows = this.db.prepare(
        "SELECT machine_name FROM troves WHERE retired = 0",
      ).all() as Array<{ machine_name: string }>;
      const markRetired = this.db.prepare(
        "UPDATE troves SET retired = 1 WHERE machine_name = ?",
      );
      for (const r of prevActiveRows) {
        if (!activeNames.has(r.machine_name)) {
          markRetired.run(r.machine_name);
        }
      }
      const count = syncTrovesInTx(this.db, active, retired);
      this.db.exec("COMMIT");
      return count;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  loadFailedDownloads(): FailedDownload[] {
    const rows = this.db.prepare(`
      SELECT file_name, bundle, game_key, machine_name, file_path,
             error, last_failed_at, attempts, permanent, next_retry_after
      FROM failed_downloads
    `).all() as Array<{
      file_name: string;
      bundle: string;
      game_key: string | null;
      machine_name: string | null;
      file_path: string | null;
      error: string;
      last_failed_at: string | null;
      attempts: number;
      permanent: number;
      next_retry_after: string | null;
    }>;
    return rows.map((r) => ({
      fileName: r.file_name,
      bundle: r.bundle,
      ...(r.game_key ? { gameKey: r.game_key } : {}),
      ...(r.machine_name ? { machineName: r.machine_name } : {}),
      ...(r.file_path ? { filePath: r.file_path } : {}),
      error: r.error,
      ...(r.last_failed_at ? { lastFailedAt: r.last_failed_at } : {}),
      attempts: r.attempts,
      permanent: r.permanent !== 0,
      ...(r.next_retry_after ? { nextRetryAfter: r.next_retry_after } : {}),
    }));
  }

  saveFailedDownloads(entries: FailedDownload[]): number {
    this.db.exec("BEGIN");
    try {
      const count = saveFailedDownloadsInTx(this.db, entries);
      this.db.exec("COMMIT");
      return count;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  clearFailedDownloads(): void {
    this.db.exec("DELETE FROM failed_downloads");
  }

  searchItems(
    query: string,
    limitOrOptions: number | (Partial<Options> & { limit?: number }) = 100,
  ): SqliteSearchHit[] {
    return runSqliteSearch(this.db, query, limitOrOptions);
  }

  searchAll(
    query: string,
    limitOrOptions: number | (Partial<Options> & { limit?: number }) = 100,
  ): SqliteCombinedSearchResult {
    return {
      items: runSqliteSearch(this.db, query, limitOrOptions),
      keys: runSqliteKeySearch(this.db, query, limitOrOptions),
    };
  }

  recordRunHistory(record: RunHistoryRecord): void {
    this.db.prepare(`
      INSERT INTO run_history
        (command, started_at, finished_at, duration_ms, exit_code, bundles, downloaded, downloaded_bytes, failed, summary_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.command,
      record.startedAt,
      record.finishedAt,
      Math.max(0, Math.round(record.durationMs)),
      record.exitCode,
      record.bundles,
      record.downloaded,
      record.downloadedBytes,
      record.failed,
      record.summaryJson ?? "{}",
    );
  }

  loadRunHistory(limit = 20): RunHistoryRecord[] {
    const cap = Math.max(1, Math.min(500, limit));
    const rows = this.db.prepare(`
      SELECT id, command, started_at, finished_at, duration_ms, exit_code,
             bundles, downloaded, downloaded_bytes, failed, summary_json
      FROM run_history
      ORDER BY id DESC
      LIMIT ?
    `).all(cap) as Array<{
      id: number;
      command: string;
      started_at: string;
      finished_at: string;
      duration_ms: number;
      exit_code: number;
      bundles: number;
      downloaded: number;
      downloaded_bytes: number;
      failed: number;
      summary_json: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      command: r.command,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      durationMs: r.duration_ms,
      exitCode: r.exit_code,
      bundles: r.bundles,
      downloaded: r.downloaded,
      downloadedBytes: r.downloaded_bytes,
      failed: r.failed,
      summaryJson: r.summary_json,
    }));
  }

  recordFileHistory(records: FileHistoryRecord[]): void {
    if (records.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO file_history
        (gamekey, machine_name, item_name, bundle_title, event_type,
         old_format, new_format, old_hash, new_hash, old_size, new_size, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.db.exec("BEGIN");
    try {
      for (const r of records) {
        stmt.run(
          r.gamekey,
          r.machineName,
          r.itemName,
          r.bundleTitle,
          r.eventType,
          r.oldFormat ?? null,
          r.newFormat ?? null,
          r.oldHash ?? null,
          r.newHash ?? null,
          r.oldSize ?? null,
          r.newSize ?? null,
          r.recordedAt,
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  loadFileHistory(limit = 200): FileHistoryRecord[] {
    const cap = Math.max(1, Math.min(2000, limit));
    const rows = this.db.prepare(`
      SELECT id, gamekey, machine_name, item_name, bundle_title, event_type,
             old_format, new_format, old_hash, new_hash, old_size, new_size, recorded_at
      FROM file_history
      ORDER BY id DESC
      LIMIT ?
    `).all(cap) as Array<{
      id: number;
      gamekey: string;
      machine_name: string;
      item_name: string;
      bundle_title: string;
      event_type: FileHistoryRecord["eventType"];
      old_format: string | null;
      new_format: string | null;
      old_hash: string | null;
      new_hash: string | null;
      old_size: number | null;
      new_size: number | null;
      recorded_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      gamekey: r.gamekey,
      machineName: r.machine_name,
      itemName: r.item_name,
      bundleTitle: r.bundle_title,
      eventType: r.event_type,
      ...(r.old_format ? { oldFormat: r.old_format } : {}),
      ...(r.new_format ? { newFormat: r.new_format } : {}),
      ...(r.old_hash ? { oldHash: r.old_hash } : {}),
      ...(r.new_hash ? { newHash: r.new_hash } : {}),
      ...(r.old_size !== null ? { oldSize: r.old_size } : {}),
      ...(r.new_size !== null ? { newSize: r.new_size } : {}),
      recordedAt: r.recorded_at,
    }));
  }

  getCachedMetadata(cacheKey: string): CachedMetadataRecord | undefined {
    const row = this.db.prepare(
      "SELECT cache_key, source, payload_json, fetched_at FROM metadata_cache WHERE cache_key = ?",
    ).get(cacheKey) as {
      cache_key: string;
      source: string;
      payload_json: string;
      fetched_at: string;
    } | undefined;
    if (!row) return undefined;
    try {
      return {
        cacheKey: row.cache_key,
        source: row.source,
        payload: JSON.parse(row.payload_json) as Record<string, unknown>,
        fetchedAt: row.fetched_at,
      };
    } catch {
      return undefined;
    }
  }

  setCachedMetadata(
    cacheKey: string,
    source: string,
    payload: Record<string, unknown>,
  ): void {
    this.db.prepare(`
      INSERT OR REPLACE INTO metadata_cache (cache_key, source, payload_json, fetched_at)
      VALUES (?, ?, ?, ?)
    `).run(cacheKey, source, JSON.stringify(payload), new Date().toISOString());
  }

  loadCachedMetadataBySource(
    source: string,
  ): Map<string, Record<string, unknown>> {
    const rows = this.db.prepare(
      "SELECT cache_key, payload_json FROM metadata_cache WHERE source = ?",
    ).all(source) as Array<{ cache_key: string; payload_json: string }>;
    const map = new Map<string, Record<string, unknown>>();
    for (const r of rows) {
      try {
        map.set(r.cache_key, JSON.parse(r.payload_json));
      } catch {
        // Ignore malformed cache row
      }
    }
    return map;
  }

  setCachedMetadataBatch(
    entries: Array<{
      cacheKey: string;
      source: string;
      payload: Record<string, unknown>;
    }>,
  ): void {
    if (entries.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO metadata_cache (cache_key, source, payload_json, fetched_at)
      VALUES (?, ?, ?, ?)
    `);
    const now = new Date().toISOString();
    this.db.exec("BEGIN");
    try {
      for (const e of entries) {
        stmt.run(e.cacheKey, e.source, JSON.stringify(e.payload), now);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  upsertTrashEntries(entries: TrashEntryRecord[]): void {
    if (entries.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO trash_entries (trash_rel_path, original_rel_path, trashed_at)
      VALUES (?, ?, ?)
    `);
    this.db.exec("BEGIN");
    try {
      for (const e of entries) {
        stmt.run(e.trashRelPath, e.originalRelPath, e.trashedAt);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  loadTrashEntries(): TrashEntryRecord[] {
    const rows = this.db.prepare(
      "SELECT trash_rel_path, original_rel_path, trashed_at FROM trash_entries",
    ).all() as Array<{
      trash_rel_path: string;
      original_rel_path: string;
      trashed_at: string;
    }>;
    return rows.map((r) => ({
      trashRelPath: r.trash_rel_path,
      originalRelPath: r.original_rel_path,
      trashedAt: r.trashed_at,
    }));
  }

  deleteTrashEntries(trashRelPaths: string[]): void {
    if (trashRelPaths.length === 0) return;
    const stmt = this.db.prepare(
      "DELETE FROM trash_entries WHERE trash_rel_path = ?",
    );
    this.db.exec("BEGIN");
    try {
      for (const rel of trashRelPaths) {
        stmt.run(rel);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Writes a compact, self-contained, single-file offline SQLite snapshot via
   * atomic `VACUUM INTO` (zero WAL/SHM sidecars; safe while the live DB is open).
   */
  async exportSnapshot(destPath: string): Promise<string> {
    const resolvedDest = resolve(destPath);
    await ensureDirCached(dirname(resolvedDest));
    const tmpSnap = `${resolvedDest}.${
      crypto.randomUUID().slice(0, 8)
    }.snap.tmp`;
    const escapedPath = tmpSnap.replaceAll("'", "''");
    try {
      await Deno.remove(tmpSnap).catch(() => {});
      this.db.exec(`VACUUM INTO '${escapedPath}'`);
      await renameWithWindowsRetry(tmpSnap, resolvedDest);
      return resolvedDest;
    } catch (err) {
      await Deno.remove(tmpSnap).catch(() => {});
      throw err;
    }
  }

  /**
   * Truncates the WAL log cleanly and runs SQLite query planner maintenance.
   */
  checkpointAndOptimize(): void {
    if (this.closed) return;
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      this.db.exec("PRAGMA optimize;");
    } catch {
      // Ignore checkpoint errors if another reader holds a lock
    }
  }

  /**
   * One-time automatic migration of existing JSON caches (`bundles.json`, `bundles.legacy.json`,
   * `checksums.json`, `troves.json`, `troves.archive.json`, `failed.json`) into `library.db`.
   * Preserves all unmigrated legacy Humble orders with `is_legacy = 1`.
   */
  async migrateFromLegacyJsonIfNeeded(): Promise<{
    migrated: boolean;
    bundles: number;
    checksums: number;
    troves: number;
    failed: number;
  }> {
    if (
      this.getMeta("json_migrated_at") ||
      this.getMeta("json_migration_checked")
    ) {
      return {
        migrated: false,
        bundles: 0,
        checksums: 0,
        troves: 0,
        failed: 0,
      };
    }

    const existingBundleCount = (this.db.prepare(
      "SELECT COUNT(*) AS c FROM bundles",
    ).get() as { c?: number })?.c ?? 0;
    const existingChecksumCount = (this.db.prepare(
      "SELECT COUNT(*) AS c FROM checksums",
    ).get() as { c?: number })?.c ?? 0;
    const existingFailedCount = (this.db.prepare(
      "SELECT COUNT(*) AS c FROM failed_downloads",
    ).get() as { c?: number })?.c ?? 0;
    const existingTroveCount = (this.db.prepare(
      "SELECT COUNT(*) AS c FROM troves",
    ).get() as { c?: number })?.c ?? 0;

    const [
      jsonBundles,
      jsonLegacyBundles,
      jsonChecksums,
      jsonTroves,
      jsonRetiredTroves,
      jsonFailed,
    ] = await Promise.all([
      existingBundleCount === 0
        ? readJsonFile<Bundle[]>(this.downloadFolder, "bundles.json")
        : Promise.resolve(undefined),
      existingBundleCount === 0
        ? readJsonFile<Bundle[]>(this.downloadFolder, "bundles.legacy.json")
        : Promise.resolve(undefined),
      existingChecksumCount === 0
        ? readJsonFile<Record<string, Checksums>>(
          this.downloadFolder,
          "checksums.json",
        )
        : Promise.resolve(undefined),
      existingTroveCount === 0
        ? readJsonFile<Trove[]>(this.downloadFolder, "troves.json")
        : Promise.resolve(undefined),
      existingTroveCount === 0
        ? readJsonFile<Trove[]>(this.downloadFolder, "troves.archive.json")
        : Promise.resolve(undefined),
      existingFailedCount === 0
        ? readJsonFile<FailedDownload[]>(this.downloadFolder, "failed.json")
        : Promise.resolve(undefined),
    ]);

    // Merge bundles.json + unmigrated legacy orders from bundles.legacy.json
    const mergedBundles: Bundle[] = [];
    const seenKeys = new Set<string>();
    const migratedTitles = new Set<string>();
    if (Array.isArray(jsonBundles)) {
      for (const b of jsonBundles) {
        if (!b?.gamekey || seenKeys.has(b.gamekey)) continue;
        seenKeys.add(b.gamekey);
        mergedBundles.push(b);
        if (isMigratedPlatformKey(b.gamekey) && b.product?.human_name) {
          migratedTitles.add(b.product.human_name.trim().toLowerCase());
        }
      }
    }
    if (Array.isArray(jsonLegacyBundles)) {
      for (const leg of jsonLegacyBundles) {
        if (!leg?.gamekey || seenKeys.has(leg.gamekey)) continue;
        const titleKey = leg.product?.human_name?.trim().toLowerCase();
        if (titleKey && migratedTitles.has(titleKey)) continue;
        seenKeys.add(leg.gamekey);
        mergedBundles.push(leg);
      }
    }

    const hasChecksums = Boolean(
      jsonChecksums &&
        typeof jsonChecksums === "object" &&
        !Array.isArray(jsonChecksums) &&
        Object.keys(jsonChecksums).length > 0,
    );
    const activeTroves = Array.isArray(jsonTroves) ? jsonTroves : [];
    const retiredTroves = Array.isArray(jsonRetiredTroves)
      ? jsonRetiredTroves
      : [];
    const failedList = Array.isArray(jsonFailed) ? jsonFailed : [];

    const hasAnyLegacyData = mergedBundles.length > 0 ||
      hasChecksums ||
      activeTroves.length > 0 ||
      retiredTroves.length > 0 ||
      failedList.length > 0;

    if (!hasAnyLegacyData) {
      this.setMeta("json_migration_checked", new Date().toISOString());
      return {
        migrated: false,
        bundles: 0,
        checksums: 0,
        troves: 0,
        failed: 0,
      };
    }

    let bundlesCount = 0;
    let checksumsCount = 0;
    let trovesCount = 0;
    let failedCount = 0;

    this.db.exec("BEGIN");
    try {
      if (mergedBundles.length > 0) {
        const res = syncBundlesInTx(this.db, mergedBundles, undefined, false);
        bundlesCount = res.bundlesSynced;
      }
      if (hasChecksums && jsonChecksums) {
        checksumsCount = syncChecksumsInTx(this.db, jsonChecksums, false);
      }
      if (activeTroves.length > 0 || retiredTroves.length > 0) {
        trovesCount = syncTrovesInTx(this.db, activeTroves, retiredTroves);
      }
      if (failedList.length > 0) {
        failedCount = saveFailedDownloadsInTx(this.db, failedList);
      }
      this.setMeta("json_migrated_at", new Date().toISOString());
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return {
      migrated: true,
      bundles: bundlesCount,
      checksums: checksumsCount,
      troves: trovesCount,
      failed: failedCount,
    };
  }

  close(): void {
    if (this.closed) return;
    this.checkpointAndOptimize();
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // ignore close errors
    }
  }
}

/**
 * Opens `<downloadFolder>/library.db` as the primary SQLite WAL + FTS5 state store,
 * automatically running a one-time lossless migration from any existing legacy JSON caches.
 */
export async function openLibraryStateStore(
  downloadFolder: string,
  opts?: { skipMigration?: boolean },
): Promise<LibraryStateStore> {
  await ensureDirCached(downloadFolder);
  const db = openCatalogDb(downloadFolder);
  const store = new LibraryStateStore(downloadFolder, db);
  if (!opts?.skipMigration) {
    await store.migrateFromLegacyJsonIfNeeded();
  }
  return store;
}

/**
 * Combined single-transaction sync for bundles, checksums, and troves into `<downloadFolder>/library.db`.
 */
export async function syncCatalogToSqlite(
  downloadFolder: string,
  payload: {
    bundles?: Bundle[];
    checksums?: Record<string, Checksums>;
    troves?: Trove[];
    retiredTroves?: Trove[];
    filteredItems?: DownloadInfo[];
    pruneMissing?: boolean;
  },
): Promise<{
  bundlesSynced: number;
  bundlesSkipped: number;
  itemsSynced: number;
  checksumsSynced: number;
  trovesSynced: number;
}> {
  await ensureDirCached(downloadFolder);
  const db = openCatalogDb(downloadFolder);
  try {
    let bundlesSynced = 0;
    let bundlesSkipped = 0;
    let itemsSynced = 0;
    let checksumsSynced = 0;
    let trovesSynced = 0;
    const prune = payload.pruneMissing ?? true;

    db.exec("BEGIN");
    try {
      if (payload.bundles && payload.bundles.length > 0) {
        const res = syncBundlesInTx(
          db,
          payload.bundles,
          payload.filteredItems,
          prune,
        );
        bundlesSynced = res.bundlesSynced;
        bundlesSkipped = res.bundlesSkipped;
        itemsSynced = res.itemsSynced;
      }
      if (payload.checksums) {
        checksumsSynced = syncChecksumsInTx(db, payload.checksums, prune);
      }
      if (
        (payload.troves && payload.troves.length > 0) ||
        (payload.retiredTroves && payload.retiredTroves.length > 0)
      ) {
        trovesSynced = syncTrovesInTx(
          db,
          payload.troves ?? [],
          payload.retiredTroves,
        );
      }
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
        .run("last_sync_at", new Date().toISOString());
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    return {
      bundlesSynced,
      bundlesSkipped,
      itemsSynced,
      checksumsSynced,
      trovesSynced,
    };
  } finally {
    db.close();
  }
}

export async function syncBundlesToSqlite(
  downloadFolder: string,
  bundles: Bundle[],
  pruneMissing = true,
): Promise<
  { bundlesSynced: number; itemsSynced: number; bundlesSkipped: number }
> {
  const res = await syncCatalogToSqlite(downloadFolder, {
    bundles,
    pruneMissing,
  });
  return {
    bundlesSynced: res.bundlesSynced,
    itemsSynced: res.itemsSynced,
    bundlesSkipped: res.bundlesSkipped,
  };
}

export async function syncChecksumsToSqlite(
  downloadFolder: string,
  checksums: Record<string, Checksums>,
  pruneMissing = true,
): Promise<number> {
  const res = await syncCatalogToSqlite(downloadFolder, {
    checksums,
    pruneMissing,
  });
  return res.checksumsSynced;
}

export interface SqliteSearchHit {
  gamekey: string;
  bundleTitle: string;
  created: string;
  name: string;
  publisher: string;
  formats: string;
  platform: string;
  fileSize: number;
  localPath: string;
  itemIndex?: number;
}

function parseItemIndexFromId(id: string): number | undefined {
  const idxPos = id.lastIndexOf("::");
  if (idxPos === -1) return undefined;
  const parsed = Number(id.slice(idxPos + 2));
  return Number.isInteger(parsed) && parsed >= 0 ? parsed + 1 : undefined;
}

function buildFtsQuery(trimmed: string): string {
  return trimmed
    .split(/\s+/)
    .filter(Boolean)
    .map((tok) => `"${tok.replaceAll('"', '""')}"*`)
    .join(" ");
}

function isPlainSubstringPattern(pattern?: string): boolean {
  if (!pattern) return false;
  return !/[\\^$*+?.()|[\]{}]/.test(pattern);
}

function runSqliteSearch(
  db: DatabaseSync,
  query: string,
  limitOrOptions: number | (Partial<Options> & { limit?: number }) = 100,
): SqliteSearchHit[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const opts = typeof limitOrOptions === "number"
    ? { limit: limitOrOptions }
    : limitOrOptions;
  const limit = Math.max(1, opts.limit ?? 100);
  const filters = compileItemFilters(opts);

  try {
    const ftsQuery = buildFtsQuery(trimmed);
    const whereClauses: string[] = ["items_fts MATCH ?"];
    const params: Array<string | number> = [ftsQuery];

    // Push exact SQL predicates down to SQLite before LIMIT using COLLATE NOCASE index
    const bundleKeySet = parseBundleKeys(opts.bundleKey);
    if (bundleKeySet && bundleKeySet.size > 0) {
      const keys = [...bundleKeySet];
      whereClauses.push(
        `i.gamekey COLLATE NOCASE IN (${keys.map(() => "?").join(", ")})`,
      );
      params.push(...keys);
    }
    if (opts.publisher && isPlainSubstringPattern(opts.publisher)) {
      whereClauses.push("i.publisher LIKE ? ESCAPE '\\'");
      const escaped = opts.publisher
        .replaceAll("\\", "\\\\")
        .replaceAll("%", "\\%")
        .replaceAll("_", "\\_");
      params.push(`%${escaped}%`);
    }
    // Use generous +/-1 day SQL pre-filter so timezone offsets never get prematurely dropped;
    // exact Date comparison runs in JS right below.
    const sinceDate = parseDateOption(opts.since, false);
    if (sinceDate) {
      const paddedSince = new Date(sinceDate.getTime() - 86_400_000)
        .toISOString();
      whereClauses.push("(i.created = '' OR i.created >= ?)");
      params.push(paddedSince);
    }
    const beforeDate = parseDateOption(opts.before, true);
    if (beforeDate) {
      const paddedBefore = new Date(beforeDate.getTime() + 86_400_000)
        .toISOString();
      whereClauses.push("(i.created = '' OR i.created <= ?)");
      params.push(paddedBefore);
    }

    const needsJsFilter = Boolean(
      opts.filter ||
        opts.exclude ||
        (opts.publisher && !isPlainSubstringPattern(opts.publisher)) ||
        sinceDate ||
        beforeDate,
    );
    const fetchCap = needsJsFilter ? Math.max(limit * 20, 5000) : limit;
    params.push(fetchCap);

    const stmt = db.prepare(`
      SELECT i.id, i.gamekey, i.bundle_title, i.created, i.name, i.publisher, i.formats, i.platform, i.file_size, i.local_path
      FROM items_fts f
      JOIN items i ON i.rowid = f.rowid
      WHERE ${whereClauses.join(" AND ")}
      ORDER BY rank
      LIMIT ?
    `);
    const rows = stmt.all(...params) as Array<{
      id: string;
      gamekey: string;
      bundle_title: string;
      created: string;
      name: string;
      publisher: string;
      formats: string;
      platform: string;
      file_size: number;
      local_path: string;
    }>;

    const results: SqliteSearchHit[] = [];
    for (const r of rows) {
      const gamekey = String(r.gamekey ?? "");
      const bundleTitle = String(r.bundle_title ?? "");
      const created = String(r.created ?? "");
      const name = String(r.name ?? "");
      const publisher = String(r.publisher ?? "");
      if (!filters.matchesBundleKey(gamekey)) continue;
      if (!filters.matchesPublisher(publisher)) continue;
      if (!filters.matchesText(bundleTitle, name, publisher)) continue;
      if (created) {
        const dt = new Date(created);
        if (!isNaN(dt.getTime()) && !filters.matchesDate(dt)) continue;
      }
      results.push({
        gamekey,
        bundleTitle,
        created,
        name,
        publisher,
        formats: String(r.formats ?? ""),
        platform: String(r.platform ?? ""),
        fileSize: Number(r.file_size ?? 0),
        localPath: String(r.local_path ?? ""),
        itemIndex: parseItemIndexFromId(String(r.id ?? "")),
      });
      if (results.length >= limit) break;
    }
    return results;
  } catch {
    return [];
  }
}

function runSqliteKeySearch(
  db: DatabaseSync,
  query: string,
  limitOrOptions: number | (Partial<Options> & { limit?: number }) = 100,
): SqliteKeySearchHit[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const opts = typeof limitOrOptions === "number"
    ? { limit: limitOrOptions }
    : limitOrOptions;
  // Unredeemed game keys have no publisher column; skip when `--publisher` filter is active
  if (opts.publisher) return [];
  const limit = Math.max(1, opts.limit ?? 100);
  const filters = compileItemFilters(opts);

  try {
    const ftsQuery = buildFtsQuery(trimmed);
    const whereClauses: string[] = ["unredeemed_keys_fts MATCH ?"];
    const params: Array<string | number> = [ftsQuery];

    const bundleKeySet = parseBundleKeys(opts.bundleKey);
    if (bundleKeySet && bundleKeySet.size > 0) {
      const keys = [...bundleKeySet];
      whereClauses.push(
        `k.gamekey COLLATE NOCASE IN (${keys.map(() => "?").join(", ")})`,
      );
      params.push(...keys);
    }
    const sinceDate = parseDateOption(opts.since, false);
    if (sinceDate) {
      const paddedSince = new Date(sinceDate.getTime() - 86_400_000)
        .toISOString();
      whereClauses.push("(k.created = '' OR k.created >= ?)");
      params.push(paddedSince);
    }
    const beforeDate = parseDateOption(opts.before, true);
    if (beforeDate) {
      const paddedBefore = new Date(beforeDate.getTime() + 86_400_000)
        .toISOString();
      whereClauses.push("(k.created = '' OR k.created <= ?)");
      params.push(paddedBefore);
    }

    const fetchCap = filters.hasSubsetFilter
      ? Math.max(limit * 10, 2000)
      : limit;
    params.push(fetchCap);

    const stmt = db.prepare(`
      SELECT k.gamekey, k.bundle_title, k.created, k.key_name, k.platform
      FROM unredeemed_keys_fts f
      JOIN unredeemed_keys k ON k.rowid = f.rowid
      WHERE ${whereClauses.join(" AND ")}
      ORDER BY rank
      LIMIT ?
    `);
    const rows = stmt.all(...params) as Array<{
      gamekey: string;
      bundle_title: string;
      created: string;
      key_name: string;
      platform: string;
    }>;
    const out: SqliteKeySearchHit[] = [];
    for (const r of rows) {
      if (!filters.matchesBundleKey(r.gamekey)) continue;
      if (!filters.matchesText(r.bundle_title, r.key_name)) continue;
      if (r.created) {
        const dt = new Date(r.created);
        if (!isNaN(dt.getTime()) && !filters.matchesDate(dt)) continue;
      }
      out.push({
        gamekey: r.gamekey,
        bundleTitle: r.bundle_title,
        created: r.created,
        keyName: r.key_name,
        platform: r.platform,
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Performs a fast FTS5 full-text search over `<downloadFolder>/library.db` with full
 * CLI filter parity (`--bundle-key`, `--publisher`, `--exclude`, `--since`, `--before`).
 */
export function searchSqliteCatalog(
  downloadFolder: string,
  query: string,
  limitOrOptions: number | (Partial<Options> & { limit?: number }) = 100,
): SqliteSearchHit[] {
  if (!query.trim()) return [];
  const dbPath = resolve(downloadFolder, SQLITE_CATALOG_FILENAME);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000;");
  } catch {
    return [];
  }
  try {
    return runSqliteSearch(db, query, limitOrOptions);
  } finally {
    db.close();
  }
}

/**
 * Fast read-only check for whether `<downloadFolder>/library.db` contains at least
 * one cached bundle or trove row (avoids treating an empty 40 KiB SQLite schema as populated).
 */
export function hasSqliteCachedCatalog(
  downloadFolder: string,
  kind: "bundles" | "troves" = "bundles",
): boolean {
  const dbPath = resolve(downloadFolder, SQLITE_CATALOG_FILENAME);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 2000;");
    const sql = kind === "troves"
      ? "SELECT 1 AS ok FROM troves LIMIT 1"
      : "SELECT 1 AS ok FROM bundles LIMIT 1";
    const row = db.prepare(sql).get() as { ok?: number } | undefined;
    return row?.ok === 1;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Returns the number of pending failed downloads stored in `library.db`,
 * or `undefined` if `library.db` does not exist or cannot be read.
 */
export function getSqliteFailedCount(
  downloadFolder: string,
): number | undefined {
  const dbPath = resolve(downloadFolder, SQLITE_CATALOG_FILENAME);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 2000;");
    const row = db.prepare("SELECT COUNT(*) AS c FROM failed_downloads")
      .get() as { c?: number } | undefined;
    return Number(row?.c ?? 0);
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Runs `PRAGMA wal_checkpoint(TRUNCATE)` on `<downloadFolder>/library.db` for `doctor --fix`.
 */
export function checkpointSqliteWal(downloadFolder: string): boolean {
  const dbPath = resolve(downloadFolder, SQLITE_CATALOG_FILENAME);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.exec("PRAGMA optimize;");
    return true;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Runs `PRAGMA quick_check` on `<downloadFolder>/library.db` for `doctor` diagnostics.
 */
export async function checkSqliteIntegrity(
  downloadFolder: string,
): Promise<{ exists: boolean; ok: boolean; detail: string }> {
  const dbPath = resolve(downloadFolder, SQLITE_CATALOG_FILENAME);
  try {
    const st = await Deno.stat(dbPath);
    if (!st.isFile) {
      return { exists: false, ok: true, detail: "Not present" };
    }
  } catch {
    return { exists: false, ok: true, detail: "Not present" };
  }

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000;");
    const row = db.prepare("PRAGMA quick_check").get() as
      | { quick_check?: string }
      | undefined;
    const status = String(row?.quick_check ?? "");
    if (status.toLowerCase() === "ok") {
      const bCount = (db.prepare("SELECT COUNT(*) AS c FROM bundles").get() as {
        c?: number;
      })?.c ?? 0;
      const iCount = (db.prepare("SELECT COUNT(*) AS c FROM items").get() as {
        c?: number;
      })?.c ?? 0;
      const cCount =
        (db.prepare("SELECT COUNT(*) AS c FROM checksums").get() as {
          c?: number;
        })?.c ?? 0;
      return {
        exists: true,
        ok: true,
        detail:
          `Healthy (${bCount} bundles, ${iCount} items, ${cCount} checksums)`,
      };
    }
    return {
      exists: true,
      ok: false,
      detail: `SQLite quick_check failed: ${status}`,
    };
  } catch (err) {
    return {
      exists: true,
      ok: false,
      detail: `SQLite unreadable: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}
