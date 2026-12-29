import { DatabaseSync } from "node:sqlite";
import { resolve } from "@std/path";
import { Bundle } from "../types/bundle.ts";

export const SQLITE_CATALOG_FILENAME = "library.db";
export const SCHEMA_VERSION = 5;

export function extractUnredeemedKeyRows(
  b: Bundle,
): Array<{ id: string; keyName: string; platform: string }> {
  const out: Array<{ id: string; keyName: string; platform: string }> = [];
  const raw = b.product?.empty_tpkds;
  if (!raw) return out;
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i++) {
      const name = raw[i]?.human_name?.trim();
      if (name) {
        out.push({
          id: `${b.gamekey}::key::${i}`,
          keyName: name,
          platform: "",
        });
      }
    }
  } else if (typeof raw === "object") {
    let idx = 0;
    for (const [plat, names] of Object.entries(raw)) {
      if (!Array.isArray(names)) continue;
      for (const name of names) {
        if (typeof name === "string" && name.trim()) {
          out.push({
            id: `${b.gamekey}::key::${idx++}`,
            keyName: name.trim(),
            platform: plat,
          });
        }
      }
    }
  }
  return out;
}

function ensureColumnExists(
  db: DatabaseSync,
  table: string,
  column: string,
  ddlType: string,
): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name?: string;
  }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddlType}`);
  }
}

function createV4SupplementalTables(db: DatabaseSync): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_bundles_legacy ON bundles(is_legacy);
    CREATE INDEX IF NOT EXISTS idx_bundles_created ON bundles(created DESC);
    CREATE INDEX IF NOT EXISTS idx_troves_retired ON troves(retired);
    CREATE INDEX IF NOT EXISTS idx_items_gamekey_machine ON items(gamekey, machine_name);

    CREATE TABLE IF NOT EXISTS unredeemed_keys (
      id TEXT PRIMARY KEY,
      gamekey TEXT NOT NULL,
      bundle_title TEXT NOT NULL,
      created TEXT NOT NULL DEFAULT '',
      key_name TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_unredeemed_keys_gamekey ON unredeemed_keys(gamekey);

    CREATE VIRTUAL TABLE IF NOT EXISTS unredeemed_keys_fts USING fts5(
      gamekey UNINDEXED,
      bundle_title,
      key_name,
      content='unredeemed_keys',
      content_rowid='rowid'
    );

    CREATE TRIGGER IF NOT EXISTS unredeemed_keys_ai AFTER INSERT ON unredeemed_keys BEGIN
      INSERT INTO unredeemed_keys_fts(rowid, gamekey, bundle_title, key_name)
      VALUES (new.rowid, new.gamekey, new.bundle_title, new.key_name);
    END;

    CREATE TRIGGER IF NOT EXISTS unredeemed_keys_ad AFTER DELETE ON unredeemed_keys BEGIN
      INSERT INTO unredeemed_keys_fts(unredeemed_keys_fts, rowid, gamekey, bundle_title, key_name)
      VALUES ('delete', old.rowid, old.gamekey, old.bundle_title, old.key_name);
    END;

    CREATE TRIGGER IF NOT EXISTS unredeemed_keys_au AFTER UPDATE OF gamekey, bundle_title, key_name ON unredeemed_keys BEGIN
      INSERT INTO unredeemed_keys_fts(unredeemed_keys_fts, rowid, gamekey, bundle_title, key_name)
      VALUES ('delete', old.rowid, old.gamekey, old.bundle_title, old.key_name);
      INSERT INTO unredeemed_keys_fts(rowid, gamekey, bundle_title, key_name)
      VALUES (new.rowid, new.gamekey, new.bundle_title, new.key_name);
    END;

    CREATE TABLE IF NOT EXISTS trash_entries (
      trash_rel_path TEXT PRIMARY KEY,
      original_rel_path TEXT NOT NULL,
      trashed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS run_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      command TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      exit_code INTEGER NOT NULL DEFAULT 0,
      bundles INTEGER NOT NULL DEFAULT 0,
      downloaded INTEGER NOT NULL DEFAULT 0,
      downloaded_bytes INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      summary_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_run_history_started ON run_history(started_at DESC);
  `);
}

function createV5TablesAndTriggers(db: DatabaseSync): void {
  // Narrow `items_au` to indexed FTS5 columns ONLY so `UPDATE items SET local_path = ?, downloaded = 1`
  // triggers ZERO FTS5 deletes/inserts (massive QLC write-amplification reduction!).
  db.exec(`
    DROP TRIGGER IF EXISTS items_au;
    CREATE TRIGGER items_au AFTER UPDATE OF gamekey, bundle_title, name, publisher, formats ON items BEGIN
      INSERT INTO items_fts(items_fts, rowid, gamekey, bundle_title, name, publisher, formats)
      VALUES ('delete', old.rowid, old.gamekey, old.bundle_title, old.name, old.publisher, old.formats);
      INSERT INTO items_fts(rowid, gamekey, bundle_title, name, publisher, formats)
      VALUES (new.rowid, new.gamekey, new.bundle_title, new.name, new.publisher, new.formats);
    END;

    CREATE INDEX IF NOT EXISTS idx_items_gamekey_nocase ON items(gamekey COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_unredeemed_keys_gamekey_nocase ON unredeemed_keys(gamekey COLLATE NOCASE);

    CREATE TABLE IF NOT EXISTS file_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      gamekey TEXT NOT NULL,
      machine_name TEXT NOT NULL,
      item_name TEXT NOT NULL,
      bundle_title TEXT NOT NULL,
      event_type TEXT NOT NULL,
      old_format TEXT,
      new_format TEXT,
      old_hash TEXT,
      new_hash TEXT,
      old_size INTEGER,
      new_size INTEGER,
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_file_history_item ON file_history(gamekey, machine_name);
    CREATE INDEX IF NOT EXISTS idx_file_history_recorded ON file_history(recorded_at DESC);

    CREATE TABLE IF NOT EXISTS metadata_cache (
      cache_key TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      fetched_at TEXT NOT NULL
    );
  `);
}

