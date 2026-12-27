import { assert, assertEquals } from "@std/assert";
import { exists } from "@std/fs";
import { join } from "@std/path";
import {
  buildOpdsFeedXml,
  buildUnclaimedReport,
  bundleMatchesFilters,
  clean,
  computeAndPrintDiff,
  deleteEmptyFolders,
  exportCatalog,
  exportChecksumManifests,
  findAndDedupDuplicates,
  generateAudioPlaylists,
  getExtractedDirPath,
  isChecksumCacheDirty,
  isExtractableArchive,
  isUnmigratedLegacyBundle,
  loadChecksumCache,
  pruneTrash,
  readJsonFile,
  restoreTrash,
  runDoctorDiagnostics,
  walkExistingFiles,
  writeComicInfoSidecar,
  writeExternalLinkSidecars,
  writeJsonFile,
  writeJsonFileSync,
  writeNfoSidecar,
  writeOpfSidecar,
  writeSeriesJsonSidecar,
} from "../../utils/fileUtils.ts";
import {
  crc32,
  verifyZipArchiveIntegrity,
  withZipArchive,
} from "../../utils/zipReader.ts";
import { LOCK_FILE_NAME } from "../../utils/fsStore.ts";
import { compileItemFilters } from "../../utils/generic.ts";
import { DownloadInfo, Options, Totals } from "../../types/general.ts";
import { Bundle, Checksums } from "../../types/bundle.ts";
import { MultiBarWrapper } from "../../utils/progressWrapper.ts";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir();
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

Deno.test("clean - removes extra files and checksums", async () => {
  await withTempDir(async (dir) => {
    const options = { downloadFolder: dir } as Options;
    const totals = { removedFiles: 0, removedChecksums: 0 } as Totals;
    const checksums: Record<string, Checksums> = {
      "keep.txt": { sha1: "abc", md5: "123" },
      "remove.txt": { sha1: "def", md5: "456" },
    };

    // Setup files
    await Deno.writeTextFile(join(dir, "keep.txt"), "keep");
    await Deno.writeTextFile(join(dir, "remove.txt"), "remove");

    // Allowed bundles
    const filteredBundles = [
      { filePath: join(dir, "keep.txt"), fileName: "keep.txt" },
    ] as DownloadInfo[];

    await clean(filteredBundles, checksums, options, totals);

    // Verify files
    assert(await exists(join(dir, "keep.txt")), "keep.txt should exist");
    assertEquals(
      await exists(join(dir, "remove.txt")),
      false,
      "remove.txt should be deleted",
    );

    // Verify checksums
    assert(checksums["keep.txt"], "checksum for keep.txt should remain");
    assertEquals(
      checksums["remove.txt"],
      undefined,
      "checksum for remove.txt should be removed",
    );

    // Verify totals
    assertEquals(totals.removedFiles, 1);
    assertEquals(totals.removedChecksums, 1);
  });
});

Deno.test("deleteEmptyFolders - recursive deletion", async () => {
  await withTempDir(async (dir) => {
    // Structure:
    // /a/b (empty) -> should be deleted
    // /c/d/file.txt -> should NOT be deleted
    // /c/e (empty) -> should be deleted
    // /c -> should remain (contains d)

    const pathA = join(dir, "a");
    const pathB = join(pathA, "b");
    const pathC = join(dir, "c");
    const pathD = join(pathC, "d");
    const pathE = join(pathC, "e");

    await Deno.mkdir(pathB, { recursive: true });
    await Deno.mkdir(pathD, { recursive: true });
    await Deno.mkdir(pathE, { recursive: true });
    await Deno.writeTextFile(join(pathD, "file.txt"), "content");

    await deleteEmptyFolders(dir);

    assertEquals(await exists(pathB), false, "b should be gone");
    assertEquals(
      await exists(pathA),
      false,
      "a should be gone (became empty after b deleted)",
    );
    assertEquals(await exists(pathE), false, "e should be gone");
    assert(await exists(pathD), "d should exist");
    assert(await exists(join(pathD, "file.txt")), "file.txt should exist");
    assert(await exists(pathC), "c should exist");
  });
});

Deno.test("deleteEmptyFolders - preserves root folder even when completely empty", async () => {
  await withTempDir(async (dir) => {
    const emptySub = join(dir, "empty_sub");
    await Deno.mkdir(emptySub, { recursive: true });

    await deleteEmptyFolders(dir);

    assertEquals(await exists(emptySub), false, "empty_sub should be deleted");
    assert(await exists(dir), "root directory itself should be preserved");
  });
});

Deno.test("walkExistingFiles - skips .json, .log, and .part files by default, includes .part when requested", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(join(dir, "checksums.json"), "{}");
    await Deno.writeTextFile(join(dir, "humblebundle.log"), "log line");
    await Deno.writeTextFile(join(dir, "book.pdf.123.part"), "partial");
    await Deno.writeTextFile(join(dir, "learning_json.pdf"), "pdf content");

    const options = { downloadFolder: dir } as Options;
    const defaultWalk: string[] = [];
    for await (const entry of walkExistingFiles(options)) {
      defaultWalk.push(entry.name);
    }
    assertEquals(defaultWalk, ["learning_json.pdf"]);

    const cleanWalk: string[] = [];
    for await (const entry of walkExistingFiles(options, true)) {
      cleanWalk.push(entry.name);
    }
    assertEquals(cleanWalk.sort(), ["book.pdf.123.part", "learning_json.pdf"]);
  });
});

Deno.test("clean - protects activePartFiles and skips when --exclude or --since is set", async () => {
  await withTempDir(async (dir) => {
    const activePart = join(dir, "inflight.pdf.part");
    const stalePart = join(dir, "stale.pdf.part");
    await Deno.writeTextFile(activePart, "active");
    await Deno.writeTextFile(stalePart, "stale");

    // 1. When --exclude is set, clean() skips deletion completely
    const excludeOpts = { downloadFolder: dir, exclude: "sample" } as Options;
    const totals = { removedFiles: 0, removedChecksums: 0 } as Totals;
    await clean([], {}, excludeOpts, totals);
    assert(
      await exists(stalePart),
      "stalePart untouched when --exclude active",
    );

    // 2. Normal clean() with activePartFiles protects activePart while removing stalePart
    const normalOpts = { downloadFolder: dir } as Options;
    await clean([], {}, normalOpts, totals, undefined, new Set([activePart]));
    assert(await exists(activePart), "activePart should be protected");
    assertEquals(await exists(stalePart), false, "stalePart should be deleted");
  });
});

