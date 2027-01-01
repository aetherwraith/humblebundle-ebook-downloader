import { assert, assertEquals } from "@std/assert";
import { exists } from "@std/fs/exists";
import { join } from "@std/path";
import { convertCbrToCbz, optimizeCbzLibrary } from "../../utils/cbr2cbz.ts";
import { createTrackedChecksumMap } from "../../utils/sqliteCatalog.ts";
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
