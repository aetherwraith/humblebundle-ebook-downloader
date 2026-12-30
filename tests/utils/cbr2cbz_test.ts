import { assert, assertEquals } from "@std/assert";
import { exists } from "@std/fs/exists";
import { join } from "@std/path";
import { convertCbrToCbz } from "../../utils/cbr2cbz.ts";
import { createTrackedChecksumMap } from "../../utils/sqliteCatalog.ts";
import {
  verifyZipArchiveIntegrity,
  withZipArchive,
  writeStoredZip,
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
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