Deno.test("readJsonFile - reads valid JSON and returns empty object on missing or malformed file", async () => {
  await withTempDir(async (dir) => {
    // Missing file
    const missing = await readJsonFile(dir, "non_existent.json");
    assertEquals(missing, {});

    // Malformed JSON
    await Deno.writeTextFile(join(dir, "malformed.json"), "{ invalid json ");
    const malformed = await readJsonFile(dir, "malformed.json");
    assertEquals(malformed, {});

    // Valid JSON
    await Deno.writeTextFile(
      join(dir, "valid.json"),
      JSON.stringify({ a: 1, b: "two" }),
    );
    const valid = await readJsonFile<{ a: number; b: string }>(
      dir,
      "valid.json",
    );
    assertEquals(valid.a, 1);
    assertEquals(valid.b, "two");
  });
});

Deno.test("writeJsonFile & writeJsonFileSync - writes formatted JSON creating directories", async () => {
  await withTempDir(async (dir) => {
    const subDir = join(dir, "sub", "folder");
    const data = { key: "value", count: 42 };

    // Async write
    await writeJsonFile(subDir, "async.json", data);
    const asyncRead = await readJsonFile(subDir, "async.json");
    assertEquals(asyncRead, data);

    // Sync write
    writeJsonFileSync(subDir, "sync.json", data);
    const syncRead = await readJsonFile(subDir, "sync.json");
    assertEquals(syncRead, data);
  });
});

Deno.test("writeOpfSidecar & exportCatalog - generates OPF XML and catalog.json / catalog.csv", async () => {
  await withTempDir(async (dir) => {
    const item: DownloadInfo = {
      name: "Test Book & More",
      bundle: "Tech Bundle",
      publisher: "O'Reilly",
      gameKey: "key123",
      machineName: "test_book",
      fileName: "test_book.epub",
      downloadPath: dir,
      filePath: join(dir, "test_book.epub"),
      url: new URL("https://example.com/test_book.epub"),
      structName: "EPUB",
      date: new Date("2025-05-01T00:00:00Z"),
      file_size: 123456,
      sha1: "abc",
      md5: "def",
    };

    await writeOpfSidecar(item);
    const opfContent = await Deno.readTextFile(join(dir, "test_book.opf"));
    assert(opfContent.includes("<dc:title>Test Book &amp; More</dc:title>"));
    assert(opfContent.includes("<dc:publisher>O&apos;Reilly</dc:publisher>"));

    await exportCatalog([item], dir);
    const catalogJson = await readJsonFile<unknown[]>(dir, "catalog.json");
    assertEquals(catalogJson.length, 1);
    const catalogCsv = await Deno.readTextFile(join(dir, "catalog.csv"));
    assert(catalogCsv.includes('"Test Book & More"'));
  });
});

Deno.test("isExtractableArchive & getExtractedDirPath - identifies archives and computes target folder", () => {
  assert(isExtractableArchive("soundtrack.zip"));
  assert(isExtractableArchive("game_linux.tar.gz"));
  assert(isExtractableArchive("archive.tgz"));
  assertEquals(isExtractableArchive("book.epub"), false);

  assertEquals(
    getExtractedDirPath("/downloads/Bundle/soundtrack.zip"),
    "/downloads/Bundle/soundtrack",
  );
  assertEquals(
    getExtractedDirPath("/downloads/Bundle/game_linux.tar.gz"),
    "/downloads/Bundle/game_linux",
  );
});

Deno.test("generateAudioPlaylists & clean - generates M3U8 playlists and preserves playlists and extracted folders", async () => {
  await withTempDir(async (dir) => {
    const albumDir = join(dir, "OST Bundle", "Game Soundtrack");
    await Deno.mkdir(albumDir, { recursive: true });

    const track1Path = join(albumDir, "01_intro.mp3");
    const track2Path = join(albumDir, "02_boss.flac");
    await Deno.writeTextFile(track1Path, "audio1");
    await Deno.writeTextFile(track2Path, "audio2");

    const archivePath = join(albumDir, "bonus_art.zip");
    const extractedDir = getExtractedDirPath(archivePath);
    const extractedFile = join(extractedDir, "art.png");
    await Deno.mkdir(extractedDir, { recursive: true });
    await Deno.writeTextFile(archivePath, "zipdata");
    await Deno.writeTextFile(extractedFile, "pngdata");

    const items: DownloadInfo[] = [
      {
        name: "Game Soundtrack",
        bundle: "OST Bundle",
        publisher: "Studio",
        gameKey: "k1",
        machineName: "ost_1",
        fileName: "02_boss.flac",
        downloadPath: albumDir,
        filePath: track2Path,
        url: new URL("https://example.com/02_boss.flac"),
        structName: "FLAC",
        date: new Date("2025-01-01T00:00:00Z"),
        file_size: 6,
      },
      {
        name: "Game Soundtrack",
        bundle: "OST Bundle",
        publisher: "Studio",
        gameKey: "k1",
        machineName: "ost_2",
        fileName: "01_intro.mp3",
        downloadPath: albumDir,
        filePath: track1Path,
        url: new URL("https://example.com/01_intro.mp3"),
        structName: "MP3",
        date: new Date("2025-01-01T00:00:00Z"),
        file_size: 6,
      },
      {
        name: "Game Soundtrack",
        bundle: "OST Bundle",
        publisher: "Studio",
        gameKey: "k1",
        machineName: "ost_zip",
        fileName: "bonus_art.zip",
        downloadPath: albumDir,
        filePath: archivePath,
        url: new URL("https://example.com/bonus_art.zip"),
        structName: "ZIP",
        date: new Date("2025-01-01T00:00:00Z"),
        file_size: 7,
      },
    ];

    const generated = await generateAudioPlaylists(items, false);
    assertEquals(generated.length, 1);

    const playlistPath = join(albumDir, "Game Soundtrack.m3u8");
    assert(await exists(playlistPath), "Playlist file should be created");
    const content = await Deno.readTextFile(playlistPath);
    assert(
      content.indexOf("01_intro.mp3") < content.indexOf("02_boss.flac"),
      "Tracks should be sorted naturally",
    );

    // Ensure clean() preserves both the .m3u8 playlist and extracted archive folder when options are enabled
    const options = {
      downloadFolder: dir,
      playlists: true,
      extract: true,
    } as Options;
    const totals = { removedFiles: 0, removedChecksums: 0 } as Totals;
    await clean(items, {}, options, totals);

    assert(
      await exists(playlistPath),
      "Playlist should be preserved by clean()",
    );
    assert(
      await exists(extractedFile),
      "Extracted archive file should be preserved by clean()",
    );
    assertEquals(totals.removedFiles, 0);
  });
});

