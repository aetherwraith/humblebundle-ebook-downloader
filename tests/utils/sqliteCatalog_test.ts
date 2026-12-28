import { assertEquals, assertExists } from "@std/assert";
import { join } from "@std/path";
import { exists } from "@std/fs";
import {
  checkSqliteIntegrity,
  hasDirtyChecksumChanges,
  openLibraryStateStore,
  searchSqliteCatalog,
  SQLITE_CATALOG_FILENAME,
  syncBundlesToSqlite,
  syncCatalogToSqlite,
  syncChecksumsToSqlite,
} from "../../utils/sqliteCatalog.ts";
import { Bundle, Checksums } from "../../types/bundle.ts";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir();
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

Deno.test("sqliteCatalog - syncs bundles & checksums and supports FTS5 prefix/special-char search", async () => {
  await withTempDir(async (dir) => {
    const bundles: Bundle[] = [
      {
        gamekey: "11111111-1111-1111-1111-111111111111",
        created: "2026-01-15T00:00:00Z",
        claimed: true,
        choices_remaining: 0,
        product: {
          machine_name: "rust_bundle",
          human_name: "Systems Programming Bundle",
          category: "bundle",
          empty_tpkds: {},
          post_purchase_text: "",
        },
        subproducts: [
          {
            machine_name: "rust_book",
            human_name: "Programming Rust (2nd Ed.)",
            url: "",
            payee: { human_name: "O'Reilly Media", machine_name: "oreilly" },
            icon: "",
            custom_download_page_box_css: "",
            custom_download_page_box_html: "",
            downloads: [
              {
                platform: "ebook",
                machine_name: "rust_dl",
                download_struct: [
                  { name: "EPUB", file_size: 5_000_000 },
                  { name: "PDF", file_size: 12_000_000 },
                ],
              },
            ],
          },
          {
            machine_name: "cpp_book",
            human_name: "C++ Concurrency in Action",
            url: "",
            payee: { human_name: "Manning", machine_name: "manning" },
            icon: "",
            custom_download_page_box_css: "",
            custom_download_page_box_html: "",
            downloads: [
              {
                platform: "ebook",
                machine_name: "cpp_dl",
                download_struct: [{ name: "PDF", file_size: 9_000_000 }],
              },
            ],
          },
        ],
        tpkd_dict: { all_tpks: [] },
      } as unknown as Bundle,
    ];

    const res = await syncBundlesToSqlite(dir, bundles);
    assertEquals(res.bundlesSynced, 1);
    assertEquals(res.itemsSynced, 2);
    assertEquals(await exists(join(dir, SQLITE_CATALOG_FILENAME)), true);

    const checksums: Record<string, Checksums> = {
      "rust.epub": {
        sha1: "a".repeat(40),
        md5: "b".repeat(32),
        verifiedSize: 5_000_000,
        acceptedApiMismatch: false,
      },
    };
    const checksumCount = await syncChecksumsToSqlite(dir, checksums);
    assertEquals(checksumCount, 1);

    // Multi-word prefix search across title + publisher
    const rustHits = searchSqliteCatalog(dir, "Rust Reilly");
    assertEquals(rustHits.length, 1);
    assertEquals(rustHits[0].name, "Programming Rust (2nd Ed.)");
    assertEquals(rustHits[0].publisher, "O'Reilly Media");
    assertExists(rustHits[0].formats);

    // Special characters (C++ / quotes / colons) must not break FTS5 MATCH syntax
    const cppHits = searchSqliteCatalog(dir, 'C++ "Concurrency"');
    assertEquals(cppHits.length, 1);
    assertEquals(cppHits[0].name, "C++ Concurrency in Action");

    // Empty / missing DB returns empty array safely
    assertEquals(searchSqliteCatalog(dir, "   "), []);
    assertEquals(searchSqliteCatalog(join(dir, "missing"), "Rust"), []);

    // Incremental sync skips unchanged bundles on second pass
    const res2 = await syncCatalogToSqlite(dir, { bundles });
    assertEquals(res2.bundlesSkipped, 1);
    assertEquals(res2.bundlesSynced, 0);

    // CLI filter parity (--publisher, --exclude, --bundle-key)
    const pubHits = searchSqliteCatalog(dir, "Rust", { publisher: "Manning" });
    assertEquals(pubHits.length, 0);
    const pubHitsMatch = searchSqliteCatalog(dir, "Concurrency", {
      publisher: "Manning",
    });
    assertEquals(pubHitsMatch.length, 1);
    const excludedHits = searchSqliteCatalog(dir, "Programming", {
      exclude: "Rust",
    });
    // Excludes "Programming Rust" while preserving "C++ Concurrency in Action" (in Systems Programming Bundle)
    assertEquals(excludedHits.length, 1);
    assertEquals(excludedHits[0].name, "C++ Concurrency in Action");

    // Integrity check reports healthy DB
    const integrity = await checkSqliteIntegrity(dir);
    assertEquals(integrity.exists, true);
    assertEquals(integrity.ok, true);
  });
});

