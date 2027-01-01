import { assert, assertEquals } from "@std/assert";
import { exists } from "@std/fs/exists";
import { join } from "@std/path";
import { convertCbrToCbz, optimizeCbzLibrary } from "../../utils/cbr2cbz.ts";
import {
  createTrackedChecksumMap,
  openLibraryStateStore,
} from "../../utils/sqliteCatalog.ts";
import {
  extractZipArchiveDetailed,
  verifyZipArchiveIntegrity,
  withZipArchive,
  writeStoredZip,
  writeStoredZipDetailed,
} from "../../utils/zipReader.ts";
import { DownloadInfo, Options } from "../../types/general.ts";

Deno.test("cbr2cbz - converts PKZIP-in-CBR to Stored CBZ with embedded ComicInfo.xml and preserves originalApiHash", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const cbrPath = join(dir, "Hellboy Vol. 2.cbr");
    const cbzPath = join(dir, "Hellboy Vol. 2.cbz");

    // Build a valid PKZIP archive saved with a `.cbr` extension (common Humble publisher quirk)
    const enc = new TextEncoder();
    const wrote = await writeStoredZip(cbrPath, [
      { name: "001.jpg", data: enc.encode("fake-jpeg-page-1") },
      { name: "002.jpg", data: enc.encode("fake-jpeg-page-2") },
    ]);
    assertEquals(wrote, true);

    const item: DownloadInfo = {
      name: "Hellboy Vol. 2: Wake the Devil",
      bundle: "Dark Horse Horror Bundle",
      publisher: "Dark Horse Comics",
      gameKey: "gk_dh",
      machineName: "hellboy_2",
      fileName: "Hellboy Vol. 2.cbr",
      downloadPath: dir,
      filePath: cbrPath,
      url: new URL("https://example.com/hellboy_2.cbr"),
      structName: "CBR",
      sha1: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      date: new Date("2025-10-31T00:00:00Z"),
    };

    const checksums = createTrackedChecksumMap();
    const res = await convertCbrToCbz([item], checksums, {
      downloadFolder: dir,
      embedComicInfo: true,
      deleteOriginal: true,
      json: true,
    } as Options);

    assertEquals(res.converted, 1);
    assertEquals(res.failed, 0);
    assertEquals(res.deletedOriginals, 1);
    assertEquals(await exists(cbzPath), true);
    assertEquals(await exists(cbrPath), false);

    // Verify CBZ archive passes full CRC-32 integrity check and contains smart ComicInfo.xml
    const integrity = await verifyZipArchiveIntegrity(cbzPath);
    assertEquals(integrity.valid, true);

    await withZipArchive(cbzPath, async (archive) => {
      assertEquals(archive.hasEntry("ComicInfo.xml", true), true);
      const xmlBytes = await archive.readEntry("ComicInfo.xml");
      const xml = new TextDecoder().decode(xmlBytes);
      assert(xml.includes("<Series>Hellboy</Series>"));
      assert(xml.includes("<Volume>2</Volume>"));
      assert(xml.includes("<StoryArc>Dark Horse Horror Bundle</StoryArc>"));
      assert(xml.includes("<PageCount>2</PageCount>"));
    });

    const cached = checksums["Hellboy Vol. 2.cbz"];
    assertEquals(cached?.embeddedComicInfo, true);
    assertEquals(
      cached?.originalApiHash,
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa|",
    );
    assert(Boolean(cached?.sha1 && cached.sha1.length === 40));

    // Re-running after --delete-original must report Already CBZ (not Missing on Disk)
    const second = await convertCbrToCbz([item], checksums, {
      downloadFolder: dir,
      deleteOriginal: true,
      json: true,
    } as Options);
    assertEquals(second.converted, 0);
    assertEquals(second.skippedExisting, 1);
    assertEquals(second.skippedMissing, 0);
    assertEquals(second.failures, []);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("zipReader - detailed extraction & stored zip error reasons + double-dot filenames", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const enc = new TextEncoder();

    // Legitimate double-dot inside a filename segment must be allowed
    const okZip = join(dir, "double-dot.cbz");
    const okRes = await writeStoredZipDetailed(okZip, [
      { name: "issue..01.jpg", data: enc.encode("image-data") },
    ]);
    assertEquals(okRes.ok, true);

    // Path traversal segment must be rejected with a reason and zero leaked .zip.tmp files
    const badPathZip = join(dir, "unsafe.cbz");
    const badPathRes = await writeStoredZipDetailed(badPathZip, [
      { name: "../escape.jpg", data: enc.encode("nope") },
    ]);
    assertEquals(badPathRes.ok, false);
    assert(badPathRes.reason?.includes("Unsafe entry name"));
    for await (const e of Deno.readDir(dir)) {
      assert(!e.name.endsWith(".zip.tmp"), `Leaked temp file: ${e.name}`);
    }

    // Corrupt a byte inside the stored payload (after 30-byte LFH + filename) to trigger a CRC-32 mismatch
    const bytes = await Deno.readFile(okZip);
    const payloadOffset = 30 + enc.encode("issue..01.jpg").byteLength;
    assertEquals(
      new TextDecoder().decode(
        bytes.subarray(payloadOffset, payloadOffset + 10),
      ),
      "image-data",
    );
    bytes[payloadOffset] ^= 0xff;
    const corruptZip = join(dir, "corrupt.cbz");
    await Deno.writeFile(corruptZip, bytes);

    const ext = await extractZipArchiveDetailed(corruptZip, join(dir, "out"));
    assertEquals(ext.status, "failed");
    assert(ext.reason?.includes("issue..01.jpg"));
    assert(ext.reason?.includes("CRC-32"));
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("optimize-cbz - records detailed failure filename and reason for invalid CBZ", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const badCbz = join(dir, "Broken Comic.cbz");
    await Deno.writeTextFile(badCbz, "not-a-valid-zip-file");

    const item: DownloadInfo = {
      name: "Broken Comic",
      bundle: "Test Bundle",
      publisher: "Test Publisher",
      gameKey: "gk_bad",
      machineName: "broken_comic",
      fileName: "Broken Comic.cbz",
      downloadPath: dir,
      filePath: badCbz,
      url: new URL("https://example.com/broken.cbz"),
      structName: "CBZ",
      date: new Date("2025-10-31T00:00:00Z"),
    };

    const checksums = createTrackedChecksumMap();
    const res = await optimizeCbzLibrary([item], checksums, {
      downloadFolder: dir,
      cbzFormat: "webp",
      dryRun: true,
      json: true,
    } as Options);

    assertEquals(res.failed, 1);
    assertEquals(res.failures.length, 1);
    assertEquals(res.failures[0].fileName, "Broken Comic.cbz");
    assertEquals(res.failures[0].filePath, badCbz);
    assert(res.failures[0].reason.includes("Central Directory"));
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

function makeVp8xWebpHeader(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(32);
  buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  buf.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  buf.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >> 8) & 0xff;
  buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff;
  buf[28] = (h >> 8) & 0xff;
  buf[29] = (h >> 16) & 0xff;
  return buf;
}

Deno.test("optimize-cbz - fast-skips already-sized Stored WebP CBZs via in-ZIP header peek and SQLite decision cache", async () => {
  const dir = await Deno.makeTempDir();
  const store = await openLibraryStateStore(dir);
  try {
    const sizedCbz = join(dir, "Already Sized.cbz");
    const tallCbz = join(dir, "Tall Pages.cbz");

    assertEquals(
      await writeStoredZip(sizedCbz, [
        { name: "001.webp", data: makeVp8xWebpHeader(1600, 2400) },
        { name: "002.webp", data: makeVp8xWebpHeader(1500, 2200) },
      ]),
      true,
    );
    assertEquals(
      await writeStoredZip(tallCbz, [
        { name: "001.webp", data: makeVp8xWebpHeader(1600, 2400) },
        { name: "002.webp", data: makeVp8xWebpHeader(2000, 3200) },
      ]),
      true,
    );

    const makeItem = (name: string, filePath: string): DownloadInfo => ({
      name,
      bundle: "Test Bundle",
      publisher: "Test Publisher",
      gameKey: "gk_fast",
      machineName: name.toLowerCase().replaceAll(" ", "_"),
      fileName: `${name}.cbz`,
      downloadPath: dir,
      filePath,
      url: new URL("https://example.com/comic.cbz"),
      structName: "CBZ",
      date: new Date("2025-10-31T00:00:00Z"),
    });

    const sizedItem = makeItem("Already Sized", sizedCbz);
    const tallItem = makeItem("Tall Pages", tallCbz);
    const checksums = createTrackedChecksumMap();

    // 1. Dry-run with maxHeight=2400: in-ZIP header peek skips Already Sized and flags Tall Pages
    const dryRes = await optimizeCbzLibrary(
      [sizedItem, tallItem],
      checksums,
      {
        downloadFolder: dir,
        cbzFormat: "webp",
        cbzQuality: 82,
        cbzMaxHeight: 2400,
        allPages: true,
        dryRun: true,
        json: true,
      } as Options,
      undefined,
      undefined,
      store,
    );
    assertEquals(dryRes.skippedNoPng, 1);
    assertEquals(dryRes.optimized, 1);

    // 2. Non-dry run on Already Sized records `no_eligible` in SQLite metadata_cache
    const liveRes = await optimizeCbzLibrary(
      [sizedItem],
      checksums,
      {
        downloadFolder: dir,
        cbzFormat: "webp",
        cbzQuality: 82,
        cbzMaxHeight: 2400,
        allPages: true,
        json: true,
      } as Options,
      undefined,
      undefined,
      store,
    );
    assertEquals(liveRes.skippedNoPng, 1);
    assertEquals(liveRes.skippedCached, 0);
    assertEquals(liveRes.optimized, 0);
    const cachedMap = store.loadCachedMetadataBySource("optimize-cbz");
    assertEquals(cachedMap.size, 1);

    // 2b. Repeat run with identical settings hits 0 ms SQLite cache (`skippedCached === 1`)
    const cachedRes = await optimizeCbzLibrary(
      [sizedItem],
      checksums,
      {
        downloadFolder: dir,
        cbzFormat: "webp",
        cbzQuality: 82,
        cbzMaxHeight: 2400,
        allPages: true,
        json: true,
      } as Options,
      undefined,
      undefined,
      store,
    );
    assertEquals(cachedRes.skippedCached, 1);
    assertEquals(cachedRes.skippedNoPng, 0);
    assertEquals(cachedRes.optimized, 0);

    // 3. Changing maxHeight to 1600 invalidates cache and detects 2400px pages as oversized
    const tighterRes = await optimizeCbzLibrary(
      [sizedItem],
      checksums,
      {
        downloadFolder: dir,
        cbzFormat: "webp",
        cbzQuality: 82,
        cbzMaxHeight: 1600,
        allPages: true,
        dryRun: true,
        json: true,
      } as Options,
      undefined,
      undefined,
      store,
    );
    assertEquals(tighterRes.skippedNoPng, 0);
    assertEquals(tighterRes.optimized, 1);
  } finally {
    store.close();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