Deno.test("loadChecksumCache & isChecksumCacheDirty - tracks nested & top-level mutations and resets on writeJsonFile", async () => {
  await withTempDir(async (dir) => {
    await writeJsonFile(dir, "checksums.json", {
      "book.epub": { sha1: "abc" },
    });

    const options = { downloadFolder: dir } as Options;
    const silentProgress = { log: () => {} } as unknown;
    const cache = await loadChecksumCache(
      options,
      silentProgress as Parameters<typeof loadChecksumCache>[1],
    );

    // Reading does not mark dirty
    assertEquals(cache["book.epub"]?.sha1, "abc");
    assertEquals(isChecksumCacheDirty(cache), false);

    // Nested mutation marks dirty
    cache["book.epub"].verifiedSize = 1024;
    assertEquals(isChecksumCacheDirty(cache), true);

    // Saving resets dirty flag
    await writeJsonFile(dir, "checksums.json", cache);
    assertEquals(isChecksumCacheDirty(cache), false);

    // Deleting a key marks dirty
    delete cache["book.epub"];
    assertEquals(isChecksumCacheDirty(cache), true);
  });
});

Deno.test("buildUnclaimedReport - detects unclaimed Choice picks, unredeemed keys, and external links", () => {
  const bundles = [
    {
      gamekey: "choice_key_1",
      created: "2026-03-01T00:00:00Z",
      choices_remaining: 3,
      total_choices: 8,
      product: {
        human_name: "March 2026 Humble Choice",
        machine_name: "march_2026_choice",
        choice_url: "march-2026",
        empty_tpkds: [{ human_name: "Bonus Steam Key" }],
      },
      subproducts: [
        {
          human_name: "External Course",
          machine_name: "external_course",
          downloads: [
            {
              platform: "ebook",
              download_struct: [
                {
                  name: "Redeem Course",
                  external_link: "https://publisher.example.com/redeem",
                },
              ],
            },
          ],
        },
      ],
    },
  ] as unknown as Bundle[];

  const report = buildUnclaimedReport(bundles);
  assertEquals(report.unclaimedChoices.length, 1);
  assertEquals(report.unclaimedChoices[0].choicesRemaining, 3);
  assertEquals(
    report.unclaimedChoices[0].choiceUrl,
    "https://www.humblebundle.com/membership/march-2026",
  );
  assertEquals(report.unredeemedKeys.length, 1);
  assertEquals(report.unredeemedKeys[0].items, ["Bonus Steam Key"]);
  assertEquals(report.externalLinks.length, 1);
  assertEquals(
    report.externalLinks[0].url,
    "https://publisher.example.com/redeem",
  );
  assertEquals(report.unmigratedLegacy.length, 1);
  assertEquals(report.unmigratedLegacy[0].gameKey, "choice_key_1");
});

Deno.test("writeJsonFile - writes compact JSON for large caches and pretty JSON for config files", async () => {
  await withTempDir(async (dir) => {
    await writeJsonFile(dir, "bundles.json", [{ gamekey: "k1" }]);
    await writeJsonFile(dir, "options.json", { parallel: 5 });

    const bundlesRaw = await Deno.readTextFile(join(dir, "bundles.json"));
    const optionsRaw = await Deno.readTextFile(join(dir, "options.json"));

    assertEquals(bundlesRaw, '[{"gamekey":"k1"}]');
    assert(
      optionsRaw.includes("\n"),
      "options.json should remain pretty-printed",
    );
  });
});

Deno.test("writeNfoSidecar - writes album and movie .nfo XML sidecars", async () => {
  await withTempDir(async (dir) => {
    const audioItem: DownloadInfo = {
      name: "OST Track",
      bundle: "Music Bundle",
      publisher: "Composer Studio",
      gameKey: "k1",
      machineName: "ost_track",
      fileName: "track.flac",
      downloadPath: dir,
      filePath: join(dir, "track.flac"),
      url: new URL("https://example.com/track.flac"),
      structName: "FLAC",
      date: new Date("2025-05-10T00:00:00Z"),
    };
    const videoItem: DownloadInfo = {
      name: "Standup Special",
      bundle: "Comedy Bundle",
      publisher: "Comedy Records",
      gameKey: "k2",
      machineName: "special_1",
      fileName: "special.mp4",
      downloadPath: dir,
      filePath: join(dir, "special.mp4"),
      url: new URL("https://example.com/special.mp4"),
      structName: "1080p",
      date: new Date("2025-06-15T00:00:00Z"),
    };

    await writeNfoSidecar(audioItem, true);
    await writeNfoSidecar(videoItem, true);

    const audioNfo = await Deno.readTextFile(join(dir, "track.nfo"));
    const videoNfo = await Deno.readTextFile(join(dir, "special.nfo"));

    assert(audioNfo.includes("<album>"));
    assert(audioNfo.includes("<title>OST Track</title>"));
    assert(videoNfo.includes("<movie>"));
    assert(
      videoNfo.includes("<set>\n    <name>Comedy Bundle</name>\n  </set>"),
    );
  });
});