Deno.test("LibraryStateStore - auto-migrates legacy JSON caches (including legacy bundles), flushes dirty checksums row-by-row, and stores failed_downloads", async () => {
  await withTempDir(async (dir) => {
    // Seed legacy JSON caches from v4
    await Deno.writeTextFile(
      join(dir, "bundles.json"),
      JSON.stringify([
        {
          gamekey: "11111111-1111-1111-1111-111111111111",
          created: "2026-01-15T00:00:00Z",
          product: {
            human_name: "Migrated Bundle",
            machine_name: "migrated_b",
            category: "bundle",
            empty_tpkds: {},
            post_purchase_text: "",
          },
          subproducts: [],
          tpkd_dict: { all_tpks: [] },
        },
      ]),
    );
    await Deno.writeTextFile(
      join(dir, "bundles.legacy.json"),
      JSON.stringify([
        {
          gamekey: "legacyKeyXYZ1234",
          created: "2018-05-01T00:00:00Z",
          product: {
            human_name: "Unmigrated Old Bundle",
            machine_name: "old_b",
            category: "bundle",
            empty_tpkds: {},
            post_purchase_text: "",
          },
          subproducts: [],
          tpkd_dict: { all_tpks: [] },
        },
      ]),
    );
    await Deno.writeTextFile(
      join(dir, "checksums.json"),
      JSON.stringify({
        "book_a.epub": { sha1: "a".repeat(40), verifiedSize: 1234 },
      }),
    );
    await Deno.writeTextFile(
      join(dir, "failed.json"),
      JSON.stringify([
        {
          fileName: "broken.pdf",
          bundle: "Migrated Bundle",
          error: "HTTP 500",
          attempts: 2,
          permanent: false,
        },
      ]),
    );

    const store = await openLibraryStateStore(dir);
    try {
      // Both migrated & unmigrated legacy bundles preserved!
      const loadedBundles = store.loadBundles();
      assertEquals(loadedBundles.length, 2);
      const legacyBundles = store.loadLegacyBundles();
      assertEquals(legacyBundles.length, 1);
      assertEquals(legacyBundles[0].gamekey, "legacyKeyXYZ1234");

      // Checksums loaded cleanly with dirty-key row tracking
      const checksums = store.loadChecksums();
      assertEquals(checksums["book_a.epub"]?.sha1, "a".repeat(40));
      assertEquals(hasDirtyChecksumChanges(checksums), false);

      checksums["book_a.epub"].verifiedSize = 5678;
      checksums["book_b.cbz"] = { sha1: "b".repeat(40), verifiedSize: 999 };
      assertEquals(hasDirtyChecksumChanges(checksums), true);

      const flushed = store.flushDirtyChecksums(checksums);
      assertEquals(flushed, 2);
      assertEquals(hasDirtyChecksumChanges(checksums), false);

      // Failed downloads migrated and persistable
      const failed = store.loadFailedDownloads();
      assertEquals(failed.length, 1);
      assertEquals(failed[0].fileName, "broken.pdf");
      store.clearFailedDownloads();
      assertEquals(store.loadFailedDownloads().length, 0);
    } finally {
      store.close();
    }

    // Re-open and confirm row-level checksum updates persisted
    const store2 = await openLibraryStateStore(dir);
    try {
      const reloaded = store2.loadChecksums();
      assertEquals(reloaded["book_a.epub"]?.verifiedSize, 5678);
      assertEquals(reloaded["book_b.cbz"]?.sha1, "b".repeat(40));
    } finally {
      store2.close();
    }
  });
});

