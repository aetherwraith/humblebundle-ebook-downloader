import { assertEquals } from "@std/assert";
import { exists } from "@std/fs/exists";
import { DatabaseSync } from "node:sqlite";
import { join } from "@std/path";
import {
  diffAgainstCalibre,
  importToCalibre,
  normalizeBookTitle,
  readCalibreLibrary,
} from "../../utils/calibre.ts";
import { createTrackedChecksumMap } from "../../utils/sqliteCatalog.ts";
import { DownloadInfo, Options } from "../../types/general.ts";

function createTestCalibreDb(calibreDir: string): void {
  const db = new DatabaseSync(join(calibreDir, "metadata.db"));
  try {
    db.exec(`
      CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
      CREATE TABLE identifiers (id INTEGER PRIMARY KEY, book INTEGER NOT NULL, type TEXT NOT NULL, val TEXT NOT NULL);
      CREATE TABLE data (id INTEGER PRIMARY KEY, book INTEGER NOT NULL, format TEXT NOT NULL, name TEXT NOT NULL);
      INSERT INTO books (id, title) VALUES (1, 'Saga Vol. 1');
      INSERT INTO books (id, title) VALUES (2, 'Rust Programming');
      INSERT INTO identifiers (book, type, val) VALUES (1, 'humble', 'gk_saga_1:saga_1');
      INSERT INTO data (book, format, name) VALUES (2, 'EPUB', 'rust_programming');
    `);
  } finally {
    db.close();
  }
}

Deno.test("calibre - readCalibreLibrary & diffAgainstCalibre match by HUMBLE id, title, and stem", async () => {
  const dir = await Deno.makeTempDir();
  try {
    createTestCalibreDb(dir);
    const idx = readCalibreLibrary(dir);
    assertEquals(idx.totalBooks, 2);
    assertEquals(normalizeBookTitle("Saga Vol. 1.cbz"), "saga vol 1");

    const items: DownloadInfo[] = [
      {
        name: "Saga Volume One",
        bundle: "Image Bundle",
        gameKey: "gk_saga_1",
        machineName: "saga_1",
        fileName: "saga1.cbz",
        downloadPath: dir,
        filePath: join(dir, "saga1.cbz"),
        url: new URL("https://example.com/saga1.cbz"),
        structName: "CBZ",
        date: new Date("2026-01-01T00:00:00Z"),
      },
      {
        name: "Rust Programming",
        bundle: "Tech Bundle",
        gameKey: "gk_tech_2",
        machineName: "rust_prog",
        fileName: "rust_prog.epub",
        downloadPath: dir,
        filePath: join(dir, "rust_prog.epub"),
        url: new URL("https://example.com/rust_prog.epub"),
        structName: "EPUB",
        date: new Date("2026-01-01T00:00:00Z"),
      },
      {
        name: "Hellboy Vol. 3",
        bundle: "Dark Horse Bundle",
        gameKey: "gk_dh_3",
        machineName: "hellboy_3",
        fileName: "hellboy_3.cbz",
        downloadPath: dir,
        filePath: join(dir, "hellboy_3.cbz"),
        url: new URL("https://example.com/hellboy_3.cbz"),
        structName: "CBZ",
        date: new Date("2026-01-01T00:00:00Z"),
      },
    ];

    const diff = diffAgainstCalibre(items, idx);
    assertEquals(diff.inCalibreCount, 2);
    assertEquals(diff.missingFromCalibreCount, 1);
    assertEquals(diff.missingItems[0].gameKey, "gk_dh_3");
    assertEquals(diff.bundlesMissingItems.get("gk_dh_3"), 1);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("calibre - importToCalibre stages new books to --calibre-autoadd and skips incrementally", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const booksDir = join(dir, "books");
    const calibreDir = join(dir, "calibre");
    const autoAddDir = join(dir, "autoadd");
    await Deno.mkdir(booksDir, { recursive: true });
    await Deno.mkdir(calibreDir, { recursive: true });
    createTestCalibreDb(calibreDir);

    const sagaPath = join(booksDir, "saga1.cbz");
    const hellboyPath = join(booksDir, "hellboy_3.cbz");
    await Deno.writeTextFile(sagaPath, "already-in-calibre");
    await Deno.writeTextFile(hellboyPath, "new-comic-bytes");

    const items: DownloadInfo[] = [
      {
        name: "Saga Vol. 1",
        bundle: "Image Bundle",
        gameKey: "gk_saga_1",
        machineName: "saga_1",
        fileName: "saga1.cbz",
        downloadPath: booksDir,
        filePath: sagaPath,
        url: new URL("https://example.com/saga1.cbz"),
        structName: "CBZ",
        date: new Date("2026-01-01T00:00:00Z"),
      },
      {
        name: "Hellboy Vol. 3",
        bundle: "Dark Horse Bundle",
        gameKey: "gk_dh_3",
        machineName: "hellboy_3",
        fileName: "hellboy_3.cbz",
        downloadPath: booksDir,
        filePath: hellboyPath,
        url: new URL("https://example.com/hellboy_3.cbz"),
        structName: "CBZ",
        date: new Date("2026-01-01T00:00:00Z"),
      },
    ];

    const checksums = createTrackedChecksumMap();
    const opts = {
      downloadFolder: booksDir,
      calibre: calibreDir,
      calibreAutoadd: autoAddDir,
      json: true,
    } as Options;

    const first = await importToCalibre(items, checksums, opts);
    assertEquals(first.imported, 1);
    assertEquals(first.skippedInCalibre, 1);
    assertEquals(await exists(join(autoAddDir, "hellboy_3.cbz")), true);
    assertEquals(await exists(join(autoAddDir, "saga1.cbz")), false);
    assertEquals(
      typeof checksums["hellboy_3.cbz"]?.calibreImportedAt,
      "number",
    );

    // Second run must skip both via library.db import tracking
    const second = await importToCalibre(items, checksums, opts);
    assertEquals(second.imported, 0);
    assertEquals(second.skippedAlreadyImported, 2);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