Deno.test("clean with backupReplaced - moves extra files to .trash and protects .nfo/.trash", async () => {
  await withTempDir(async (dir) => {
    const keepFile = join(dir, "Bundle", "special.mp4");
    const keepNfo = join(dir, "Bundle", "special.nfo");
    const extraFile = join(dir, "Bundle", "old_special.mp4");
    await Deno.mkdir(join(dir, "Bundle"), { recursive: true });
    await Deno.writeTextFile(keepFile, "video");
    await Deno.writeTextFile(keepNfo, "<movie/>");
    await Deno.writeTextFile(extraFile, "old");

    const items: DownloadInfo[] = [{
      name: "Special",
      bundle: "Bundle",
      gameKey: "k1",
      machineName: "special",
      fileName: "special.mp4",
      downloadPath: join(dir, "Bundle"),
      filePath: keepFile,
      url: new URL("https://example.com/special.mp4"),
      structName: "1080p",
      date: new Date(),
    }];
    const options = {
      downloadFolder: dir,
      backupReplaced: true,
    } as Options;
    const totals = { removedFiles: 0, removedChecksums: 0 } as Totals;

    await clean(items, {}, options, totals);
    await deleteEmptyFolders(dir);

    assert(await exists(keepFile));
    assert(
      await exists(keepNfo),
      ".nfo sidecar should be protected by clean()",
    );
    assertEquals(await exists(extraFile), false);
    assert(
      await exists(join(dir, ".trash", "Bundle", "old_special.mp4")),
      "Extra file should be moved into .trash/",
    );
    assertEquals(totals.removedFiles, 1);

    const walked: string[] = [];
    for await (const entry of walkExistingFiles(options)) {
      walked.push(entry.path);
    }
    assertEquals(
      walked.some((p) => p.includes(".trash")),
      false,
      "walkExistingFiles should ignore .trash/",
    );
  });
});

Deno.test("computeAndPrintDiff - reports new bundles, newly migrated bundles, new/changed downloads, and removals", async () => {
  await withTempDir(async (dir) => {
    const prevBundles = [
      {
        gamekey: "legacykey123",
        created: "2013-01-01T00:00:00Z",
        product: {
          human_name: "Classic Bundle",
          machine_name: "classic_bundle",
        },
        subproducts: [],
      },
    ] as unknown as Bundle[];
    const currentBundles = [
      {
        gamekey: "11111111-1111-1111-1111-111111111111",
        created: "2013-01-01T00:00:00Z",
        product: {
          human_name: "Classic Bundle",
          machine_name: "classic_bundle",
        },
        subproducts: [],
      },
      {
        gamekey: "22222222-2222-2222-2222-222222222222",
        created: "2026-01-01T00:00:00Z",
        product: { human_name: "Brand New Bundle", machine_name: "brand_new" },
        subproducts: [],
      },
    ] as unknown as Bundle[];

    const extraPath = join(dir, "stale.epub");
    await Deno.writeTextFile(extraPath, "stale");
    // Book B exists on disk with an outdated hash; Book C is in checksums.json but deleted from disk
    await Deno.writeTextFile(join(dir, "book_b.epub"), "old content");

    const filtered: DownloadInfo[] = [
      {
        name: "Book A",
        bundle: "Brand New Bundle",
        gameKey: "22222222-2222-2222-2222-222222222222",
        machineName: "book_a",
        fileName: "book_a.epub",
        downloadPath: dir,
        filePath: join(dir, "book_a.epub"),
        url: new URL("https://example.com/book_a.epub"),
        structName: "EPUB",
        date: new Date("2026-01-01T00:00:00Z"),
        sha1: "newhash",
      },
      {
        name: "Book B",
        bundle: "Classic Bundle",
        gameKey: "11111111-1111-1111-1111-111111111111",
        machineName: "book_b",
        fileName: "book_b.epub",
        downloadPath: dir,
        filePath: join(dir, "book_b.epub"),
        url: new URL("https://example.com/book_b.epub"),
        structName: "EPUB",
        date: new Date("2013-01-01T00:00:00Z"),
        sha1: "updated_sha1",
      },
      {
        name: "Book C (Deleted from disk)",
        bundle: "Classic Bundle",
        gameKey: "11111111-1111-1111-1111-111111111111",
        machineName: "book_c",
        fileName: "book_c.epub",
        downloadPath: dir,
        filePath: join(dir, "book_c.epub"),
        url: new URL("https://example.com/book_c.epub"),
        structName: "EPUB",
        date: new Date("2013-01-01T00:00:00Z"),
        sha1: "same_sha1",
      },
    ];
    const checksums: Record<string, Checksums> = {
      "book_b.epub": { sha1: "old_sha1" },
      "book_c.epub": { sha1: "same_sha1" },
    };

    const report = await computeAndPrintDiff(
      prevBundles,
      currentBundles,
      filtered,
      checksums,
      { downloadFolder: dir, json: false } as Options,
    );

    assertEquals(report.newlyMigratedBundles.length, 1);
    assertEquals(report.newBundles.length, 1);
    assertEquals(report.newDownloads.length, 2); // Book A + deleted-from-disk Book C
    assertEquals(report.changedDownloads.length, 1);
    assertEquals(report.removedFiles.length, 1);
  });
});

Deno.test("pruneTrash - deletes files older than maxAgeDays and preserves recent files", async () => {
  await withTempDir(async (dir) => {
    const trashDir = join(dir, ".trash", "2020-01-01");
    await Deno.mkdir(trashDir, { recursive: true });
    const oldFile = join(trashDir, "old.epub");
    const newFile = join(trashDir, "new.epub");
    await Deno.writeTextFile(oldFile, "old");
    await Deno.writeTextFile(newFile, "new");

    const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    await Deno.utime(oldFile, oldDate, oldDate);

    const dryDeleted = await pruneTrash(dir, 30, true);
    assertEquals(dryDeleted, 1);
    assertEquals(await exists(oldFile), true);

    const realDeleted = await pruneTrash(dir, 30, false);
    assertEquals(realDeleted, 1);
    assertEquals(await exists(oldFile), false);
    assertEquals(await exists(newFile), true);
  });
});

