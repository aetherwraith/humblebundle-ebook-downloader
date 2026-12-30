import { assertEquals, assertStringIncludes } from "@std/assert";
import { exists } from "@std/fs/exists";
import { DatabaseSync } from "node:sqlite";
import { join } from "@std/path";
import { resolveEffectiveSidecarOptions } from "../../commands/maintenance.ts";
import {
  isEligibleCbzPage,
  optimizeCbzLibrary,
  parseImageDimensionsFromBytes,
} from "../../utils/cbr2cbz.ts";
import {
  diffAgainstCalibre,
  findCalibreBook,
  importToCalibre,
  normalizeBookTitle,
  readCalibreLibrary,
} from "../../utils/calibre.ts";
import { normalizeCanonicalTitle } from "../../utils/canonicalDedup.ts";
import {
  getExpectedApiHashFingerprint,
  resolveConvertedCbzSibling,
} from "../../utils/checksums.ts";
import { isValidIsbn } from "../../utils/embeddedMetadata.ts";
import {
  enrichLibraryMetadata,
  fetchOpenLibraryMetadata,
  fetchOpenLibraryMetadataBatch,
} from "../../utils/enrich.ts";
import { auditMediaFile } from "../../utils/fileValidator.ts";
import { inspectFilesystemCapabilities } from "../../utils/fsWalk.ts";
import { shellQuote } from "../../utils/hooks.ts";
import { mirrorLibrary } from "../../utils/mirror.ts";
import {
  computeStableItemId,
  createOpdsHttpHandler,
  exportCatalog,
} from "../../utils/opdsServer.ts";
import {
  buildGhostscriptArgs,
  isPdfEncrypted,
  optimizePdfLibrary,
  parsePdfInfoPageCount,
} from "../../utils/pdfOptimize.ts";
import { MultiBarWrapper } from "../../utils/progressWrapper.ts";
import { buildUpgradesReport } from "../../utils/reports.ts";
import { writeOpfSidecar, writeReadingListsCbl } from "../../utils/sidecars.ts";
import {
  createTrackedChecksumMap,
  openLibraryStateStore,
} from "../../utils/sqliteCatalog.ts";
import {
  appendOrReplaceZipEntry,
  writeStoredZipDetailed,
} from "../../utils/zipReader.ts";
import { Bundle } from "../../types/bundle.ts";
import { DownloadInfo, Options } from "../../types/general.ts";

// Minimal valid 1x1 PNG bytes
const MINI_PNG = new Uint8Array([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  0x00,
  0x00,
  0x00,
  0x0d,
  0x49,
  0x48,
  0x44,
  0x52,
  0x00,
  0x00,
  0x00,
  0x01,
  0x00,
  0x00,
  0x00,
  0x01,
  0x08,
  0x06,
  0x00,
  0x00,
  0x00,
  0x1f,
  0x15,
  0xc4,
  0x89,
  0x00,
  0x00,
  0x00,
  0x0a,
  0x49,
  0x44,
  0x41,
  0x54,
  0x78,
  0x9c,
  0x63,
  0x00,
  0x01,
  0x00,
  0x00,
  0x05,
  0x00,
  0x01,
  0x0d,
  0x0a,
  0x2d,
  0xb4,
  0x00,
  0x00,
  0x00,
  0x00,
  0x49,
  0x45,
  0x4e,
  0x44,
  0xae,
  0x42,
  0x60,
  0x82,
]);

