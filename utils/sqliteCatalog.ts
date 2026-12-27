import { DatabaseSync } from "node:sqlite";
import { resolve } from "@std/path";
import { ensureDirCached, getRawChecksumCache } from "./fsStore.ts";
import { compileItemFilters, isMigratedPlatformKey } from "./generic.ts";
import { crc32 } from "./hasher.ts";
import { Bundle, Checksums } from "../types/bundle.ts";
import { DownloadInfo, Options } from "../types/general.ts";
import { Trove } from "../types/trove.ts";

export const SQLITE_CATALOG_FILENAME = "library.db";
const SCHEMA_VERSION = 2;
const utf8Encoder = new TextEncoder();

function computeBundleDigest(bundle: Bundle): string {
  const summary = JSON.stringify({
    k: bundle.gamekey,
    t: bundle.product?.human_name ?? "",
    c: bundle.created ?? "",
    u: bundle.updated_at ?? "",
    cl: bundle.claimed,
    cr: bundle.choices_remaining ?? 0,
    s: (bundle.subproducts ?? []).map((sp) => [
      sp.machine_name,
      sp.human_name,
      sp.payee?.human_name ?? "",
      (sp.downloads ?? []).map((dl) => [
        dl.platform,
        (dl.download_struct ?? []).map((
          st,
        ) => [st.name ?? "", st.file_size ?? 0]),
      ]),
    ]),
  });
  return crc32(utf8Encoder.encode(summary)).toString(16);
}