Deno.test("writeExternalLinkSidecars - creates .url sidecar files for external-link items", async () => {
  await withTempDir(async (dir) => {
    const bundles: Bundle[] = [
      {
        gamekey: "gk_ext_1",
        created: "2026-01-01T00:00:00Z",
        product: {
          machine_name: "ext_bundle",
          human_name: "External Bundle",
          category: "bundle",
          empty_tpkds: {},
          post_purchase_text: "",
        },
        subproducts: [
          {
            machine_name: "ext_sub",
            human_name: "External Course",
            url: "",
            downloads: [
              {
                platform: "ebook",
                machine_name: "ext_dl",
                download_struct: [
                  {
                    name: "Course Link",
                    external_link: "https://example.com/course",
                  },
                ],
              },
            ],
            payee: { human_name: "Maker", machine_name: "maker" },
            icon: "",
            custom_download_page_box_css: "",
            custom_download_page_box_html: "",
          },
        ],
        tpkd_dict: { all_tpks: [] },
      } as unknown as Bundle,
    ];

    const created = await writeExternalLinkSidecars(bundles, {
      downloadFolder: dir,
      bundleFolders: true,
      dryRun: false,
    } as Options);

    assertEquals(created, 1);
    const sidecarPath = join(
      dir,
      "External Bundle",
      "External Course (Course Link).url",
    );
    assertEquals(await exists(sidecarPath), true);
    const content = await Deno.readTextFile(sidecarPath);
    assert(content.includes("URL=https://example.com/course"));
  });
});

Deno.test("writeOpfSidecar - falls back to embedded PDF Author when publisher is omitted", async () => {
  await withTempDir(async (dir) => {
    const pdfPath = join(dir, "embedded.pdf");
    await Deno.writeTextFile(
      pdfPath,
      "%PDF-1.4\n1 0 obj\n<< /Author (Jane Doe) >>\nendobj\n%%EOF\n",
    );
    await writeOpfSidecar({
      name: "Embedded Book",
      bundle: "Tech Bundle",
      gameKey: "gk_pdf",
      machineName: "embedded_book",
      fileName: "embedded.pdf",
      downloadPath: dir,
      filePath: pdfPath,
      url: new URL("https://example.com/embedded.pdf"),
      structName: "PDF",
      date: new Date("2026-01-01T00:00:00Z"),
    } as DownloadInfo);

    const opf = await Deno.readTextFile(join(dir, "embedded.opf"));
    assert(opf.includes('<dc:creator opf:role="aut">Jane Doe</dc:creator>'));
    assert(opf.includes("<dc:publisher>Jane Doe</dc:publisher>"));
  });
});

Deno.test("writeOpfSidecar - reads PDF /Author from tail >64 KiB even when publisher is set", async () => {
  await withTempDir(async (dir) => {
    const pdfPath = join(dir, "tail_author.pdf");
    const padding = " ".repeat(70_000);
    await Deno.writeTextFile(
      pdfPath,
      `%PDF-1.4\n${padding}\n2 0 obj\n<< /Author (Tail \\(Author\\)) >>\nendobj\n%%EOF\n`,
    );
    await writeOpfSidecar({
      name: "Tail Book",
      bundle: "Tech Bundle",
      publisher: "Packt Publishing",
      gameKey: "gk_pdf_tail",
      machineName: "tail_book",
      fileName: "tail_author.pdf",
      downloadPath: dir,
      filePath: pdfPath,
      url: new URL("https://example.com/tail_author.pdf"),
      structName: "PDF",
      date: new Date("2026-01-01T00:00:00Z"),
    } as DownloadInfo);

    const opf = await Deno.readTextFile(join(dir, "tail_author.opf"));
    assert(
      opf.includes('<dc:creator opf:role="aut">Tail (Author)</dc:creator>'),
    );
    assert(opf.includes("<dc:publisher>Packt Publishing</dc:publisher>"));
  });
});

Deno.test("clean - preserves catalog.csv and .m3u8 playlists when --playlists is false", async () => {
  await withTempDir(async (dir) => {
    const bundleDir = join(dir, "Audio Bundle");
    await Deno.mkdir(bundleDir, { recursive: true });
    const mp3Path = join(bundleDir, "track.mp3");
    const m3u8Path = join(bundleDir, "Audio Bundle.m3u8");
    const catalogPath = join(dir, "catalog.csv");
    await Deno.writeTextFile(mp3Path, "mp3");
    await Deno.writeTextFile(m3u8Path, "#EXTM3U\ntrack.mp3\n");
    await Deno.writeTextFile(catalogPath, "title\n");

    const totals: Totals = {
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
    };
    await clean(
      [
        {
          name: "Track",
          bundle: "Audio Bundle",
          gameKey: "gk_audio",
          machineName: "track",
          fileName: "track.mp3",
          downloadPath: bundleDir,
          filePath: mp3Path,
          url: new URL("https://example.com/track.mp3"),
          structName: "MP3",
          date: new Date(),
        } as DownloadInfo,
      ],
      {},
      {
        downloadFolder: dir,
        clean: true,
        playlists: false,
        dryRun: false,
      } as unknown as Options,
      totals,
      new MultiBarWrapper({ quietTerminal: true }),
    );

    assertEquals(await exists(catalogPath), true);
    assertEquals(await exists(m3u8Path), true);
    assertEquals(totals.removedFiles, 0);
  });
});

Deno.test("isUnmigratedLegacyBundle - treats Choice group/<uuid> as migrated", () => {
  assertEquals(
    isUnmigratedLegacyBundle({
      gamekey: "group/11111111-2222-3333-4444-555555555555",
    } as Bundle),
    false,
  );
  assertEquals(
    isUnmigratedLegacyBundle({ gamekey: "legacykey1234" } as Bundle),
    true,
  );
});

Deno.test("writeComicInfoSidecar - generates ComicInfo.xml for .cbz and skips .pdf", async () => {
  await withTempDir(async (dir) => {
    await writeComicInfoSidecar({
      name: "Saga Vol. 3",
      bundle: "Image Comics Bundle",
      publisher: "Image Comics",
      gameKey: "gk_comic",
      machineName: "saga_v3",
      fileName: "Saga Vol. 3.cbz",
      downloadPath: dir,
      filePath: join(dir, "Saga Vol. 3.cbz"),
      url: new URL("https://example.com/saga_v3.cbz"),
      structName: "CBZ",
      date: new Date("2025-06-15T00:00:00Z"),
    } as DownloadInfo);

    const xmlPath = join(dir, "Saga Vol. 3.xml");
    assertEquals(await exists(xmlPath), true);
    const xml = await Deno.readTextFile(xmlPath);
    assert(xml.includes("<Title>Saga Vol. 3</Title>"));
    assert(xml.includes("<Number>3</Number>"));
    assert(xml.includes("<Series>Image Comics Bundle</Series>"));
  });
});