async function createSampleCbz(cbzPath: string): Promise<void> {
  const tmpDir = await Deno.makeTempDir();
  try {
    await Deno.writeFile(join(tmpDir, "page01.png"), MINI_PNG);
    await Deno.writeFile(join(tmpDir, "page02.png"), MINI_PNG);
    const res = await writeStoredZipDetailed(cbzPath, [
      { name: "page01.png", filePath: join(tmpDir, "page01.png") },
      { name: "page02.png", filePath: join(tmpDir, "page02.png") },
    ]);
    assertEquals(res.ok, true);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
}

async function createSampleEpub(
  epubPath: string,
  isbn?: string,
  includeSpine = true,
): Promise<void> {
  const tmpDir = await Deno.makeTempDir();
  try {
    const containerXml = `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`;
    const opfXml = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Test EPUB Book</dc:title>
    ${isbn ? `<dc:identifier opf:scheme="ISBN">${isbn}</dc:identifier>` : ""}
  </metadata>
  <manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest>
  ${includeSpine ? '<spine><itemref idref="ch1"/></spine>' : ""}
</package>`;
    const containerPath = join(tmpDir, "container.xml");
    const opfPath = join(tmpDir, "content.opf");
    const ch1Path = join(tmpDir, "ch1.xhtml");
    await Deno.writeTextFile(containerPath, containerXml);
    await Deno.writeTextFile(opfPath, opfXml);
    await Deno.writeTextFile(ch1Path, "<html><body>Hello</body></html>");
    const res = await writeStoredZipDetailed(epubPath, [
      { name: "META-INF/container.xml", filePath: containerPath },
      { name: "OEBPS/content.opf", filePath: opfPath },
      { name: "OEBPS/ch1.xhtml", filePath: ch1Path },
    ]);
    assertEquals(res.ok, true);
  } finally {
    await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
  }
}

Deno.test("v5.2 F1 - OPDS PSE 1.1 comic streaming, OPDS 2.0 JSON, Bearer auth & body cap", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const cbzPath = join(dir, "saga_vol_1.cbz");
    await createSampleCbz(cbzPath);

    const item: DownloadInfo = {
      name: "Saga Vol. 1",
      bundle: "Image Comics Bundle",
      publisher: "",
      gameKey: "gk_comics_1",
      machineName: "saga_vol_1",
      fileName: "saga_vol_1.cbz",
      downloadPath: dir,
      filePath: cbzPath,
      url: new URL("https://example.com/saga_vol_1.cbz"),
      structName: "CBZ",
      date: new Date("2026-01-15T00:00:00Z"),
    };

    const handler = createOpdsHttpHandler([item], dir, new Map(), {
      serveAuth: "my-secret-token",
      enableUi: true,
    });

    // Bearer auth returns Bearer WWW-Authenticate challenge
    const unauth = await handler(new Request("http://localhost/opds.xml"));
    assertEquals(unauth.status, 401);
    assertStringIncludes(
      unauth.headers.get("www-authenticate") ?? "",
      "Bearer",
    );

    const authHeaders = { authorization: "Bearer my-secret-token" };
    const stableId = computeStableItemId(item);

    // OPDS 1.2 feed includes PSE 1.1 namespace, unique feed id, and pse:count="2"
    const opdsRes = await handler(
      new Request("http://localhost/opds.xml?q=saga", { headers: authHeaders }),
    );
    assertEquals(opdsRes.status, 200);
    const opdsXml = await opdsRes.text();
    assertStringIncludes(
      opdsXml,
      'xmlns:pse="http://vaemendis.net/opds-pse/ns"',
    );
    assertStringIncludes(opdsXml, 'pse:count="2"');
    assertStringIncludes(opdsXml, `/opds/pse/${stableId}/page/{pageNumber}`);
    assertStringIncludes(opdsXml, "urn:humble:library:feed:");

    // PSE 1.1 random-access page streaming (0-indexed)
    const p0 = await handler(
      new Request(`http://localhost/opds/pse/${stableId}/page/0`, {
        headers: authHeaders,
      }),
    );
    assertEquals(p0.status, 200);
    assertEquals(p0.headers.get("content-type"), "image/png");
    assertEquals(p0.headers.get("x-pse-total-pages"), "2");
    assertEquals(new Uint8Array(await p0.arrayBuffer()), MINI_PNG);

    const pOutOfBounds = await handler(
      new Request(`http://localhost/opds/pse/${stableId}/page/2`, {
        headers: authHeaders,
      }),
    );
    assertEquals(pOutOfBounds.status, 404);

    // OPDS 2.0 JSON catalog
    const v2Res = await handler(
      new Request("http://localhost/opds/v2/catalog.json", {
        headers: authHeaders,
      }),
    );
    assertEquals(v2Res.status, 200);
    assertStringIncludes(
      v2Res.headers.get("content-type") ?? "",
      "application/opds+json",
    );
    const v2Json = await v2Res.json() as {
      metadata: { numberOfItems: number };
      publications: Array<{ metadata: { numberOfPages?: number } }>;
    };
    assertEquals(v2Json.metadata.numberOfItems, 1);
    assertEquals(v2Json.publications[0].metadata.numberOfPages, 2);

    // Empty publisher facet matches items with empty publisher
    const facetRes = await handler(
      new Request(
        "http://localhost/opds.xml?publisher=Unknown%20Publisher",
        { headers: authHeaders },
      ),
    );
    assertStringIncludes(await facetRes.text(), "Saga Vol. 1");

    // 1 MiB body cap on POST /api/cookies returns 413
    const hugeRes = await handler(
      new Request("http://localhost/api/cookies", {
        method: "POST",
        headers: {
          ...authHeaders,
          "content-type": "application/json",
        },
        body: "x".repeat(1024 * 1024 + 64),
      }),
    );
    assertEquals(hugeRes.status, 413);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("v5.2 F2 - inspectFilesystemCapabilities & incremental mirror with VACUUM INTO and --clean", async () => {
  const root = await Deno.makeTempDir();
  try {
    const srcDir = join(root, "src");
    const dstDir = join(root, "dst");
    await Deno.mkdir(srcDir, { recursive: true });

    const bookPath = join(srcDir, "book1.epub");
    const opfPath = join(srcDir, "book1.opf");
    await Deno.writeTextFile(bookPath, "epub-payload-bytes");
    await Deno.writeTextFile(opfPath, "<package/>");

    const store = await openLibraryStateStore(srcDir);
    const checksums = createTrackedChecksumMap();
    checksums["book1.epub"] = { sha1: "a".repeat(40), verifiedSize: 18 };
    store.flushDirtyChecksums(checksums);

    const item: DownloadInfo = {
      name: "Book One",
      bundle: "Tech Bundle",
      gameKey: "gk1",
      machineName: "book1",
      fileName: "book1.epub",
      downloadPath: srcDir,
      filePath: bookPath,
      url: new URL("https://example.com/book1.epub"),
      structName: "EPUB",
      date: new Date("2026-02-01T00:00:00Z"),
    };

    const fsCaps = await inspectFilesystemCapabilities(srcDir, [item], true);
    assertEquals(typeof fsCaps.fsType, "string");

    const opts = {
      downloadFolder: srcDir,
      json: true,
    } as Options;

    // First mirror copies book + .opf + library.db snapshot
    const first = await mirrorLibrary(
      [item],
      checksums,
      store,
      dstDir,
      opts,
    );
    assertEquals(first.filesCopied, 1);
    assertEquals(first.sidecarsCopied, 1);
    assertEquals(first.dbSnapshotted, true);
    assertEquals(await exists(join(dstDir, "book1.epub")), true);
    assertEquals(await exists(join(dstDir, "book1.opf")), true);
    assertEquals(await exists(join(dstDir, "library.db")), true);

    // Second mirror skips unchanged file via destination DB checksum match
    await Deno.writeTextFile(join(dstDir, "orphan.pdf"), "stale");
    const second = await mirrorLibrary(
      [item],
      checksums,
      store,
      dstDir,
      { ...opts, clean: true },
    );
    assertEquals(second.filesCopied, 0);
    assertEquals(second.filesSkippedUnchanged, 1);
    assertEquals(second.orphansRemoved, 1);
    assertEquals(await exists(join(dstDir, "orphan.pdf")), false);

    store.close();
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("v5.2 F3 - Calibre product-unique HUMBLE ID, C#/C++ normalization & copy-only autoadd", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const calibreDir = join(dir, "calibre");
    const booksDir = join(dir, "books");
    const autoAddDir = join(dir, "autoadd");
    await Deno.mkdir(calibreDir, { recursive: true });
    await Deno.mkdir(booksDir, { recursive: true });

    const db = new DatabaseSync(join(calibreDir, "metadata.db"));
    try {
      db.exec(`
        CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
        CREATE TABLE identifiers (id INTEGER PRIMARY KEY, book INTEGER NOT NULL, type TEXT NOT NULL, val TEXT NOT NULL);
        CREATE TABLE data (id INTEGER PRIMARY KEY, book INTEGER NOT NULL, format TEXT NOT NULL, name TEXT NOT NULL);
        INSERT INTO books (id, title) VALUES (1, 'Book A');
        INSERT INTO identifiers (book, type, val) VALUES (1, 'humble', 'bundle_shared:book_a');
        INSERT INTO data (book, format, name) VALUES (1, 'EPUB', 'book_a');
      `);
    } finally {
      db.close();
    }

    assertEquals(
      normalizeBookTitle("Programming C#") !==
        normalizeBookTitle("Programming C++"),
      true,
    );

    const bookAPath = join(booksDir, "book_a.epub");
    const bookBPath = join(booksDir, "book_b.epub");
    await Deno.writeTextFile(bookAPath, "aaa");
    await Deno.writeTextFile(bookBPath, "bbb");
    await Deno.writeTextFile(join(booksDir, "book_b.opf"), "<package/>");

    const itemA: DownloadInfo = {
      name: "Book A",
      bundle: "Shared Bundle",
      gameKey: "bundle_shared",
      machineName: "book_a",
      fileName: "book_a.epub",
      downloadPath: booksDir,
      filePath: bookAPath,
      url: new URL("https://example.com/book_a.epub"),
      structName: "EPUB",
      date: new Date("2026-01-01T00:00:00Z"),
    };
    const itemB: DownloadInfo = {
      name: "Book B",
      bundle: "Shared Bundle",
      gameKey: "bundle_shared",
      machineName: "book_b",
      fileName: "book_b.epub",
      downloadPath: booksDir,
      filePath: bookBPath,
      url: new URL("https://example.com/book_b.epub"),
      structName: "EPUB",
      date: new Date("2026-01-01T00:00:00Z"),
    };

    const idx = readCalibreLibrary(calibreDir);
    assertEquals(Boolean(findCalibreBook(itemA, idx)), true);
    // Book B shares `bundle_shared` gameKey but MUST NOT match Book A!
    assertEquals(Boolean(findCalibreBook(itemB, idx)), false);

    const diff = diffAgainstCalibre([itemA, itemB], idx);
    assertEquals(diff.inCalibreCount, 1);
    assertEquals(diff.missingFromCalibreCount, 1);

    const checksums = createTrackedChecksumMap();
    const res = await importToCalibre(
      [itemA, itemB],
      checksums,
      {
        downloadFolder: booksDir,
        calibre: calibreDir,
        calibreAutoadd: autoAddDir,
        json: true,
      } as Options,
      undefined,
      undefined,
      { silentJson: true },
    );
    assertEquals(res.imported, 1);
    assertEquals(await exists(join(autoAddDir, "book_b.epub")), true);
    assertEquals(await exists(join(autoAddDir, "book_b.opf")), true);

    // Verify autoadd copied (NOT hardlinked) so Calibre deletion cannot affect source
    const srcStat = await Deno.stat(bookBPath);
    const dstStat = await Deno.stat(join(autoAddDir, "book_b.epub"));
    if (srcStat.ino !== null && dstStat.ino !== null) {
      assertEquals(srcStat.ino !== dstStat.ino, true);
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("v5.2 F4 - .cbl reading lists & OpenLibrary enrich with SQLite metadata_cache", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const epubPath = join(dir, "clean_code.epub");
    await createSampleEpub(epubPath, "9780306406157", true);

    const comic1: DownloadInfo = {
      name: "Hellboy Vol. 2: Wake the Devil",
      bundle: "Hellboy Bundle",
      gameKey: "gk_hb",
      machineName: "hb2",
      fileName: "hb2.cbz",
      downloadPath: dir,
      filePath: join(dir, "hb2.cbz"),
      url: new URL("https://example.com/hb2.cbz"),
      structName: "CBZ",
      date: new Date("2025-05-01T00:00:00Z"),
    };
    const comic2: DownloadInfo = {
      name: "Hellboy Vol. 1: Seed of Destruction",
      bundle: "Hellboy Bundle",
      gameKey: "gk_hb",
      machineName: "hb1",
      fileName: "hb1.cbz",
      downloadPath: dir,
      filePath: join(dir, "hb1.cbz"),
      url: new URL("https://example.com/hb1.cbz"),
      structName: "CBZ",
      date: new Date("2025-05-01T00:00:00Z"),
    };

    const cblFiles = await writeReadingListsCbl([comic1, comic2], {
      downloadFolder: dir,
      bundleFolders: false,
    } as Options);
    assertEquals(cblFiles.length, 1);
    const cblXml = await Deno.readTextFile(cblFiles[0]);
    assertStringIncludes(cblXml, "<ReadingList");
    assertEquals(
      cblXml.indexOf('Number="1"') < cblXml.indexOf('Number="2"'),
      true,
    );

    const store = await openLibraryStateStore(dir);
    let fetchCalls = 0;
    const mockFetch = (_url: string): Promise<Response> => {
      fetchCalls++;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            "ISBN:9780306406157": {
              title: "Enriched Title",
              authors: [{ name: "Ada Lovelace" }],
              publishers: [{ name: "Analytical Press" }],
              publish_date: "2024",
              notes: "A foundational computing volume.",
              subjects: [{ name: "Computer Science" }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    };

    const bookItem: DownloadInfo = {
      name: "Test EPUB Book",
      bundle: "Tech Bundle",
      gameKey: "gk_tech",
      machineName: "test_epub",
      fileName: "clean_code.epub",
      downloadPath: dir,
      filePath: epubPath,
      url: new URL("https://example.com/clean_code.epub"),
      structName: "EPUB",
      date: new Date("2026-01-01T00:00:00Z"),
    };

    const first = await enrichLibraryMetadata(
      [bookItem],
      { downloadFolder: dir, json: true } as Options,
      store,
      undefined,
      undefined,
      mockFetch,
    );
    assertEquals(first.fetchedFromOpenLibrary, 1);
    assertEquals(first.opfUpdated, 1);
    assertEquals(fetchCalls, 1);

    const opfContent = await Deno.readTextFile(join(dir, "clean_code.opf"));
    assertStringIncludes(opfContent, "Ada Lovelace");
    assertStringIncludes(opfContent, "Computer Science");
    assertStringIncludes(opfContent, "gk_tech:test_epub");

    // Second lookup must hit SQLite metadata_cache with zero network calls
    const cached = await fetchOpenLibraryMetadata(
      "9780306406157",
      store,
      undefined,
      mockFetch,
    );
    assertEquals(cached.fromCache, true);
    assertEquals(fetchCalls, 1);

    // Batch lookup requests multiple uncached ISBNs in a single HTTP call
    const batchFetch = (_url: string): Promise<Response> => {
      fetchCalls++;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            "ISBN:0306406152": {
              title: "Batch Book 1",
              authors: [{ name: "Grace Hopper" }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    };
    const batchMap = await fetchOpenLibraryMetadataBatch(
      ["9780306406157", "0306406152", "043942089X"],
      store,
      undefined,
      batchFetch,
    );
    assertEquals(fetchCalls, 2);
    assertEquals(batchMap.get("9780306406157")?.fromCache, true);
    assertEquals(batchMap.get("0306406152")?.data?.authors, ["Grace Hopper"]);
    assertEquals(batchMap.get("043942089X")?.data, undefined);
    store.close();
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("v5.2 F5/F6/F7 - upgrades report, auditMediaFile (DRM PDF/broken EPUB), offline HTML catalog & core fixes", async () => {
  const dir = await Deno.makeTempDir();
  try {
    // F5: Cross-bundle upgrade report + SQLite v5 file_history
    const oldBundle = {
      gamekey: "gk_old",
      created: "2023-01-01T00:00:00Z",
      product: { human_name: "Classic Bundle", machine_name: "classic" },
      subproducts: [{
        human_name: "Saga Vol. 1",
        machine_name: "saga_1",
        downloads: [{
          platform: "ebook",
          download_struct: [{ name: "PDF", sha1: "111", file_size: 1000 }],
        }],
      }],
    } as unknown as Bundle;
    const newBundle = {
      gamekey: "gk_new",
      created: "2026-01-01T00:00:00Z",
      product: { human_name: "Encore Bundle", machine_name: "encore" },
      subproducts: [{
        human_name: "Saga Vol. 1",
        machine_name: "saga_1_new",
        downloads: [{
          platform: "ebook",
          download_struct: [
            { name: "PDF", sha1: "222", file_size: 2000 },
            { name: "CBZ", sha1: "333", file_size: 5000 },
          ],
        }],
      }],
    } as unknown as Bundle;

    const upg = buildUpgradesReport([oldBundle, newBundle]);
    assertEquals(upg.crossBundleUpgrades.length, 1);
    assertEquals(upg.crossBundleUpgrades[0].gainedFormats, ["CBZ"]);

    const store = await openLibraryStateStore(dir);
    store.recordFileHistory([{
      gamekey: "gk_new",
      machineName: "saga_1_new",
      itemName: "Saga Vol. 1",
      bundleTitle: "Encore Bundle",
      eventType: "format_upgrade",
      oldFormat: "PDF",
      newFormat: "CBZ",
      recordedAt: new Date().toISOString(),
    }]);
    assertEquals(store.loadFileHistory(10).length, 1);
    store.syncBundles([oldBundle, newBundle]);
    assertEquals(store.loadBundlesByKeys(["gk_new"]).length, 1);
    store.close();

    // F6: auditMediaFile detects DRM /Encrypt PDF and EPUB missing <spine>
    const drmPdfPath = join(dir, "drm.pdf");
    await Deno.writeTextFile(
      drmPdfPath,
      "%PDF-1.7\n1 0 obj << /Encrypt 2 0 R >> endobj\n%%EOF\n" +
        " ".repeat(1200),
    );
    const pdfAudit = await auditMediaFile(drmPdfPath);
    assertEquals(pdfAudit.some((f) => f.category === "drm_pdf"), true);

    const brokenEpubPath = join(dir, "broken.epub");
    await createSampleEpub(brokenEpubPath, undefined, false);
    const epubAudit = await auditMediaFile(brokenEpubPath);
    assertEquals(epubAudit.some((f) => f.category === "invalid_epub"), true);

    // F7: Zero-server offline catalog.html escapes </script> and includes search UI
    const safeItem: DownloadInfo = {
      name: "Test </script><script>alert(1)</script>",
      bundle: "Bundle",
      gameKey: "gk_html",
      machineName: "m1",
      fileName: "drm.pdf",
      downloadPath: dir,
      filePath: drmPdfPath,
      url: new URL("https://example.com/drm.pdf"),
      structName: "PDF",
      date: new Date("2026-01-01T00:00:00Z"),
    };
    await exportCatalog([safeItem], dir, { html: true, opds: true });
    const htmlOut = await Deno.readTextFile(join(dir, "catalog.html"));
    assertEquals(htmlOut.includes("</script><script>alert(1)"), false);
    assertStringIncludes(htmlOut, "humble_offline_read_v1");

    // Core regression checks: ISBN validation, OPF 2.0 cover/publisher, Windows shellQuote,
    // canonical dedup, converted CBZ sibling, MultiBarWrapper ERROR log
    assertEquals(isValidIsbn("0-306-40615-2"), "0306406152");
    assertEquals(isValidIsbn("0-439-42089-X"), "043942089X");
    assertEquals(isValidIsbn("978-0-306-40615-7"), "9780306406157");
    assertEquals(isValidIsbn("978-0-306-40615-8"), undefined);
    assertEquals(isValidIsbn("1234X67890"), undefined);

    const coverPath = join(dir, "drm.jpg");
    await Deno.writeFile(coverPath, MINI_PNG);
    await writeOpfSidecar(safeItem, true, coverPath);
    const opfXml = await Deno.readTextFile(join(dir, "drm.opf"));
    assertStringIncludes(opfXml, '<meta name="cover" content="cover"/>');
    assertStringIncludes(opfXml, "gk_html:m1");
    assertEquals(opfXml.includes("<dc:publisher>"), false);

    const winQuoted = shellQuote('foo" & calc %PATH% !VAR!', "windows");
    assertEquals(winQuoted.includes('""'), false);
    assertStringIncludes(winQuoted, "%%PATH%%");
    assertStringIncludes(winQuoted, "^!VAR^!");

    assertEquals(
      normalizeCanonicalTitle("Batman#12"),
      normalizeCanonicalTitle("Batman #12"),
    );

    const cbzSibling = join(dir, "comic.cbz");
    await Deno.writeTextFile(cbzSibling, "cbz-data");
    const cbrItem = {
      ...safeItem,
      fileName: "comic.cbr",
      filePath: join(dir, "comic.cbr"),
      sha1: "a".repeat(40),
    };
    const siblingCache = {
      "comic.cbz": {
        embeddedComicInfo: true,
        originalApiHash: getExpectedApiHashFingerprint(cbrItem),
      },
    };
    const sibling = await resolveConvertedCbzSibling(
      cbrItem,
      siblingCache,
      dir,
    );
    assertEquals(sibling?.cbzPath, cbzSibling);

    const logPath = join(dir, "test.log");
    const bar = new MultiBarWrapper({
      quietTerminal: true,
      logFilePath: logPath,
    });
    bar.error("boom error");
    bar.stop();
    const logContent = await Deno.readTextFile(logPath);
    assertStringIncludes(logContent, "[ERROR] boom error");

    // sidecars CLI flag scoping: explicit `--opf --overwrite` must NOT run covers/embedComicInfo from .humblerc.json
    const rcOptions = {
      downloadFolder: dir,
      opf: true,
      covers: true,
      embedComicInfo: true,
      overwrite: true,
    } as Options;
    const scoped = resolveEffectiveSidecarOptions(rcOptions, [
      "sidecars",
      "--opf",
      "--overwrite",
    ]);
    assertEquals(scoped.explicitlyScoped, true);
    assertEquals(scoped.effectiveOptions.opf, true);
    assertEquals(scoped.effectiveOptions.covers, false);
    assertEquals(scoped.effectiveOptions.embedComicInfo, false);

    const unscoped = resolveEffectiveSidecarOptions(rcOptions, ["sidecars"]);
    assertEquals(unscoped.explicitlyScoped, false);
    assertEquals(unscoped.effectiveOptions.covers, true);
    assertEquals(unscoped.effectiveOptions.embedComicInfo, true);

    // appendOrReplaceZipEntry respects AbortSignal cleanly
    const cbzAbort = join(dir, "abort_test.cbz");
    await createSampleCbz(cbzAbort);
    const ac = new AbortController();
    ac.abort();
    assertEquals(
      await appendOrReplaceZipEntry(
        cbzAbort,
        "ComicInfo.xml",
        "<ComicInfo/>",
        ac.signal,
      ),
      false,
    );

    // optimize-cbz: lossless-only default vs --all-pages, avif/webp/jpg targeting & dry-run Central Directory fast-skip
    assertEquals(isEligibleCbzPage("page01.png", "webp", false, false), true);
    assertEquals(isEligibleCbzPage("page01.jpg", "webp", false, false), false);
    assertEquals(isEligibleCbzPage("page01.jpg", "webp", true, false), true);
    assertEquals(isEligibleCbzPage("page01.webp", "webp", true, false), false);
    assertEquals(isEligibleCbzPage("page01.webp", "webp", true, true), true);
    assertEquals(isEligibleCbzPage("page01.jpg", "avif", true, false), true);
    assertEquals(isEligibleCbzPage("page01.avif", "avif", true, false), false);
    assertEquals(
      isEligibleCbzPage("__MACOSX/._page01.png", "webp", true, true),
      false,
    );

    const optRes = await optimizeCbzLibrary(
      [{
        ...safeItem,
        fileName: "abort_test.cbz",
        filePath: cbzAbort,
        structName: "CBZ",
      }],
      createTrackedChecksumMap(),
      {
        downloadFolder: dir,
        cbzFormat: "avif",
        cbzQuality: 80,
        dryRun: true,
        json: true,
      } as Options,
    );
    assertEquals(optRes.scanned, 1);
    assertEquals(optRes.optimized, 1);
    assertEquals(optRes.skippedNoPng, 0);

    // Pure-Deno image dimension parser (PNG, JPEG SOF0, WebP VP8X) for --cbz-max-height
    assertEquals(parseImageDimensionsFromBytes(MINI_PNG), {
      width: 1,
      height: 1,
    });
    const fakeJpeg = new Uint8Array([
      0xff,
      0xd8, // SOI
      0xff,
      0xc0, // SOF0
      0x00,
      0x0b, // length 11
      0x08, // precision
      0x0b,
      0xb8, // height = 3000
      0x07,
      0xd0, // width = 2000
      0x01,
      0x01,
      0x11,
      0x00,
    ]);
    assertEquals(parseImageDimensionsFromBytes(fakeJpeg), {
      width: 2000,
      height: 3000,
    });
    const fakeWebpX = new Uint8Array(30);
    fakeWebpX.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    fakeWebpX.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
    fakeWebpX.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
    fakeWebpX[24] = 0x3f;
    fakeWebpX[25] = 0x06;
    fakeWebpX[26] = 0x00;
    fakeWebpX[27] = 0x5f;
    fakeWebpX[28] = 0x09;
    fakeWebpX[29] = 0x00;
    assertEquals(parseImageDimensionsFromBytes(fakeWebpX), {
      width: 1600,
      height: 2400,
    });
    assertEquals(
      isEligibleCbzPage("page01.jpg", "webp", false, false, true),
      true,
    );

    // optimizeCbzLibrary also picks up converted .cbr -> .cbz siblings on disk
    const sibOptRes = await optimizeCbzLibrary(
      [{
        ...safeItem,
        fileName: "abort_test.cbr",
        filePath: join(dir, "abort_test.cbr"),
        structName: "CBR",
      }],
      createTrackedChecksumMap(),
      {
        downloadFolder: dir,
        cbzFormat: "jpeg",
        cbzQuality: 85,
        cbzMaxHeight: 2400,
        allPages: true,
        dryRun: true,
        json: true,
      } as Options,
    );
    assertEquals(sibOptRes.scanned, 1);
    assertEquals(sibOptRes.optimized, 1);

    // optimize-pdf: Ghostscript args, pdfinfo page count parser, DRM skip, min-size skip & dry-run
    const gsArgs = buildGhostscriptArgs("/in.pdf", "/out.pdf", "ebook", 200);
    assertEquals(gsArgs.includes("-dPDFSETTINGS=/ebook"), true);
    assertEquals(gsArgs.includes("-dColorImageResolution=200"), true);
    assertEquals(gsArgs.includes("-dSAFER"), true);
    assertEquals(
      parsePdfInfoPageCount("Title: Test\nPages:          42\n"),
      42,
    );
    assertEquals(await isPdfEncrypted(drmPdfPath, 2000), true);

    const smallPdfPath = join(dir, "small_clean.pdf");
    await Deno.writeTextFile(
      smallPdfPath,
      "%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n" +
        " ".repeat(2000),
    );
    const pdfChecksums = createTrackedChecksumMap();
    const pdfOptRes = await optimizePdfLibrary(
      [
        {
          ...safeItem,
          fileName: "drm.pdf",
          filePath: drmPdfPath,
        },
        {
          ...safeItem,
          fileName: "small_clean.pdf",
          filePath: smallPdfPath,
        },
      ],
      pdfChecksums,
      {
        downloadFolder: dir,
        pdfPreset: "ebook",
        pdfDpi: 200,
        pdfMinSize: "1KB",
        dryRun: true,
        json: true,
      } as Options,
    );
    assertEquals(pdfOptRes.scanned, 2);
    assertEquals(pdfOptRes.skippedEncrypted, 1);
    assertEquals(pdfOptRes.optimized, 1);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
