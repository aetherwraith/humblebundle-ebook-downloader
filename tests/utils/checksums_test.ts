import { assertEquals } from "@std/assert";
import {
  buildChecksumHashIndex,
  checkSignatureMatch,
  computeFileHash,
  getChecksumCacheKey,
  getRequiredHashOptions,
  isHashVerified,
  pruneMissingChecksums,
  tryHardlinkExistingFile,
  tryRelocateExistingFile,
} from "../../utils/checksums.ts";
import { validateFileStructure } from "../../utils/fileValidator.ts";
import { DownloadInfo, Options, Queues, Totals } from "../../types/general.ts";
import { Checksums } from "../../types/bundle.ts";
import { verifyItems } from "../../utils/download.ts";
import { MultiBarWrapper } from "../../utils/progressWrapper.ts";

Deno.test("computeFileHash - both sha1 and md5", async () => {
  const content = "Hello World";
  const encoder = new TextEncoder();
  const data = encoder.encode(content);
  const stream = new Blob([data]).stream();

  const result = await computeFileHash(stream);

  assertEquals(result.sha1, "0a4d55a8d778e5022fab701977c5d840bbc486d0");
  assertEquals(result.md5, "b10a8db164e0754105b7a99be72e3fe5");
});

Deno.test("computeFileHash - selective single hash without stream tee", async () => {
  const data = new TextEncoder().encode("Hello World");

  const sha1Only = await computeFileHash(new Blob([data]).stream(), {
    sha1: true,
    md5: false,
  });
  assertEquals(sha1Only.sha1, "0a4d55a8d778e5022fab701977c5d840bbc486d0");
  assertEquals(sha1Only.md5, undefined);

  const md5Only = await computeFileHash(new Blob([data]).stream(), {
    sha1: false,
    md5: true,
  });
  assertEquals(md5Only.md5, "b10a8db164e0754105b7a99be72e3fe5");
  assertEquals(md5Only.sha1, undefined);
});

Deno.test("getChecksumCacheKey - resolves relative path inside downloadFolder", () => {
  assertEquals(
    getChecksumCacheKey(
      "/tmp/downloads/BundleA/Book1/book.epub",
      "book.epub",
      "/tmp/downloads",
    ),
    "BundleA/Book1/book.epub",
  );
  // Outside downloadFolder falls back to fileName
  assertEquals(
    getChecksumCacheKey("/other/book.epub", "book.epub", "/tmp/downloads"),
    "book.epub",
  );
});

Deno.test("checkSignatureMatch - match SHA1", async () => {
  const download: DownloadInfo = {
    fileName: "test.txt",
    filePath: "/tmp/test.txt", // Mock path, likely won't be read because checksums cache is hit?
    // Actually checkSignatureMatch checks existence first.
    // We should probably mock exists or use a real file. Use a real file for simplicity in integration.
    sha1: "0a4d55a8d778e5022fab701977c5d840bbc486d0",
  } as DownloadInfo;

  const checksums: Record<string, Checksums> = {
    "test.txt": {
      sha1: "0a4d55a8d778e5022fab701977c5d840bbc486d0",
      md5: "b10a8db164e0754105b7a99be72e3fe5",
    },
  };

  const progress = {
    log: () => {},
  } as unknown as MultiBarWrapper;

  const totals = { checksums: 0 } as Totals;

  // We mock Deno.stat and Deno.open/exists?
  // checkSignatureMatch first calls `exists(download.filePath)`.
  // If we can't easily mock `exists`, we should create a dummy file.

  const tempFile = await Deno.makeTempFile();
  try {
    const updatedDownload = {
      ...download,
      filePath: tempFile,
      fileName: "test_file",
    };
    const updatedChecksums = { "test_file": checksums["test.txt"] };

    // Case 1: Checksums cached
    const result = await checkSignatureMatch(
      updatedDownload,
      updatedChecksums,
      progress,
      totals,
    );
    assertEquals(result, true);
  } finally {
    await Deno.remove(tempFile).catch(() => {});
  }
});