Deno.test("pruneTrash - cleans stale .part files even when .trash/ does not exist", async () => {
  await withTempDir(async (dir) => {
    const stalePart = join(dir, "orphan.pdf.part");
    await Deno.writeTextFile(stalePart, "partial");
    const removed = await pruneTrash(dir, undefined, false);
    assertEquals(removed, 1);
    assertEquals(await exists(stalePart), false);
  });
});

Deno.test("writeComicInfoSidecar - parses #N numbers, omits invalid dates, and strips XML control chars", async () => {
  await withTempDir(async (dir) => {
    await writeComicInfoSidecar({
      name: "Saga #3\x00",
      bundle: "Image Comics",
      publisher: "Image\x0B",
      gameKey: "gk1",
      machineName: "saga_3",
      fileName: "Saga #3.cbz",
      downloadPath: dir,
      filePath: join(dir, "Saga #3.cbz"),
      url: new URL("https://example.com/saga3.cbz"),
      productUrl: "https://example.com/product/saga",
      structName: "CBZ",
      date: new Date("invalid"),
    } as DownloadInfo);

    const xml = await Deno.readTextFile(join(dir, "Saga #3.xml"));
    assert(xml.includes("<Title>Saga #3</Title>"));
    assert(xml.includes("<Number>3</Number>"));
    assert(xml.includes("<Web>https://example.com/product/saga</Web>"));
    assertEquals(xml.includes("1970"), false);
    assertEquals(xml.includes("\x00"), false);
    assertEquals(xml.includes("\x0B"), false);
  });
});

Deno.test("clean - preserves extracted archive directory even when --extract is not re-passed", async () => {
  await withTempDir(async (dir) => {
    const zipPath = join(dir, "pack.zip");
    const extractedDir = join(dir, "pack");
    const extractedFile = join(extractedDir, "track01.flac");
    await Deno.writeTextFile(zipPath, "zip");
    await Deno.mkdir(extractedDir, { recursive: true });
    await Deno.writeTextFile(extractedFile, "audio");

    const filtered: DownloadInfo[] = [{
      name: "Pack",
      bundle: "Bundle",
      gameKey: "gk",
      machineName: "pack",
      fileName: "pack.zip",
      downloadPath: dir,
      filePath: zipPath,
      url: new URL("https://example.com/pack.zip"),
      structName: "FLAC",
      date: new Date(),
    } as DownloadInfo];
    const totals = { removedFiles: 0, removedChecksums: 0 } as Totals;
    await clean(filtered, {}, {
      downloadFolder: dir,
      extract: false,
    } as Options, totals);
    assertEquals(totals.removedFiles, 0);
    assertEquals(await exists(extractedFile), true);
  });
});

Deno.test("walkExistingFiles - handles nonexistent downloadFolder gracefully", async () => {
  const collected: string[] = [];
  for await (
    const entry of walkExistingFiles({
      downloadFolder: "/tmp/nonexistent_hb_dir_99999999",
    } as Options)
  ) {
    collected.push(entry.path);
  }
  assertEquals(collected, []);
});

Deno.test("exportCatalog & buildOpdsFeedXml - writes valid OPDS 1.2 XML feed when opds is enabled", async () => {
  await withTempDir(async (dir) => {
    const items: DownloadInfo[] = [{
      name: "Rust & Systems",
      bundle: "Programming Bundle",
      publisher: "No Starch",
      gameKey: "gk_rust",
      machineName: "rust_sys",
      fileName: "rust_sys.epub",
      downloadPath: join(dir, "Programming Bundle"),
      filePath: join(dir, "Programming Bundle", "rust_sys.epub"),
      url: new URL("https://example.com/rust_sys.epub"),
      structName: "EPUB",
      file_size: 4096,
      date: new Date("2026-02-01T00:00:00Z"),
    } as DownloadInfo];

    await exportCatalog(items, dir, { opds: true });
    assertEquals(await exists(join(dir, "opds.xml")), true);
    const opds = buildOpdsFeedXml(items, dir);
    assert(opds.includes("application/epub+zip"));
    assert(opds.includes("Programming%20Bundle/rust_sys.epub"));
    assert(opds.includes("Rust &amp; Systems"));
  });
});

Deno.test("runDoctorDiagnostics - flags corrupt checksums.json and healthy folder", async () => {
  await withTempDir(async (dir) => {
    const healthyReport = await runDoctorDiagnostics({
      downloadFolder: dir,
      authToken: "tok",
      json: false,
    } as Options);
    assertEquals(healthyReport.healthy, true);

    await Deno.writeTextFile(join(dir, "checksums.json"), "{corrupt");
    const badReport = await runDoctorDiagnostics({
      downloadFolder: dir,
      authToken: "tok",
      json: false,
    } as Options);
    assertEquals(badReport.healthy, false);
  });
});

Deno.test("exportChecksumManifests - writes sorted GNU SHA1SUMS & MD5SUMS and clean() protects them", async () => {
  await withTempDir(async (dir) => {
    await Deno.mkdir(join(dir, "Bundle A"), { recursive: true });
    const fileA = join(dir, "Bundle A", "book_a.epub");
    const fileB = join(dir, "book_b.pdf");
    await Deno.writeTextFile(fileA, "hello world");
    await Deno.writeTextFile(fileB, "pdf content");

    const checksums: Record<string, Checksums> = {
      "Bundle A/book_a.epub": {
        sha1: "2aae6c35c94fcfb415dbe95f408b9ce91ee846ed",
        md5: "5eb63bbbe01eeed093cb22bb8f5acdc3",
        verifiedSize: 11,
      },
      "book_b.pdf": {
        sha1: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        md5: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        verifiedSize: 11,
      },
      "missing.epub": {
        sha1: "cccccccccccccccccccccccccccccccccccccccc",
        md5: "dddddddddddddddddddddddddddddddd",
        verifiedSize: 10,
      },
    };

    const res = await exportChecksumManifests(checksums, dir, "both", false);
    assertEquals(res.sha1Count, 2);
    assertEquals(res.md5Count, 2);
    assertEquals(res.writtenFiles.length, 2);

    const sha1Text = await Deno.readTextFile(join(dir, "SHA1SUMS"));
    assertEquals(
      sha1Text,
      "2aae6c35c94fcfb415dbe95f408b9ce91ee846ed  Bundle A/book_a.epub\n" +
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  book_b.pdf\n",
    );
    const md5Text = await Deno.readTextFile(join(dir, "MD5SUMS"));
    assertEquals(
      md5Text,
      "5eb63bbbe01eeed093cb22bb8f5acdc3  Bundle A/book_a.epub\n" +
        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb  book_b.pdf\n",
    );

    // walkExistingFiles skips SHA1SUMS/MD5SUMS at root
    const walkedNames: string[] = [];
    for await (
      const f of walkExistingFiles({ downloadFolder: dir } as Options)
    ) {
      walkedNames.push(f.name);
    }
    assertEquals(walkedNames.includes("SHA1SUMS"), false);
    assertEquals(walkedNames.includes("MD5SUMS"), false);

    // clean() preserves SHA1SUMS and MD5SUMS
    const totals = { removedFiles: 0, removedChecksums: 0 } as Totals;
    await clean(
      [
        {
          filePath: fileA,
          fileName: "book_a.epub",
          downloadPath: join(dir, "Bundle A"),
        },
        { filePath: fileB, fileName: "book_b.pdf", downloadPath: dir },
      ] as DownloadInfo[],
      checksums,
      { downloadFolder: dir } as Options,
      totals,
    );
    assertEquals(await exists(join(dir, "SHA1SUMS")), true);
    assertEquals(await exists(join(dir, "MD5SUMS")), true);
  });
});

