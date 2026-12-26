import { DatabaseSync } from "node:sqlite";
import { resolve } from "@std/path";
import { ensureDirCached, getRawChecksumCache } from "./fsStore.ts";
import { isMigratedPlatformKey } from "./generic.ts";
import { Bundle, Checksums } from "../types/bundle.ts";

export const SQLITE_CATALOG_FILENAME = "library.db";

function openCatalogDb(downloadFolder: string): DatabaseSync {
  const dbPath = resolve(downloadFolder, SQLITE_CATALOG_FILENAME);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS bundles (
      gamekey TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      created TEXT,
      category TEXT,
      claimed INTEGER NOT NULL DEFAULT 1,
      choices_remaining INTEGER NOT NULL DEFAULT 0,
      is_legacy INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY,
      gamekey TEXT NOT NULL,
      bundle_title TEXT NOT NULL,
      machine_name TEXT NOT NULL,
      name TEXT NOT NULL,
      publisher TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL DEFAULT '',
      formats TEXT NOT NULL DEFAULT '',
      file_size INTEGER NOT NULL DEFAULT 0
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
      gamekey UNINDEXED,
      bundle_title,
      name,
      publisher,
      formats
    );
    CREATE TABLE IF NOT EXISTS checksums (
      cache_key TEXT PRIMARY KEY,
      sha1 TEXT,
      md5 TEXT,
      verified_size INTEGER,
      verified_mtime INTEGER,
      hash_errors INTEGER,
      failed_api_hash TEXT,
      accepted_api_mismatch INTEGER
    );
  `);
  return db;
}

/**
 * Mirrors bundle & item metadata into `<downloadFolder>/library.db` (SQLite WAL + FTS5 index)
 * for instant full-text search and future GUI queries.
 */
export async function syncBundlesToSqlite(
  downloadFolder: string,
  bundles: Bundle[],
): Promise<{ bundlesSynced: number; itemsSynced: number }> {
  await ensureDirCached(downloadFolder);
  const db = openCatalogDb(downloadFolder);
  let itemsSynced = 0;
  try {
    const nowIso = new Date().toISOString();
    const upsertBundle = db.prepare(`
      INSERT OR REPLACE INTO bundles
        (gamekey, title, created, category, claimed, choices_remaining, is_legacy, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const deleteBundleItems = db.prepare("DELETE FROM items WHERE gamekey = ?");
    const deleteBundleFts = db.prepare(
      "DELETE FROM items_fts WHERE gamekey = ?",
    );
    const insertItem = db.prepare(`
      INSERT OR REPLACE INTO items
        (id, gamekey, bundle_title, machine_name, name, publisher, platform, formats, file_size)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFts = db.prepare(`
      INSERT INTO items_fts (gamekey, bundle_title, name, publisher, formats)
      VALUES (?, ?, ?, ?, ?)
    `);

    db.exec("BEGIN");
    try {
      for (const b of bundles) {
        if (!b?.gamekey) continue;
        const title = b.product?.human_name ?? b.gamekey;
        upsertBundle.run(
          b.gamekey,
          title,
          b.created ?? "",
          b.product?.category ?? "",
          b.claimed === false ? 0 : 1,
          b.choices_remaining ?? 0,
          isMigratedPlatformKey(b.gamekey) ? 0 : 1,
          nowIso,
        );
        deleteBundleItems.run(b.gamekey);
        deleteBundleFts.run(b.gamekey);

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
          const itemId = `${b.gamekey}::${sp.machine_name || idx}`;
          insertItem.run(
            itemId,
            b.gamekey,
            title,
            sp.machine_name ?? "",
            sp.human_name ?? "",
            publisher,
            platStr,
            fmtStr,
            totalSize,
          );
          insertFts.run(
            b.gamekey,
            title,
            sp.human_name ?? "",
            publisher,
            fmtStr,
          );
          itemsSynced++;
        }
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    return { bundlesSynced: bundles.length, itemsSynced };
  } finally {
    db.close();
  }
}

/**
 * Mirrors `checksums` into `<downloadFolder>/library.db` in a single transaction.
 */
export async function syncChecksumsToSqlite(
  downloadFolder: string,
  checksums: Record<string, Checksums>,
): Promise<number> {
  await ensureDirCached(downloadFolder);
  const raw = getRawChecksumCache(checksums);
  const entries = Object.entries(raw);
  const db = openCatalogDb(downloadFolder);
  try {
    const upsert = db.prepare(`
      INSERT OR REPLACE INTO checksums
        (cache_key, sha1, md5, verified_size, verified_mtime, hash_errors, failed_api_hash, accepted_api_mismatch)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    db.exec("BEGIN");
    try {
      for (const [key, entry] of entries) {
        if (!entry) continue;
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
        );
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    return entries.length;
  } finally {
    db.close();
  }
}

export interface SqliteSearchHit {
  gamekey: string;
  bundleTitle: string;
  name: string;
  publisher: string;
  formats: string;
}

/**
 * Performs a fast FTS5 full-text search over `<downloadFolder>/library.db`.
 */
export function searchSqliteCatalog(
  downloadFolder: string,
  query: string,
  limit = 100,
): SqliteSearchHit[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const dbPath = resolve(downloadFolder, SQLITE_CATALOG_FILENAME);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return [];
  }
  try {
    // Quote each token as a safe FTS5 prefix query (`"tok"*`) so special chars never break MATCH syntax
    const ftsQuery = trimmed
      .split(/\s+/)
      .filter(Boolean)
      .map((tok) => `"${tok.replaceAll('"', '""')}"*`)
      .join(" ");
    const stmt = db.prepare(`
      SELECT gamekey, bundle_title, name, publisher, formats
      FROM items_fts
      WHERE items_fts MATCH ?
      ORDER BY rank
      LIMIT ?
    `);
    const rows = stmt.all(ftsQuery, Math.max(1, limit)) as Array<{
      gamekey: string;
      bundle_title: string;
      name: string;
      publisher: string;
      formats: string;
    }>;
    return rows.map((r) => ({
      gamekey: String(r.gamekey ?? ""),
      bundleTitle: String(r.bundle_title ?? ""),
      name: String(r.name ?? ""),
      publisher: String(r.publisher ?? ""),
      formats: String(r.formats ?? ""),
    }));
  } finally {
    db.close();
  }
}