function readUserVersion(db: DatabaseSync): number {
  const verRow = db.prepare("PRAGMA user_version").get() as
    | { user_version?: number }
    | undefined;
  return Number(verRow?.user_version ?? 0);
}

/**
 * Opens `<downloadFolder>/library.db` with `busy_timeout` BEFORE `journal_mode = WAL`
 * (preventing instant `SQLITE_BUSY` on concurrent processes) and performs atomic
 * `BEGIN IMMEDIATE` schema creation / non-destructive migrations up to v5.
 */
export function openCatalogDb(downloadFolder: string): DatabaseSync {
  const dbPath = resolve(downloadFolder, SQLITE_CATALOG_FILENAME);
  const db = new DatabaseSync(dbPath);
  // Set busy_timeout FIRST so journal_mode = WAL waits cleanly on concurrent readers/writers
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -16000;
  `);

  if (readUserVersion(db) >= SCHEMA_VERSION) {
    return db;
  }

  // Acquire write lock atomically via BEGIN IMMEDIATE and re-read user_version inside the TX
  db.exec("BEGIN IMMEDIATE");
  try {
    const currentVersion = readUserVersion(db);
    if (currentVersion < 3) {
      db.exec(`
        DROP TRIGGER IF EXISTS items_ai;
        DROP TRIGGER IF EXISTS items_ad;
        DROP TRIGGER IF EXISTS items_au;
        DROP TABLE IF EXISTS items_fts;
        DROP TABLE IF EXISTS items;
        DROP TABLE IF EXISTS bundles;
        DROP TABLE IF EXISTS checksums;
        DROP TABLE IF EXISTS troves;
        DROP TABLE IF EXISTS failed_downloads;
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
          bundle_hash TEXT NOT NULL DEFAULT '',
          raw_json TEXT NOT NULL DEFAULT '{}'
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
          original_api_hash TEXT,
          last_verified_at INTEGER,
          calibre_imported_at INTEGER,
          calibre_imported_hash TEXT
        );

        CREATE TABLE troves (
          machine_name TEXT PRIMARY KEY,
          human_name TEXT NOT NULL,
          publisher TEXT NOT NULL DEFAULT '',
          date_added INTEGER NOT NULL DEFAULT 0,
          platforms TEXT NOT NULL DEFAULT '',
          retired INTEGER NOT NULL DEFAULT 0,
          raw_json TEXT NOT NULL DEFAULT '{}'
        );

        CREATE TABLE failed_downloads (
          match_key TEXT PRIMARY KEY,
          file_name TEXT NOT NULL,
          bundle TEXT NOT NULL,
          game_key TEXT,
          machine_name TEXT,
          file_path TEXT,
          error TEXT NOT NULL,
          last_failed_at TEXT,
          attempts INTEGER NOT NULL DEFAULT 1,
          permanent INTEGER NOT NULL DEFAULT 0,
          next_retry_after TEXT
        );
      `);
      createV4SupplementalTables(db);
      createV5TablesAndTriggers(db);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    } else if (currentVersion < SCHEMA_VERSION) {
      if (currentVersion < 4) {
        ensureColumnExists(db, "checksums", "last_verified_at", "INTEGER");
        ensureColumnExists(db, "checksums", "calibre_imported_at", "INTEGER");
        ensureColumnExists(db, "checksums", "calibre_imported_hash", "TEXT");
        createV4SupplementalTables(db);

        const existingBundles = db.prepare(
          "SELECT gamekey, title, created, raw_json FROM bundles",
        ).all() as Array<{
          gamekey: string;
          title: string;
          created: string | null;
          raw_json: string;
        }>;
        const insertKey = db.prepare(`
          INSERT OR REPLACE INTO unredeemed_keys
            (id, gamekey, bundle_title, created, key_name, platform)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const row of existingBundles) {
          if (!row.raw_json || row.raw_json === "{}") continue;
          try {
            const parsed = JSON.parse(row.raw_json) as Bundle;
            for (const k of extractUnredeemedKeyRows(parsed)) {
              insertKey.run(
                k.id,
                row.gamekey,
                row.title,
                row.created ?? "",
                k.keyName,
                k.platform,
              );
            }
          } catch {
            // ignore malformed row
          }
        }
      }
      if (currentVersion < 5) {
        createV5TablesAndTriggers(db);
      }
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  return db;
}