Deno.test("findAndDedupDuplicates - detects duplicates, skips existing hardlinks, and deduplicates with --dedup-disk", async () => {
  await withTempDir(async (dir) => {
    await Deno.mkdir(join(dir, "Bundle 1"), { recursive: true });
    await Deno.mkdir(join(dir, "Bundle 2"), { recursive: true });
    const f1 = join(dir, "Bundle 1", "comic.cbz");
    const f2 = join(dir, "Bundle 2", "comic.cbz");
    const f3 = join(dir, "Bundle 2", "comic_already_linked.cbz");
    const unique = join(dir, "Bundle 1", "unique.epub");

    await Deno.writeTextFile(f1, "identical-payload-bytes-123456");
    await Deno.writeTextFile(f2, "identical-payload-bytes-123456");
    await Deno.link(f1, f3);
    await Deno.writeTextFile(unique, "different-content");

    // 1. Report-only scan (even with empty checksums cache -> hashes size-colliding files on demand)
    const report = await findAndDedupDuplicates(
      {},
      dir,
      { downloadFolder: dir, json: false, parallel: 2 } as Options,
    );
    assertEquals(report.totalFilesScanned, 4);
    assertEquals(report.duplicateGroups.length, 1);
    assertEquals(report.totalDuplicateFiles, 1); // f3 is already hardlinked so NOT counted as wasted!
    assertEquals(report.wastedBytes, 30);
    assertEquals(report.hardlinkedFiles, 0);

    // 2. Dry-run --dedup-disk does not change inodes
    const statBefore = await Deno.stat(f2);
    const dryReport = await findAndDedupDuplicates(
      {},
      dir,
      {
        downloadFolder: dir,
        dedupDisk: true,
        dryRun: true,
        json: false,
        parallel: 2,
      } as Options,
    );
    assertEquals(dryReport.hardlinkedFiles, 1);
    assertEquals(dryReport.reclaimedBytes, 30);
    const statAfterDry = await Deno.stat(f2);
    assertEquals(statAfterDry.ino, statBefore.ino);

    // 3. Real --dedup-disk replaces f2 with a hardlink to f1
    const dedupReport = await findAndDedupDuplicates(
      {},
      dir,
      {
        downloadFolder: dir,
        dedupDisk: true,
        dryRun: false,
        json: false,
        parallel: 2,
      } as Options,
    );
    assertEquals(dedupReport.hardlinkedFiles, 1);
    assertEquals(dedupReport.reclaimedBytes, 30);

    const st1 = await Deno.stat(f1);
    const st2 = await Deno.stat(f2);
    if (st1.ino !== null && st2.ino !== null) {
      assertEquals(st2.ino, st1.ino);
    }
    assertEquals(await Deno.readTextFile(f2), "identical-payload-bytes-123456");

    // 4. Subsequent scan reports 0 wasted bytes
    const rescan = await findAndDedupDuplicates(
      {},
      dir,
      { downloadFolder: dir, json: false, parallel: 2 } as Options,
    );
    assertEquals(rescan.totalDuplicateFiles, 0);
    assertEquals(rescan.wastedBytes, 0);
  });
});

Deno.test("clean --backup-replaced & restoreTrash - records .trash/manifest.json and restores files", async () => {
  await withTempDir(async (dir) => {
    const bundleDir = join(dir, "My Bundle");
    await Deno.mkdir(bundleDir, { recursive: true });
    const keep = join(bundleDir, "keep.epub");
    const extra = join(bundleDir, "deleted_book.epub");
    await Deno.writeTextFile(keep, "keep");
    await Deno.writeTextFile(extra, "restore-me");

    const totals = { removedFiles: 0, removedChecksums: 0 } as Totals;
    await clean(
      [{
        filePath: keep,
        downloadPath: bundleDir,
        fileName: "keep.epub",
      } as DownloadInfo],
      {},
      { downloadFolder: dir, backupReplaced: true } as Options,
      totals,
    );

    assertEquals(await exists(extra), false);
    assertEquals(
      await exists(join(dir, ".trash", "manifest.json")),
      true,
    );

    // Dry-run restore does not move file yet
    const dryRes = await restoreTrash(dir, { dryRun: true });
    assertEquals(dryRes.restored, 1);
    assertEquals(await exists(extra), false);

    // Real restore puts file back and cleans manifest
    const realRes = await restoreTrash(dir, { dryRun: false });
    assertEquals(realRes.restored, 1);
    assertEquals(await exists(extra), true);
    assertEquals(await Deno.readTextFile(extra), "restore-me");
  });
});