function openCatalogDb(downloadFolder: string): DatabaseSync {
  const dbPath = resolve(downloadFolder, SQLITE_CATALOG_FILENAME);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
  `);

  const verRow = db.prepare("PRAGMA user_version").get() as
    | { user_version?: number }
    | undefined;
  const currentVersion = Number(verRow?.user_version ?? 0);

  if (currentVersion < SCHEMA_VERSION) {
    // Rebuild cleanly to v2 schema (indexed `items(gamekey)`, external-content FTS5, `bundle_hash`, `troves`, `meta`)
    db.exec(`
      DROP TRIGGER IF EXISTS items_ai;
      DROP TRIGGER IF EXISTS items_ad;
      DROP TRIGGER IF EXISTS items_au;
      DROP TABLE IF EXISTS items_fts;
      DROP TABLE IF EXISTS items;
      DROP TABLE IF EXISTS bundles;
      DROP TABLE IF EXISTS checksums;
      DROP TABLE IF EXISTS troves;
      DROP TABLE IF EXISTS meta;

      CREATE TABLE meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE bundles (
        gamekey TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        created TEXT,
        updated_at TEXT NOT NULL,
        category TEXT,
        claimed INTEGER NOT NULL DEFAULT 1,
        choices_remaining INTEGER NOT NULL DEFAULT 0,
        is_legacy INTEGER NOT NULL DEFAULT 0,
        bundle_hash TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE items (
        id TEXT PRIMARY KEY,
        gamekey TEXT NOT NULL,
        bundle_title TEXT NOT NULL,
        created TEXT NOT NULL DEFAULT '',
        machine_name TEXT NOT NULL,
        name TEXT NOT NULL,
        publisher TEXT NOT NULL DEFAULT '',
        platform TEXT NOT NULL DEFAULT '',
        formats TEXT NOT NULL DEFAULT '',
        file_size INTEGER NOT NULL DEFAULT 0,
        local_path TEXT NOT NULL DEFAULT '',
        downloaded INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX idx_items_gamekey ON items(gamekey);

      CREATE VIRTUAL TABLE items_fts USING fts5(
        gamekey UNINDEXED,
        bundle_title,
        name,
        publisher,
        formats,
        content='items',
        content_rowid='rowid'
      );

      CREATE TRIGGER items_ai AFTER INSERT ON items BEGIN
        INSERT INTO items_fts(rowid, gamekey, bundle_title, name, publisher, formats)
        VALUES (new.rowid, new.gamekey, new.bundle_title, new.name, new.publisher, new.formats);
      END;

      CREATE TRIGGER items_ad AFTER DELETE ON items BEGIN
        INSERT INTO items_fts(items_fts, rowid, gamekey, bundle_title, name, publisher, formats)
        VALUES ('delete', old.rowid, old.gamekey, old.bundle_title, old.name, old.publisher, old.formats);
      END;

      CREATE TRIGGER items_au AFTER UPDATE ON items BEGIN
        INSERT INTO items_fts(items_fts, rowid, gamekey, bundle_title, name, publisher, formats)
        VALUES ('delete', old.rowid, old.gamekey, old.bundle_title, old.name, old.publisher, old.formats);
        INSERT INTO items_fts(rowid, gamekey, bundle_title, name, publisher, formats)
        VALUES (new.rowid, new.gamekey, new.bundle_title, new.name, new.publisher, new.formats);
      END;

      CREATE TABLE checksums (
        cache_key TEXT PRIMARY KEY,
        sha1 TEXT,
        md5 TEXT,
        verified_size INTEGER,
        verified_mtime INTEGER,
        hash_errors INTEGER,
        failed_api_hash TEXT,
        accepted_api_mismatch INTEGER,
        embedded_comic_info INTEGER,
        original_api_hash TEXT
      );

      CREATE TABLE troves (
        machine_name TEXT PRIMARY KEY,
        human_name TEXT NOT NULL,
        publisher TEXT NOT NULL DEFAULT '',
        date_added INTEGER NOT NULL DEFAULT 0,
        platforms TEXT NOT NULL DEFAULT ''
      );

      PRAGMA user_version = ${SCHEMA_VERSION};
    `);
  }

  return db;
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
      .all() as Array<{
        gamekey: string;
        bundle_hash: string;
      }>
  ) {
    existingHashes.set(row.gamekey, row.bundle_hash);
  }

  const localPathByKey = new Map<string, string>();
  if (filteredItems) {
    for (const d of filteredItems) {
      if (d.gameKey && d.machineName) {
        localPathByKey.set(`${d.gameKey}::${d.machineName}`, d.filePath);
      }
    }
  }

  const upsertBundle = db.prepare(`
    INSERT OR REPLACE INTO bundles
      (gamekey, title, created, updated_at, category, claimed, choices_remaining, is_legacy, bundle_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const deleteBundleItems = db.prepare("DELETE FROM items WHERE gamekey = ?");
  const deleteBundleRow = db.prepare("DELETE FROM bundles WHERE gamekey = ?");
  const insertItem = db.prepare(`
    INSERT OR REPLACE INTO items
      (id, gamekey, bundle_title, created, machine_name, name, publisher, platform, formats, file_size, local_path, downloaded)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const liveKeys = new Set<string>();
  let bundlesSynced = 0;
  let bundlesSkipped = 0;
  let itemsSynced = 0;

  for (const b of bundles) {
    if (!b?.gamekey) continue;
    liveKeys.add(b.gamekey);
    const digest = computeBundleDigest(b);
    if (existingHashes.get(b.gamekey) === digest && !filteredItems) {
      bundlesSkipped++;
      continue;
    }

    const title = b.product?.human_name ?? b.gamekey;
    const isClaimed = b.claimed !== false &&
      (b.choices_remaining ?? 0) === 0;
    upsertBundle.run(
      b.gamekey,
      title,
      b.created ?? "",
      b.updated_at ?? nowIso,
      b.product?.category ?? "",
      isClaimed ? 1 : 0,
      b.choices_remaining ?? 0,
      isMigratedPlatformKey(b.gamekey) ? 0 : 1,
      digest,
    );
    deleteBundleItems.run(b.gamekey);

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
      const platStr = [...platforms].join(",");
      const fmtStr = [...formats].join(",");
      // Include `idx` so duplicate `machine_name` entries in a bundle stay 1:1 with FTS5
      const itemId = `${b.gamekey}::${sp.machine_name || "item"}::${idx}`;
      const localPath =
        localPathByKey.get(`${b.gamekey}::${sp.machine_name}`) ??
          "";
      insertItem.run(
        itemId,
        b.gamekey,
        title,
        b.created ?? "",
        sp.machine_name ?? "",
        sp.human_name ?? "",
        publisher,
        platStr,
        fmtStr,
        totalSize,
        localPath,
        0,
      );
      itemsSynced++;
    }
    bundlesSynced++;
  }

  if (pruneMissing) {
    for (const oldKey of existingHashes.keys()) {
      if (!liveKeys.has(oldKey)) {
        deleteBundleItems.run(oldKey);
        deleteBundleRow.run(oldKey);
      }
    }
  }

  return { bundlesSynced, itemsSynced, bundlesSkipped };
}

function syncChecksumsInTx(
  db: DatabaseSync,
  checksums: Record<string, Checksums>,
  pruneMissing = true,
): number {
  const raw = getRawChecksumCache(checksums);
  const entries = Object.entries(raw);
  const upsert = db.prepare(`
    INSERT OR REPLACE INTO checksums
      (cache_key, sha1, md5, verified_size, verified_mtime, hash_errors, failed_api_hash, accepted_api_mismatch, embedded_comic_info, original_api_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const deleteKey = db.prepare("DELETE FROM checksums WHERE cache_key = ?");

  const liveKeys = new Set<string>();
  for (const [key, entry] of entries) {
    if (!entry) continue;
    liveKeys.add(key);
    upsert.run(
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
    );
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

function syncTrovesInTx(db: DatabaseSync, troves: Trove[]): number {
  const upsert = db.prepare(`
    INSERT OR REPLACE INTO troves (machine_name, human_name, publisher, date_added, platforms)
    VALUES (?, ?, ?, ?, ?)
  `);
  let count = 0;
  for (const t of troves) {
    if (!t?.machine_name) continue;
    const platforms = Object.keys(t.downloads ?? {}).join(",");
    upsert.run(
      t.machine_name,
      t["human-name"] ?? t.machine_name,
      t.publishers?.[0]?.["publisher-name"] ?? "",
      Number(t["date-added"] ?? 0) || 0,
      platforms,
    );
    count++;
  }
  return count;
}

/**
 * Combined single-transaction sync for bundles, checksums, and troves into `<downloadFolder>/library.db`
 * (eliminates opening/closing SQLite multiple times per CLI run).
 */
export async function syncCatalogToSqlite(
  downloadFolder: string,
  payload: {
    bundles?: Bundle[];
    checksums?: Record<string, Checksums>;
    troves?: Trove[];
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
      if (payload.troves && payload.troves.length > 0) {
        trovesSynced = syncTrovesInTx(db, payload.troves);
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

/**
 * Mirrors bundle & item metadata into `<downloadFolder>/library.db` (SQLite WAL + FTS5 index).
 */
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

/**
 * Mirrors `checksums` into `<downloadFolder>/library.db` in a single transaction,
 * pruning stale removed keys.
 */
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
  const trimmed = query.trim();
  if (!trimmed) return [];
  const opts = typeof limitOrOptions === "number"
    ? { limit: limitOrOptions }
    : limitOrOptions;
  const limit = Math.max(1, opts.limit ?? 100);
  const filters = compileItemFilters(opts);

  const dbPath = resolve(downloadFolder, SQLITE_CATALOG_FILENAME);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000;");
  } catch {
    return [];
  }
  try {
    const ftsQuery = trimmed
      .split(/\s+/)
      .filter(Boolean)
      .map((tok) => `"${tok.replaceAll('"', '""')}"*`)
      .join(" ");
    const stmt = db.prepare(`
      SELECT i.gamekey, i.bundle_title, i.created, i.name, i.publisher, i.formats, i.platform, i.file_size, i.local_path
      FROM items_fts f
      JOIN items i ON i.rowid = f.rowid
      WHERE items_fts MATCH ?
      ORDER BY rank
      LIMIT ?
    `);
    // Over-fetch slightly when post-filters are active so `limit` still fills nicely
    const fetchCap = filters.hasSubsetFilter ? Math.max(limit * 5, 500) : limit;
    const rows = stmt.all(ftsQuery, fetchCap) as Array<{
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
      });
      if (results.length >= limit) break;
    }
    return results;
  } catch {
    return [];
  } finally {
    db.close();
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
      return {
        exists: true,
        ok: true,
        detail: `Healthy (${bCount} bundles, ${iCount} items indexed)`,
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