Deno.test("isHashVerified - validates sha1 and md5 with case insensitivity", () => {
  const download: DownloadInfo = {
    fileName: "test.epub",
    filePath: "/tmp/test.epub",
    sha1: "0A4D55A8D778E5022FAB701977C5D840BBC486D0",
    md5: "B10A8DB164E0754105B7A99BE72E3FE5",
  } as DownloadInfo;

  const hash: Checksums = {
    sha1: "0a4d55a8d778e5022fab701977c5d840bbc486d0",
    md5: "b10a8db164e0754105b7a99be72e3fe5",
  };

  assertEquals(isHashVerified(download, hash), true);

  // Mismatched
  const wrongHash: Checksums = {
    sha1: "wrong_sha1",
    md5: "wrong_md5",
  };
  assertEquals(isHashVerified(download, wrongHash), false);
});

Deno.test("isHashVerified - handles swapped sha1/md5 and partial matches from Humble Bundle API", () => {
  const actualHash: Checksums = {
    sha1: "0a4d55a8d778e5022fab701977c5d840bbc486d0",
    md5: "b10a8db164e0754105b7a99be72e3fe5",
  };

  // Case 1: API stored MD5 inside the sha1 field and SHA1 inside the md5 field
  const swappedDownload = {
    fileName: "swapped.zip",
    filePath: "/tmp/swapped.zip",
    sha1: "b10a8db164e0754105b7a99be72e3fe5",
    md5: "0a4d55a8d778e5022fab701977c5d840bbc486d0",
  } as DownloadInfo;
  assertEquals(isHashVerified(swappedDownload, actualHash), true);

  // Case 2: API has outdated sha1, but md5 is still accurate
  const staleSha1Download = {
    fileName: "stale_sha1.zip",
    filePath: "/tmp/stale_sha1.zip",
    sha1: "48540ac721a87f14c5e60a01f1e81d3043059269",
    md5: "b10a8db164e0754105b7a99be72e3fe5",
  } as DownloadInfo;
  assertEquals(isHashVerified(staleSha1Download, actualHash), true);
});

Deno.test("checkSignatureMatch - returns false if file does not exist", async () => {
  const download: DownloadInfo = {
    fileName: "non_existent.epub",
    filePath: "/tmp/non_existent_file_path_12345.epub",
    sha1: "abc",
  } as DownloadInfo;

  const checksums: Record<string, Checksums> = {};
  const progress = { log: () => {} } as unknown as MultiBarWrapper;
  const totals = { checksums: 0 } as Totals;

  const result = await checkSignatureMatch(
    download,
    checksums,
    progress,
    totals,
  );
  assertEquals(result, false);
});

Deno.test("checkSignatureMatch - tracks hashErrors and prevents re-downloading when file on disk matches previously recorded mismatch", async () => {
  const tempFile = await Deno.makeTempFile();
  try {
    await Deno.writeTextFile(tempFile, "Hello World");
    const stat = await Deno.stat(tempFile);

    const download: DownloadInfo = {
      fileName: "mismatched_api_book.epub",
      filePath: tempFile,
      // API has a completely wrong/stale SHA-1 that doesn't match "Hello World"
      sha1: "ffffffffffffffffffffffffffffffffffffffff",
    } as DownloadInfo;

    const checksums: Record<string, Checksums> = {};
    const progress = {
      log: () => {},
      create: () => ({ increment: () => {} }),
      remove: () => {},
    } as unknown as MultiBarWrapper;
    const totals = { checksums: 0, hashErrors: 0 } as Totals;

    // 1st check: pre-existing corrupt local file fails checkSignatureMatch -> records hashErrors = 1 with acceptedApiMismatch = false
    const firstCheck = await checkSignatureMatch(
      download,
      checksums,
      progress,
      totals,
    );
    assertEquals(firstCheck, false);
    assertEquals(totals.hashErrors, 1);
    assertEquals(checksums["mismatched_api_book.epub"]?.hashErrors, 1);
    assertEquals(
      checksums["mismatched_api_book.epub"]?.acceptedApiMismatch,
      false,
    );
    assertEquals(
      checksums["mismatched_api_book.epub"]?.verifiedSize,
      stat.size,
    );

    // 2nd check before a fresh download completes: MUST NOT skip pre-existing corrupt local file!
    const stillCorruptCheck = await checkSignatureMatch(
      download,
      checksums,
      progress,
      totals,
    );
    assertEquals(stillCorruptCheck, false);

    // Simulate a fresh complete CDN download completing with the same API hash mismatch (`acceptedApiMismatch: true`)
    // even when Humble's API `file_size` is also stale (different from actual CDN `stat.size`)!
    checksums["mismatched_api_book.epub"].acceptedApiMismatch = true;
    const staleSizeDownload: DownloadInfo = {
      ...download,
      file_size: stat.size + 50_000_000,
    };
    const checksumsBeforeThird = totals.checksums;
    const errorsBeforeThird = totals.hashErrors;
    const thirdCheck = await checkSignatureMatch(
      staleSizeDownload,
      checksums,
      progress,
      totals,
    );
    assertEquals(thirdCheck, true);
    assertEquals(totals.hashErrors, errorsBeforeThird); // Did not increment again
    assertEquals(totals.checksums, checksumsBeforeThird); // Zero-read fast path skipped re-hashing!

    // If Humble later updates the API expected hash, the recorded mismatch MUST be invalidated!
    const updatedDownload: DownloadInfo = {
      ...download,
      sha1: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    };
    const updatedCheck = await checkSignatureMatch(
      updatedDownload,
      checksums,
      progress,
      totals,
    );
    assertEquals(updatedCheck, false);
  } finally {
    await Deno.remove(tempFile).catch(() => {});
  }
});