Deno.test("sqliteCatalog v4 - non-destructive v3->v4 upgrade, unredeemed_keys FTS5, run_history, updateItemLocalPaths, and VACUUM INTO snapshot", async () => {
  await withTempDir(async (dir) => {
    const { DatabaseSync } = await import("node:sqlite");
    const dbPath = join(dir, SQLITE_CATALOG_FILENAME);
    // Simulate an existing v3 library.db with a bundle containing an unredeemed key and a checksum row
    const seedBundle = {
      gamekey: "legacy_v3_key",
      created: "2020-01-01T00:00:00Z",
      claimed: true,
      choices_remaining: 0,
      product: {
        machine_name: "retro_bundle",
        human_name: "Retro Bundle",
        category: "bundle",
        empty_tpkds: [{ human_name: "Hollow Knight Steam Key" }],
        post_purchase_text: "",
      },
      subproducts: [
        {
          machine_name: "retro_book",
          human_name: "Retro Manual",
          url: "",
          payee: { human_name: "Indie Pub", machine_name: "indie" },
          icon: null,
          downloads: [
            {
              platform: "ebook",
              machine_name: "retro_book_ebook",
              download_struct: [{ name: "PDF", file_size: 4096 }],
            },
          ],
        },
      ],
    };
    const v3 = new DatabaseSync(dbPath);
    try {
      v3.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE bundles (
          gamekey TEXT PRIMARY KEY, title TEXT NOT NULL, created TEXT, updated_at TEXT NOT NULL,
          category TEXT, claimed INTEGER NOT NULL DEFAULT 1, choices_remaining INTEGER NOT NULL DEFAULT 0,
          is_legacy INTEGER NOT NULL DEFAULT 0, bundle_hash TEXT NOT NULL DEFAULT '', raw_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE TABLE items (
          id TEXT PRIMARY KEY, gamekey TEXT NOT NULL, bundle_title TEXT NOT NULL, created TEXT NOT NULL DEFAULT '',
          machine_name TEXT NOT NULL, name TEXT NOT NULL, publisher TEXT NOT NULL DEFAULT '',
          platform TEXT NOT NULL DEFAULT '', formats TEXT NOT NULL DEFAULT '',
          file_size INTEGER NOT NULL DEFAULT 0, local_path TEXT NOT NULL DEFAULT '', downloaded INTEGER NOT NULL DEFAULT 0
        );
        CREATE VIRTUAL TABLE items_fts USING fts5(gamekey UNINDEXED, bundle_title, name, publisher, formats, content='items', content_rowid='rowid');
        CREATE TABLE checksums (
          cache_key TEXT PRIMARY KEY, sha1 TEXT, md5 TEXT, verified_size INTEGER, verified_mtime INTEGER,
          hash_errors INTEGER, failed_api_hash TEXT, accepted_api_mismatch INTEGER,
          embedded_comic_info INTEGER, original_api_hash TEXT
        );
        CREATE TABLE troves (
          machine_name TEXT PRIMARY KEY, human_name TEXT NOT NULL, publisher TEXT NOT NULL DEFAULT '',
          date_added INTEGER NOT NULL DEFAULT 0, platforms TEXT NOT NULL DEFAULT '',
          retired INTEGER NOT NULL DEFAULT 0, raw_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE TABLE failed_downloads (
          match_key TEXT PRIMARY KEY, file_name TEXT NOT NULL, bundle TEXT NOT NULL, game_key TEXT,
          machine_name TEXT, file_path TEXT, error TEXT NOT NULL, last_failed_at TEXT,
          attempts INTEGER NOT NULL DEFAULT 1, permanent INTEGER NOT NULL DEFAULT 0, next_retry_after TEXT
        );
        PRAGMA user_version = 3;
      `);
      v3.prepare(
        "INSERT INTO bundles (gamekey, title, created, updated_at, is_legacy, bundle_hash, raw_json) VALUES (?, ?, ?, ?, 1, 'h1', ?)",
      ).run(
        "legacy_v3_key",
        "Retro Bundle",
        "2020-01-01T00:00:00Z",
        "2020-01-01T00:00:00Z",
        JSON.stringify(seedBundle),
      );
      v3.prepare(
        "INSERT INTO items (id, gamekey, bundle_title, created, machine_name, name) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(
        "legacy_v3_key::retro_book::0",
        "legacy_v3_key",
        "Retro Bundle",
        "2020-01-01T00:00:00Z",
        "retro_book",
        "Retro Manual",
      );
      v3.prepare(
        "INSERT INTO checksums (cache_key, sha1, verified_size) VALUES (?, ?, ?)",
      ).run("retro.pdf", "c".repeat(40), 4096);
    } finally {
      v3.close();
    }

    // Opening with v4 must migrate non-destructively, preserving legacy bundle, checksum, and backfilling keys
    const store = await openLibraryStateStore(dir);
    try {
      assertEquals(store.countBundles(), 1);
      assertEquals(store.loadLegacyBundles().length, 1);
      const cs = store.loadChecksums();
      assertEquals(cs["retro.pdf"]?.sha1, "c".repeat(40));

      // Backfilled unredeemed_keys searchable via searchAll()
      const searchRes = store.searchAll("Hollow Knight");
      assertEquals(searchRes.keys.length, 1);
      assertEquals(searchRes.keys[0].keyName, "Hollow Knight Steam Key");

      // Targeted updateItemLocalPaths updates local_path without wiping bundle_hash
      const updated = store.updateItemLocalPaths([
        {
          gameKey: "legacy_v3_key",
          machineName: "retro_book",
          filePath: join(dir, "retro.pdf"),
        } as unknown as import("../../types/general.ts").DownloadInfo,
      ]);
      assertEquals(updated, 1);

      // Run history & trash entries persistence
      store.recordRunHistory({
        command: "ebooks",
        startedAt: "2026-06-01T10:00:00Z",
        finishedAt: "2026-06-01T10:01:00Z",
        durationMs: 60_000,
        exitCode: 0,
        bundles: 1,
        downloaded: 2,
        downloadedBytes: 8192,
        failed: 0,
      });
      const hist = store.loadRunHistory(5);
      assertEquals(hist.length, 1);
      assertEquals(hist[0].command, "ebooks");
      assertEquals(hist[0].downloadedBytes, 8192);

      // Portable VACUUM INTO snapshot
      const snapPath = join(dir, "backups", "portable.db");
      const written = await store.exportSnapshot(snapPath);
      assertEquals(await exists(written), true);
      const snapDb = new DatabaseSync(written, { readOnly: true });
      try {
        const cnt = (snapDb.prepare("SELECT COUNT(*) AS c FROM bundles")
          .get() as { c?: number })?.c;
        assertEquals(cnt, 1);
      } finally {
        snapDb.close();
      }
    } finally {
      store.close();
    }
  });
});