Deno.test("runDoctorDiagnostics --fix - cleans stale lock, orphaned .part/.part.meta, and backs up corrupt JSON", async () => {
  await withTempDir(async (dir) => {
    await Deno.writeTextFile(
      join(dir, LOCK_FILE_NAME),
      JSON.stringify({ pid: 999_999_999, createdAt: "2020-01-01T00:00:00Z" }),
    );
    await Deno.writeTextFile(join(dir, "broken.pdf.part"), "partial");
    await Deno.writeTextFile(join(dir, "broken.pdf.part.meta"), "{}");
    await Deno.writeTextFile(join(dir, "checksums.json"), "{corrupt");

    const report = await runDoctorDiagnostics({
      downloadFolder: dir,
      fix: true,
      json: true,
    } as Options);

    assert(report.fixesApplied && report.fixesApplied.length >= 3);
    assertEquals(await exists(join(dir, LOCK_FILE_NAME)), false);
    assertEquals(await exists(join(dir, "broken.pdf.part")), false);
    assertEquals(await exists(join(dir, "broken.pdf.part.meta")), false);
    assertEquals(await exists(join(dir, "checksums.json")), false);
  });
});

Deno.test("writeComicInfoSidecar (embedInCbz) & writeSeriesJsonSidecar - embeds ComicInfo.xml in CBZ and writes series.json", async () => {
  await withTempDir(async (dir) => {
    const enc = new TextEncoder();
    const pageBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const nameBytes = enc.encode("001.jpg");
    const checksum = crc32(pageBytes);
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, pageBytes.length, true);
    lv.setUint32(22, pageBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, pageBytes.length, true);
    cv.setUint32(24, pageBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cd.set(nameBytes, 46);

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, 1, true);
    ev.setUint16(10, 1, true);
    ev.setUint32(12, cd.length, true);
    ev.setUint32(16, lh.length + pageBytes.length, true);

    const cbzBytes = new Uint8Array(
      lh.length + pageBytes.length + cd.length + eocd.length,
    );
    cbzBytes.set(lh, 0);
    cbzBytes.set(pageBytes, lh.length);
    cbzBytes.set(cd, lh.length + pageBytes.length);
    cbzBytes.set(eocd, lh.length + pageBytes.length + cd.length);

    const cbzPath = join(dir, "Saga Vol. 1.cbz");
    await Deno.writeFile(cbzPath, cbzBytes);

    const item: DownloadInfo = {
      name: "Saga Vol. 1",
      bundle: "Image Comics Bundle",
      publisher: "Image Comics",
      gameKey: "gk_saga",
      machineName: "saga_1",
      fileName: "Saga Vol. 1.cbz",
      downloadPath: dir,
      filePath: cbzPath,
      url: new URL("https://example.com/saga1.cbz"),
      structName: "CBZ",
      date: new Date("2025-05-01T00:00:00Z"),
    };

    await writeComicInfoSidecar(item, true, true);
    await writeSeriesJsonSidecar(item, true);

    const integrity = await verifyZipArchiveIntegrity(cbzPath);
    assertEquals(integrity.valid, true);
    const embedded = await withZipArchive(cbzPath, async (archive) => {
      const bytes = await archive.readEntry("ComicInfo.xml");
      return bytes ? new TextDecoder().decode(bytes) : undefined;
    });
    assert(embedded?.includes("<Title>Saga Vol. 1</Title>"));
    assert(embedded?.includes("<Number>1</Number>"));
    assert(embedded?.includes("<PageCount>1</PageCount>"));

    const seriesJson = await readJsonFile<{ metadata: { name: string } }>(
      dir,
      "series.json",
    );
    assertEquals(seriesJson.metadata.name, "Image Comics Bundle");
  });
});

Deno.test("bundleMatchesFilters - strictly enforces --publisher and --exclude on bundle title", () => {
  const bundle: Bundle = {
    gamekey: "gk_manga",
    created: "2026-01-10T00:00:00Z",
    product: {
      human_name: "Manga Mega Bundle",
      machine_name: "manga_mega",
      category: "bundle",
      empty_tpkds: {},
      post_purchase_text: "",
    },
    subproducts: [
      {
        human_name: "Blade Chronicle Vol. 1",
        machine_name: "blade_1",
        payee: { human_name: "Kodansha", machine_name: "kodansha" },
        url: "",
        icon: "",
        custom_download_page_box_css: "",
        custom_download_page_box_html: "",
        downloads: [],
      },
    ],
    tpkd_dict: { all_tpks: [] },
  } as unknown as Bundle;

  // --publisher must NOT be bypassed by bundle title matching
  assertEquals(
    bundleMatchesFilters(bundle, compileItemFilters({ publisher: "O'Reilly" })),
    false,
  );
  assertEquals(
    bundleMatchesFilters(bundle, compileItemFilters({ publisher: "Kodansha" })),
    true,
  );

  // --exclude matching bundle title must exclude the bundle even if subproduct name differs
  assertEquals(
    bundleMatchesFilters(bundle, compileItemFilters({ exclude: "Manga" })),
    false,
  );
});

Deno.test("restoreTrash - blocks path traversal outside downloadFolder", async () => {
  await withTempDir(async (dir) => {
    const trashDir = join(dir, ".trash");
    await Deno.mkdir(trashDir, { recursive: true });
    await Deno.writeTextFile(join(trashDir, "evil.epub"), "pwn");
    await Deno.writeTextFile(
      join(trashDir, "manifest.json"),
      JSON.stringify([
        {
          originalPath: join(dir, "..", "escaped_by_trash.epub"),
          trashRelativePath: "evil.epub",
          trashedAt: new Date().toISOString(),
        },
      ]),
    );
    const res = await restoreTrash(dir, {});
    assertEquals(res.restored, 0);
    assertEquals(res.skipped, 1);
    assertEquals(await exists(join(dir, "..", "escaped_by_trash.epub")), false);
  });
});

Deno.test("runDoctorDiagnostics --fix - refuses to delete .part files while live PID holds lockfile", async () => {
  await withTempDir(async (dir) => {
    const lockPath = join(dir, LOCK_FILE_NAME);
    const activePart = join(dir, "inflight.epub.part");
    await Deno.writeTextFile(
      lockPath,
      JSON.stringify({
        pid: Deno.pid,
        command: "ebooks",
        createdAt: new Date().toISOString(),
      }),
    );
    await Deno.writeTextFile(activePart, "active-download-bytes");

    const report = await runDoctorDiagnostics({
      downloadFolder: dir,
      authToken: "tok",
      fix: true,
      json: false,
    } as Options);

    assertEquals(await exists(activePart), true);
    assertEquals(await exists(lockPath), true);
    assertEquals(report.fixesApplied.length, 0);
  });
});