Deno.test("tryRelocateExistingFile - moves verified file and its sidecars from old path to new path without re-downloading", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const oldPath = `${tempDir}/old_folder/book.epub`;
    const oldOpf = `${tempDir}/old_folder/book.opf`;
    const oldCover = `${tempDir}/old_folder/book.jpg`;
    const newDir = `${tempDir}/NewBundle/NewProduct`;
    const newPath = `${newDir}/Human Title.epub`;
    const newOpf = `${newDir}/Human Title.opf`;
    const newCover = `${newDir}/Human Title.jpg`;

    await Deno.mkdir(`${tempDir}/old_folder`, { recursive: true });
    await Deno.writeTextFile(oldPath, "Hello World");
    await Deno.writeTextFile(oldOpf, "<package/>");
    await Deno.writeTextFile(oldCover, "jpeg-bytes");

    const checksums: Record<string, Checksums> = {
      "old_folder/book.epub": {
        sha1: "0a4d55a8d778e5022fab701977c5d840bbc486d0",
      },
    };

    const download: DownloadInfo = {
      fileName: "Human Title.epub",
      downloadPath: newDir,
      filePath: newPath,
      sha1: "0a4d55a8d778e5022fab701977c5d840bbc486d0",
    } as DownloadInfo;

    const progress = {
      log: () => {},
      debug: () => {},
    } as unknown as MultiBarWrapper;
    const totals = { movedFiles: 0 } as Totals;
    const hashIndex = buildChecksumHashIndex(checksums);

    const relocated = await tryRelocateExistingFile(
      download,
      checksums,
      progress,
      totals,
      tempDir,
      false,
      hashIndex,
    );
    assertEquals(relocated, true);
    assertEquals(totals.movedFiles, 1);
    assertEquals(await Deno.readTextFile(newPath), "Hello World");
    assertEquals(await Deno.readTextFile(newOpf), "<package/>");
    assertEquals(await Deno.readTextFile(newCover), "jpeg-bytes");
    assertEquals(
      checksums["NewBundle/NewProduct/Human Title.epub"]?.sha1,
      "0a4d55a8d778e5022fab701977c5d840bbc486d0",
    );
    assertEquals(checksums["old_folder/book.epub"], undefined);
    assertEquals(
      hashIndex.get("0a4d55a8d778e5022fab701977c5d840bbc486d0")?.has(
        "NewBundle/NewProduct/Human Title.epub",
      ),
      true,
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("checkSignatureMatch - invalidates cached hash when file size on disk differs from verifiedSize", async () => {
  const tempFile = await Deno.makeTempFile();
  try {
    // Write truncated/corrupted content ("Hello" instead of "Hello World")
    await Deno.writeTextFile(tempFile, "Hello");

    const download: DownloadInfo = {
      fileName: "truncated.epub",
      filePath: tempFile,
      sha1: "0a4d55a8d778e5022fab701977c5d840bbc486d0", // Expected SHA-1 of "Hello World"
    } as DownloadInfo;

    const checksums: Record<string, Checksums> = {
      "truncated.epub": {
        sha1: "0a4d55a8d778e5022fab701977c5d840bbc486d0",
        verifiedSize: 11, // Recorded when it was 11 bytes ("Hello World"), but disk now has 5 bytes ("Hello")
      },
    };

    const progress = {
      log: () => {},
      debug: () => {},
      create: () => ({ increment: () => {} }),
      remove: () => {},
    } as unknown as MultiBarWrapper;
    const totals = { checksums: 0, hashErrors: 0 } as Totals;

    const result = await checkSignatureMatch(
      download,
      checksums,
      progress,
      totals,
    );
    assertEquals(result, false);
    assertEquals(totals.checksums > 0, true);
  } finally {
    await Deno.remove(tempFile).catch(() => {});
  }
});

Deno.test("tryHardlinkExistingFile - hardlinks verified duplicate without deleting source", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const srcDir = `${tempDir}/Bundle1/Book`;
    const dstDir = `${tempDir}/Bundle2/Book`;
    const srcPath = `${srcDir}/book.epub`;
    const dstPath = `${dstDir}/book.epub`;

    await Deno.mkdir(srcDir, { recursive: true });
    await Deno.writeTextFile(srcPath, "Hello World");

    const checksums: Record<string, Checksums> = {
      "Bundle1/Book/book.epub": {
        sha1: "0a4d55a8d778e5022fab701977c5d840bbc486d0",
        verifiedSize: 11,
      },
    };
    const hashIndex = buildChecksumHashIndex(checksums);
    const progress = {
      log: () => {},
      debug: () => {},
    } as unknown as MultiBarWrapper;
    const totals = { linkedFiles: 0 } as Totals;

    const download: DownloadInfo = {
      fileName: "book.epub",
      downloadPath: dstDir,
      filePath: dstPath,
      sha1: "0a4d55a8d778e5022fab701977c5d840bbc486d0",
    } as DownloadInfo;

    const linked = await tryHardlinkExistingFile(
      download,
      checksums,
      progress,
      totals,
      tempDir,
      false,
      hashIndex,
    );
    assertEquals(linked, true);
    assertEquals(totals.linkedFiles, 1);
    assertEquals(await Deno.readTextFile(srcPath), "Hello World");
    assertEquals(await Deno.readTextFile(dstPath), "Hello World");
    assertEquals(
      checksums["Bundle2/Book/book.epub"]?.sha1,
      "0a4d55a8d778e5022fab701977c5d840bbc486d0",
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("validateFileStructure - validates PDF and ZIP/EPUB headers and trailers", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const validPdf = `${tempDir}/valid.pdf`;
    const truncatedPdf = `${tempDir}/truncated.pdf`;
    const validEpub = `${tempDir}/valid.epub`;
    const truncatedEpub = `${tempDir}/truncated.epub`;

    await Deno.writeTextFile(validPdf, "%PDF-1.7\n1 0 obj\nendobj\n%%EOF\n");
    await Deno.writeTextFile(truncatedPdf, "%PDF-1.7\n1 0 obj\ntruncated");

    // Minimal valid empty PKZIP End of Central Directory (22 bytes)
    const emptyZipBytes = new Uint8Array(22);
    emptyZipBytes[0] = 0x50;
    emptyZipBytes[1] = 0x4b;
    emptyZipBytes[2] = 0x05;
    emptyZipBytes[3] = 0x06;
    await Deno.writeFile(validEpub, emptyZipBytes);

    // Local file header without EOCD trailer (truncated archive)
    const badZipBytes = new Uint8Array(30);
    badZipBytes[0] = 0x50;
    badZipBytes[1] = 0x4b;
    badZipBytes[2] = 0x03;
    badZipBytes[3] = 0x04;
    await Deno.writeFile(truncatedEpub, badZipBytes);

    assertEquals((await validateFileStructure(validPdf)).valid, true);
    assertEquals((await validateFileStructure(truncatedPdf)).valid, false);
    assertEquals((await validateFileStructure(validEpub)).valid, true);
    assertEquals((await validateFileStructure(truncatedEpub)).valid, false);

    // ZIP Central Directory check: valid PK\x03\x04 + EOCD pointing to cdOffset=20, cdSize=20, but missing PK\x01\x02
    const zipNoCd = `${tempDir}/no_cd.zip`;
    const noCdBytes = new Uint8Array(64);
    noCdBytes.set([0x50, 0x4b, 0x03, 0x04], 0);
    noCdBytes.set([0x50, 0x4b, 0x05, 0x06], 40);
    const noCdView = new DataView(noCdBytes.buffer);
    noCdView.setUint32(40 + 12, 20, true);
    noCdView.setUint32(40 + 16, 20, true);
    await Deno.writeFile(zipNoCd, noCdBytes);
    assertEquals((await validateFileStructure(zipNoCd)).valid, false);

    // Valid ZIP with PK\x03\x04 + PK\x01\x02 + PK\x05\x06 (exact 22-byte EOCD at end)
    const zipWithCd = `${tempDir}/with_cd.zip`;
    const withCdBytes = new Uint8Array(62);
    withCdBytes.set([0x50, 0x4b, 0x03, 0x04], 0);
    withCdBytes.set([0x50, 0x4b, 0x01, 0x02], 20);
    withCdBytes.set([0x50, 0x4b, 0x05, 0x06], 40);
    const withCdView = new DataView(withCdBytes.buffer);
    withCdView.setUint32(40 + 12, 20, true);
    withCdView.setUint32(40 + 16, 20, true);
    await Deno.writeFile(zipWithCd, withCdBytes);
    assertEquals((await validateFileStructure(zipWithCd)).valid, true);

    // Empty 22-byte .epub MUST fail under deepArchiveCheck=true (missing META-INF/container.xml)
    const emptyEpub = `${tempDir}/empty.epub`;
    const emptyEpubBytes = new Uint8Array(22);
    emptyEpubBytes.set([0x50, 0x4b, 0x05, 0x06], 0);
    await Deno.writeFile(emptyEpub, emptyEpubBytes);
    assertEquals((await validateFileStructure(emptyEpub, true)).valid, false);

    // Invalid CBR magic PK\x03\x06 must fail
    const badCbr = `${tempDir}/bad.cbr`;
    const badCbrBytes = new Uint8Array(24);
    badCbrBytes.set([0x50, 0x4b, 0x03, 0x06], 0);
    await Deno.writeFile(badCbr, badCbrBytes);
    assertEquals((await validateFileStructure(badCbr)).valid, false);
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("pruneMissingChecksums - removes stale entries when files are missing", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${tempDir}/present.epub`, "ok");
    const checksums: Record<string, Checksums> = {
      "present.epub": { sha1: "aaa" },
      "missing.epub": { sha1: "bbb" },
    };

    const dryCount = await pruneMissingChecksums(checksums, tempDir, true);
    assertEquals(dryCount, 1);
    assertEquals(Object.keys(checksums).length, 2);

    const prunedCount = await pruneMissingChecksums(checksums, tempDir, false);
    assertEquals(prunedCount, 1);
    assertEquals(Object.keys(checksums), ["present.epub"]);
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("validateFileStructure - validates audio and video magic headers", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const validFlac = `${tempDir}/track.flac`;
    await Deno.writeFile(
      validFlac,
      new TextEncoder().encode("fLaC\x00\x00\x00\x22" + "0".repeat(16)),
    );
    const badFlac = `${tempDir}/bad.flac`;
    await Deno.writeTextFile(badFlac, "<html>not a flac</html>");
    assertEquals((await validateFileStructure(validFlac)).valid, true);
    assertEquals((await validateFileStructure(badFlac)).valid, false);

    const validMp4 = `${tempDir}/video.mp4`;
    await Deno.writeFile(
      validMp4,
      new Uint8Array([
        0,
        0,
        0,
        20,
        0x66,
        0x74,
        0x79,
        0x70,
        0x69,
        0x73,
        0x6f,
        0x6d,
        0,
        0,
        0,
        0,
      ]),
    );
    const badMp4 = `${tempDir}/bad.mp4`;
    await Deno.writeTextFile(badMp4, "corrupt mp4 payload here");
    assertEquals((await validateFileStructure(validMp4)).valid, true);
    assertEquals((await validateFileStructure(badMp4)).valid, false);

    const validOgg = `${tempDir}/audio.ogg`;
    await Deno.writeTextFile(validOgg, "OggS" + "\x00".repeat(30));
    assertEquals((await validateFileStructure(validOgg)).valid, true);

    const validMp3 = `${tempDir}/song.mp3`;
    await Deno.writeTextFile(validMp3, "ID3\x03\x00" + "\x00".repeat(16));
    assertEquals((await validateFileStructure(validMp3)).valid, true);
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("checkSignatureMatch - returns true when API omits both sha1 and md5", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const filePath = `${tempDir}/no_hash.epub`;
    await Deno.writeTextFile(filePath, "valid content");
    const checksums: Record<string, Checksums> = {};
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
    const dl = {
      name: "No Hash",
      bundle: "Bundle",
      gameKey: "gk",
      machineName: "m",
      fileName: "no_hash.epub",
      downloadPath: tempDir,
      filePath,
      url: new URL("https://example.com/no_hash.epub"),
      structName: "EPUB",
      date: new Date(),
    } as DownloadInfo;
    const ok = await checkSignatureMatch(
      dl,
      checksums,
      new MultiBarWrapper({ quietTerminal: true }),
      totals,
      tempDir,
    );
    assertEquals(ok, true);
    assertEquals(totals.hashErrors, 0);
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("verifyItems - initializes checksums[cacheKey] on legacy key hash mismatch", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const bundleDir = `${tempDir}/Bundle`;
    await Deno.mkdir(bundleDir, { recursive: true });
    const filePath = `${bundleDir}/legacy.epub`;
    await Deno.writeTextFile(filePath, "Hello World");
    const st = await Deno.stat(filePath);
    const cacheKey = getChecksumCacheKey(filePath, "legacy.epub", tempDir);
    const checksums: Record<string, Checksums> = {
      "legacy.epub": {
        sha1: "0a4d55a8d778e5022fab701977c5d840bbc486d0",
        md5: "b10a8db164e0754105b7a99be72e3fe5",
        verifiedSize: st.size,
        verifiedMtime: st.mtime?.getTime(),
      },
    };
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
    const queue = {
      pending: [] as Promise<void>[],
      add(fn: () => Promise<void>) {
        this.pending.push(fn());
      },
    };
    verifyItems(
      [
        {
          name: "Legacy Book",
          bundle: "Bundle",
          gameKey: "gk",
          machineName: "m",
          fileName: "legacy.epub",
          downloadPath: bundleDir,
          filePath,
          url: new URL("https://example.com/legacy.epub"),
          structName: "EPUB",
          sha1: "ffffffffffffffffffffffffffffffffffffffff",
          date: new Date(),
        } as DownloadInfo,
      ],
      new MultiBarWrapper({ quietTerminal: true }),
      checksums,
      {
        fileCheck: queue,
        downloads: queue,
        orderInfo: queue,
      } as unknown as Queues,
      totals,
      undefined,
      { downloadFolder: tempDir } as Options,
      false,
    );
    await Promise.all(queue.pending);
    assertEquals(totals.hashErrors, 1);
    assertEquals(totals.verifyBreakdown, {
      missing: 0,
      checksum: 1,
      corrupt: 0,
    });
    assertEquals(checksums[cacheKey]?.hashErrors, 1);
  } finally {
    await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("getRequiredHashOptions & checkSignatureMatch - SHA-1 fast path with lazy MD5 fallback when Humble SHA-1 is stale", async () => {
  // When both SHA-1 and MD5 exist, hot path computes SHA-1 only
  assertEquals(
    getRequiredHashOptions({
      sha1: "0a4d55a8d778e5022fab701977c5d840bbc486d0",
      md5: "b10a8db164e0754105b7a99be72e3fe5",
    }),
    { sha1: true, md5: false },
  );
  // When only MD5 exists, hot path computes MD5 only
  assertEquals(
    getRequiredHashOptions({
      md5: "b10a8db164e0754105b7a99be72e3fe5",
    }),
    { sha1: false, md5: true },
  );

  // Stale SHA-1 + valid MD5 on disk must still verify via lazy MD5 fallback
  const dir = await Deno.makeTempDir();
  try {
    const filePath = `${dir}/stale_sha1.epub`;
    await Deno.writeTextFile(filePath, "Hello World");
    const checksums: Record<string, Checksums> = {};
    const totals = { checksums: 0, hashErrors: 0 } as Totals;
    const download = {
      fileName: "stale_sha1.epub",
      filePath,
      // Deliberately wrong SHA-1, correct MD5 for "Hello World"
      sha1: "ffffffffffffffffffffffffffffffffffffffff",
      md5: "b10a8db164e0754105b7a99be72e3fe5",
    } as DownloadInfo;

    const ok = await checkSignatureMatch(
      download,
      checksums,
      new MultiBarWrapper({ quietTerminal: true }),
      totals,
      dir,
    );
    assertEquals(ok, true);
    assertEquals(totals.hashErrors, 0);
    assertEquals(
      checksums["stale_sha1.epub"]?.sha1,
      "0a4d55a8d778e5022fab701977c5d840bbc486d0",
    );
    assertEquals(
      checksums["stale_sha1.epub"]?.md5,
      "b10a8db164e0754105b7a99be72e3fe5",
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("checkSignatureMatch - stale cache entry that actually matches disk returns true after rehash", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const filePath = `${dir}/book.epub`;
    await Deno.writeTextFile(filePath, "Hello World");
    const st = await Deno.stat(filePath);
    const checksums: Record<string, Checksums> = {
      "book.epub": {
        // Stale wrong SHA-1 cached with matching size
        sha1: "0000000000000000000000000000000000000000",
        verifiedSize: st.size,
      },
    };
    const totals = { checksums: 0, hashErrors: 0 } as Totals;
    const ok = await checkSignatureMatch(
      {
        fileName: "book.epub",
        filePath,
        sha1: "0a4d55a8d778e5022fab701977c5d840bbc486d0",
      } as DownloadInfo,
      checksums,
      new MultiBarWrapper({ quietTerminal: true }),
      totals,
      dir,
    );
    assertEquals(ok, true);
    assertEquals(totals.hashErrors, 0);
    assertEquals(
      checksums["book.epub"]?.sha1,
      "0a4d55a8d778e5022fab701977c5d840bbc486d0",
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("tryRelocateExistingFile - relocates acceptedApiMismatch files via failedApiHash without re-downloading", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const oldPath = `${dir}/old_name.pdf`;
    const newPath = `${dir}/Human Title.pdf`;
    await Deno.writeTextFile(oldPath, "actual-cdn-pdf-bytes");
    const st = await Deno.stat(oldPath);
    const staleApiSha1 = "1111111111111111111111111111111111111111";
    const checksums: Record<string, Checksums> = {
      "old_name.pdf": {
        sha1: "9999999999999999999999999999999999999999",
        verifiedSize: st.size,
        hashErrors: 1,
        failedApiHash: `${staleApiSha1}|`,
        acceptedApiMismatch: true,
      },
    };
    const hashIndex = buildChecksumHashIndex(checksums);
    const totals = { movedFiles: 0 } as Totals;
    const relocated = await tryRelocateExistingFile(
      {
        fileName: "Human Title.pdf",
        filePath: newPath,
        downloadPath: dir,
        sha1: staleApiSha1,
      } as DownloadInfo,
      checksums,
      new MultiBarWrapper({ quietTerminal: true }),
      totals,
      dir,
      false,
      hashIndex,
    );
    assertEquals(relocated, true);
    assertEquals(totals.movedFiles, 1);
    assertEquals(await Deno.readTextFile(newPath), "actual-cdn-pdf-bytes");
    assertEquals(checksums["Human Title.pdf"]?.acceptedApiMismatch, true);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
