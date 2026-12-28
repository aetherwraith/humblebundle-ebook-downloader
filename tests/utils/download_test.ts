import { newQueue } from "@henrygd/queue";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { exists } from "@std/fs";
import { join } from "@std/path";
import {
  doDownload,
  downloadItems,
  isPermanentDownloadError,
  recordEmbeddedCbzChecksum,
  verifyItems,
} from "../../utils/download.ts";
import { LegacyUnmigratedError } from "../../utils/constants.ts";
import { runShellHook } from "../../utils/hooks.ts";
import { LiveTransferTracker } from "../../utils/transferTracker.ts";
import { checkSignatureMatch } from "../../utils/checksums.ts";
import { writeComicInfoSidecar } from "../../utils/sidecars.ts";
import { crc32 } from "../../utils/zipReader.ts";
import { MultiBarWrapper } from "../../utils/progressWrapper.ts";
import { DownloadInfo, Options, Queues, Totals } from "../../types/general.ts";
import { Checksums } from "../../types/bundle.ts";

function makeTotals(): Totals {
  return {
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
    failedDownloads: [],
  };
}

Deno.test("doDownload - finalizes already-complete .part file on HTTP 416 without re-downloading", async () => {
  const dir = await Deno.makeTempDir();
  const origFetch = globalThis.fetch;
  const progress = new MultiBarWrapper({ quietTerminal: true });
  let fetchCount = 0;
  try {
    const filePath = join(dir, "book.epub");
    const partPath = `${filePath}.part`;
    const body = "Hello World";
    await Deno.writeTextFile(partPath, body);

    globalThis.fetch = () => {
      fetchCount++;
      return Promise.resolve(
        new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${body.length}` },
        }),
      );
    };

    const checksums: Record<string, Checksums> = {};
    const totals = makeTotals();
    await doDownload(
      {
        name: "Book",
        bundle: "Bundle",
        gameKey: "gk",
        machineName: "m",
        fileName: "book.epub",
        downloadPath: dir,
        filePath,
        url: new URL("https://cdn.example.com/book.epub"),
        structName: "EPUB",
        sha1: "0a4d55a8d778e5022fab701977c5d840bbc486d0",
        file_size: body.length,
        date: new Date("2026-01-01T00:00:00Z"),
      } as DownloadInfo,
      progress,
      checksums,
      undefined,
      { downloadFolder: dir } as Options,
      totals,
    );

    assertEquals(fetchCount, 1);
    assertEquals(await exists(filePath), true);
    assertEquals(await exists(partPath), false);
    assertEquals(await Deno.readTextFile(filePath), body);
    assertEquals(totals.downloadedBytes, body.length);
  } finally {
    progress.stop();
    globalThis.fetch = origFetch;
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("doDownload - legacy unmigrated bundle with full URL webFilename is downloaded directly (not routed to getTroveURL)", async () => {
  const dir = await Deno.makeTempDir();
  const origFetch = globalThis.fetch;
  const progress = new MultiBarWrapper({ quietTerminal: true });
  const requestedUrls: string[] = [];
  try {
    const filePath = join(dir, "legacy.pdf");
    const body = "Hello World";
    globalThis.fetch = (input) => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL
        ? input.href
        : input.url;
      requestedUrls.push(url);
      return Promise.resolve(
        new Response(body, {
          status: 200,
          headers: { "Content-Length": String(body.length) },
        }),
      );
    };

    const checksums: Record<string, Checksums> = {};
    const totals = makeTotals();
    await doDownload(
      {
        name: "Legacy Book",
        bundle: "Legacy Bundle",
        gameKey: "legacy1234567890",
        machineName: "legacy_book",
        fileName: "legacy.pdf",
        downloadPath: dir,
        filePath,
        url: new URL("https://dl.humble.com/legacy.pdf?sig=1"),
        webFilename: "https://dl.humble.com/legacy.pdf?sig=1",
        structName: "PDF",
        sha1: "ffffffffffffffffffffffffffffffffffffffff", // mismatch -> should mark acceptedApiMismatch: true
        file_size: body.length,
        date: new Date("2013-01-01T00:00:00Z"),
      } as DownloadInfo,
      progress,
      checksums,
      undefined,
      { downloadFolder: dir } as Options,
      totals,
    );

    assertEquals(requestedUrls, ["https://dl.humble.com/legacy.pdf?sig=1"]);
    assertEquals(await Deno.readTextFile(filePath), body);
    assertEquals(checksums["legacy.pdf"]?.acceptedApiMismatch, true);
  } finally {
    progress.stop();
    globalThis.fetch = origFetch;
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("doDownload - aborts immediately when signal is already aborted", async () => {
  const dir = await Deno.makeTempDir();
  const progress = new MultiBarWrapper({ quietTerminal: true });
  try {
    const ac = new AbortController();
    ac.abort(new Error("user cancelled"));
    await assertRejects(
      () =>
        doDownload(
          {
            name: "Book",
            bundle: "Bundle",
            gameKey: "gk",
            machineName: "m",
            fileName: "aborted.epub",
            downloadPath: dir,
            filePath: join(dir, "aborted.epub"),
            url: new URL("https://cdn.example.com/aborted.epub"),
            structName: "EPUB",
            date: new Date(),
          } as DownloadInfo,
          progress,
          {},
          ac.signal,
          { downloadFolder: dir } as Options,
        ),
      Error,
      "user cancelled",
    );
  } finally {
    progress.stop();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("downloadItems - enforces --max-bytes strictly without first-item overshoot", async () => {
  const dir = await Deno.makeTempDir();
  const progress = new MultiBarWrapper({ quietTerminal: true });
  try {
    const queue = {
      pending: [] as Promise<void>[],
      add(fn: () => Promise<void>) {
        this.pending.push(fn());
      },
    };
    const totals = makeTotals();
    downloadItems(
      [
        {
          name: "Huge Book",
          bundle: "Bundle",
          gameKey: "gk",
          machineName: "huge",
          fileName: "huge.pdf",
          downloadPath: dir,
          filePath: join(dir, "huge.pdf"),
          url: new URL("https://cdn.example.com/huge.pdf"),
          structName: "PDF",
          file_size: 500_000_000,
          date: new Date(),
        } as DownloadInfo,
        {
          name: "Small Book",
          bundle: "Bundle",
          gameKey: "gk",
          machineName: "small",
          fileName: "small.pdf",
          downloadPath: dir,
          filePath: join(dir, "small.pdf"),
          url: new URL("https://cdn.example.com/small.pdf"),
          structName: "PDF",
          file_size: 1_000,
          date: new Date(),
        } as DownloadInfo,
      ],
      progress,
      {},
      {
        fileCheck: queue,
        downloads: queue,
        orderInfo: queue,
      } as unknown as Queues,
      totals,
      undefined,
      {
        downloadFolder: dir,
        dryRun: true,
        maxBytes: "10MB",
      } as Options,
    );
    await Promise.all(queue.pending);
    assertEquals(totals.skippedDownloads, 1);
    assertEquals(totals.downloads, 1);
    assertEquals(totals.queuedBytes, 1_000);
  } finally {
    progress.stop();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("verifyItems - marks local mismatch as acceptedApiMismatch=false and clears stale hashErrors on valid file", async () => {
  const dir = await Deno.makeTempDir();
  const progress = new MultiBarWrapper({ quietTerminal: true });
  try {
    const filePath = join(dir, "book.epub");
    await Deno.writeTextFile(filePath, "Hello World");

    const queue = {
      pending: [] as Promise<void>[],
      add(fn: () => Promise<void>) {
        this.pending.push(fn());
      },
    };

    // 1. Corrupt/mismatched file during verify -> acceptedApiMismatch MUST be false
    const checksums: Record<string, Checksums> = {};
    const totals1 = makeTotals();
    verifyItems(
      [{
        name: "Book",
        bundle: "Bundle",
        gameKey: "gk",
        machineName: "m",
        fileName: "book.epub",
        downloadPath: dir,
        filePath,
        url: new URL("https://cdn.example.com/book.epub"),
        structName: "EPUB",
        sha1: "ffffffffffffffffffffffffffffffffffffffff",
        date: new Date(),
      } as DownloadInfo],
      progress,
      checksums,
      {
        fileCheck: queue,
        downloads: queue,
        orderInfo: queue,
      } as unknown as Queues,
      totals1,
      undefined,
      { downloadFolder: dir } as Options,
      false,
    );
    await Promise.all(queue.pending);
    assertEquals(checksums["book.epub"]?.acceptedApiMismatch, false);

    // 2. Valid file during verify -> stale hashErrors / acceptedApiMismatch cleared!
    queue.pending = [];
    const totals2 = makeTotals();
    verifyItems(
      [{
        name: "Book",
        bundle: "Bundle",
        gameKey: "gk",
        machineName: "m",
        fileName: "book.epub",
        downloadPath: dir,
        filePath,
        url: new URL("https://cdn.example.com/book.epub"),
        structName: "EPUB",
        sha1: "0a4d55a8d778e5022fab701977c5d840bbc486d0",
        date: new Date(),
      } as DownloadInfo],
      progress,
      checksums,
      {
        fileCheck: queue,
        downloads: queue,
        orderInfo: queue,
      } as unknown as Queues,
      totals2,
      undefined,
      { downloadFolder: dir } as Options,
      false,
    );
    await Promise.all(queue.pending);
    assertEquals(checksums["book.epub"]?.hashErrors, undefined);
    assertEquals(checksums["book.epub"]?.acceptedApiMismatch, undefined);
    assertEquals(totals2.doneDownloads, 1);

    // 3. Accepted stale Humble API hash (`acceptedApiMismatch: true`) on a valid non-epub file
    // passes verify without overwriting acceptedApiMismatch to false
    const txtPath = join(dir, "guide.txt");
    await Deno.writeTextFile(txtPath, "Hello World");
    checksums["guide.txt"] = {
      sha1: "0a4d55a8d778e5022fab701977c5d840bbc486d0",
      hashErrors: 1,
      failedApiHash: "ffffffffffffffffffffffffffffffffffffffff|",
      acceptedApiMismatch: true,
      verifiedSize: 11,
    };
    queue.pending = [];
    const totals3 = makeTotals();
    verifyItems(
      [{
        name: "Guide",
        bundle: "Bundle",
        gameKey: "gk",
        machineName: "g",
        fileName: "guide.txt",
        downloadPath: dir,
        filePath: txtPath,
        url: new URL("https://cdn.example.com/guide.txt"),
        structName: "TXT",
        sha1: "ffffffffffffffffffffffffffffffffffffffff",
        file_size: 11,
        date: new Date(),
      } as DownloadInfo],
      progress,
      checksums,
      {
        fileCheck: queue,
        downloads: queue,
        orderInfo: queue,
      } as unknown as Queues,
      totals3,
      undefined,
      { downloadFolder: dir } as Options,
      false,
    );
    await Promise.all(queue.pending);
    assertEquals(totals3.doneDownloads, 1);
    assertEquals(totals3.failedDownloads?.length, 0);
    assertEquals(checksums["guide.txt"]?.acceptedApiMismatch, true);
  } finally {
    progress.stop();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("downloadItems - queue.clear() on Ctrl-C does not leak unhandled 'Queue cleared' rejections", async () => {
  const dir = await Deno.makeTempDir();
  const progress = new MultiBarWrapper({ quietTerminal: true });
  const ac = new AbortController();
  try {
    const queues: Queues = {
      fileCheck: newQueue(1),
      orderInfo: newQueue(1),
      downloads: newQueue(1),
    };
    const items: DownloadInfo[] = Array.from({ length: 10 }, (_, idx) => ({
      name: `Book ${idx}`,
      bundle: "Bundle",
      gameKey: "gk",
      machineName: `m_${idx}`,
      fileName: `book_${idx}.epub`,
      downloadPath: dir,
      filePath: join(dir, `book_${idx}.epub`),
      url: new URL(`https://cdn.example.com/book_${idx}.epub`),
      structName: "EPUB",
      file_size: 100,
      date: new Date(),
    }));
    const totals = makeTotals();
    downloadItems(
      items,
      progress,
      {},
      queues,
      totals,
      ac.signal,
      { downloadFolder: dir, dryRun: true } as Options,
    );
    // Simulate Ctrl-C shutdown clearing pending queued items
    ac.abort();
    queues.fileCheck.clear();
    queues.downloads.clear();
    await Promise.allSettled([
      queues.fileCheck.done(),
      queues.downloads.done(),
    ]);
    // Yield a microtask/timer tick to ensure Deno catches any unhandled rejection
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    progress.stop();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("doDownload - active download taking longer than stallTimeout succeeds without header timeout abort", async () => {
  const dir = await Deno.makeTempDir();
  const origFetch = globalThis.fetch;
  const progress = new MultiBarWrapper({ quietTerminal: true });
  try {
    const filePath = join(dir, "big_comic.cbz");
    const chunks = ["part1-", "part2-", "part3-", "part4-", "part5-", "part6"];
    const fullBody = chunks.join("");

    // Stream emits 6 chunks spaced 30ms apart (~180ms total) while stallTimeout is only 80ms (0.08s)
    globalThis.fetch = () => {
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (const c of chunks) {
            await new Promise((r) => setTimeout(r, 30));
            controller.enqueue(enc.encode(c));
          }
          controller.close();
        },
      });
      return Promise.resolve(
        new Response(body, {
          status: 200,
          headers: { "Content-Length": String(fullBody.length) },
        }),
      );
    };

    const checksums: Record<string, Checksums> = {};
    const totals = makeTotals();
    await doDownload(
      {
        name: "Big Comic",
        bundle: "Bundle",
        gameKey: "gk",
        machineName: "big_comic",
        fileName: "big_comic.cbz",
        downloadPath: dir,
        filePath,
        url: new URL("https://cdn.example.com/big_comic.cbz"),
        structName: "CBZ",
        file_size: fullBody.length,
        date: new Date("2026-01-01T00:00:00Z"),
      } as DownloadInfo,
      progress,
      checksums,
      undefined,
      { downloadFolder: dir, stallTimeout: 0.08 } as Options,
      totals,
    );

    assertEquals(await Deno.readTextFile(filePath), fullBody);
    assertEquals(totals.downloadedBytes, fullBody.length);
  } finally {
    progress.stop();
    globalThis.fetch = origFetch;
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("doDownload - HTTP 206 resume succeeds even when Humble API file_size is stale", async () => {
  const dir = await Deno.makeTempDir();
  const origFetch = globalThis.fetch;
  const progress = new MultiBarWrapper({ quietTerminal: true });
  try {
    const filePath = join(dir, "resumed.cbz");
    const partPath = `${filePath}.part`;
    await Deno.writeTextFile(partPath, "Hello ");
    let seenRangeHeader: string | null = null;

    globalThis.fetch = (_input, init) => {
      const h = new Headers(init?.headers);
      seenRangeHeader = h.get("Range");
      return Promise.resolve(
        new Response("World", {
          status: 206,
          headers: {
            "Content-Range": "bytes 6-10/11",
            "Content-Length": "5",
          },
        }),
      );
    };

    const checksums: Record<string, Checksums> = {};
    await doDownload(
      {
        name: "Resumed",
        bundle: "Bundle",
        gameKey: "gk",
        machineName: "resumed",
        fileName: "resumed.cbz",
        downloadPath: dir,
        filePath,
        url: new URL("https://cdn.example.com/resumed.cbz"),
        structName: "CBZ",
        // Stale Humble API file_size (999999 instead of actual CDN 11 bytes)
        file_size: 999999,
        date: new Date("2026-01-01T00:00:00Z"),
      } as DownloadInfo,
      progress,
      checksums,
      undefined,
      { downloadFolder: dir } as Options,
    );

    assertEquals(seenRangeHeader, "bytes=6-");
    assertEquals(await Deno.readTextFile(filePath), "Hello World");
  } finally {
    progress.stop();
    globalThis.fetch = origFetch;
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("runShellHook - safely quotes template tokens and exports HB_* env vars", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const outFile = join(dir, "hook.out");
    const cmd = Deno.build.os === "windows"
      ? `echo {product}^|%HB_FORMAT% > ${JSON.stringify(outFile)}`
      : `printf "%s|%s" {product} "$HB_FORMAT" > ${JSON.stringify(outFile)}`;
    const ok = await runShellHook(cmd, {
      product: "O'Reilly's Guide",
      format: "EPUB",
    });
    assertEquals(ok, true);
    const content = await Deno.readTextFile(outFile);
    assert(content.includes("O'Reilly's Guide|EPUB"));
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("LiveTransferTracker - live rolling speed, stale file_size reconciliation, resume credit, and retry reset", () => {
  let renderCalls = 0;
  const tracker = new LiveTransferTracker(() => {
    renderCalls++;
  });

  // Humble API reported stale 500 MB, actual CDN size is 300 MB (with 100 MB resumed on disk)
  const id = tracker.register(500 * 1000 * 1000);
  assertEquals(
    tracker.formatSummary(0, 1000),
    "0 active | 0 B/s | 0 B/500 MB | 0 failed",
  );

  // Attempt 1 downloads 50 MB then fails/retries -> attempt 2 must reset progress (no double count!)
  tracker.onAttemptStart(id);
  tracker.onResolvedTotalSize(id, 300 * 1000 * 1000);
  tracker.onNetworkBytes(id, 50 * 1000 * 1000, 1000);
  tracker.onAttemptEnd();

  // Attempt 2 resumes from 100 MB on disk and transfers 200 MB over 2 seconds
  tracker.onAttemptStart(id);
  tracker.onResumeOffset(id, 100 * 1000 * 1000);
  tracker.onNetworkBytes(id, 100 * 1000 * 1000, 10_000);
  tracker.onNetworkBytes(id, 100 * 1000 * 1000, 12_000);
  const midSummary = tracker.formatSummary(0, 12_000)!;
  assert(midSummary.startsWith("1 active | "), midSummary);
  assert(midSummary.includes("300 MB/300 MB"), midSummary);

  // If stalled > 5s with no new bytes, live speed decays cleanly to 0 B/s
  const stalledSummary = tracker.formatSummary(0, 18_000)!;
  assert(stalledSummary.includes("1 active | 0 B/s |"), stalledSummary);

  // On completion: 0 active, numerator matches reconciled denominator (300 MB/300 MB), shows avg speed
  tracker.onCompleted(id, 300 * 1000 * 1000);
  tracker.onAttemptEnd();
  const doneSummary = tracker.formatSummary(0, 18_000)!;
  assert(doneSummary.startsWith("0 active | avg "), doneSummary);
  assert(doneSummary.includes("300 MB/300 MB | 0 failed"), doneSummary);
  assert(renderCalls >= 5);
});

Deno.test("embedComicInfo + recordEmbeddedCbzChecksum - prevents infinite re-download loop on subsequent sync & verify", async () => {
  const dir = await Deno.makeTempDir();
  const progress = new MultiBarWrapper({ quietTerminal: true });
  try {
    // Build a valid minimal CBZ containing 1 page image
    const enc = new TextEncoder();
    const pageBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const nameBytes = enc.encode("001.jpg");
    const c = crc32(pageBytes);
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(14, c, true);
    lv.setUint32(18, pageBytes.length, true);
    lv.setUint32(22, pageBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);
    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, c, true);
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

    const cbzPath = join(dir, "Issue1.cbz");
    await Deno.writeFile(cbzPath, cbzBytes);

    const dl: DownloadInfo = {
      name: "Issue #1",
      bundle: "Comics Bundle",
      publisher: "Indie",
      gameKey: "gk1",
      machineName: "issue_1",
      fileName: "Issue1.cbz",
      downloadPath: dir,
      filePath: cbzPath,
      url: new URL("https://cdn.example.com/Issue1.cbz"),
      structName: "CBZ",
      sha1: "1111111111111111111111111111111111111111", // original Humble API SHA-1
      date: new Date("2026-01-01T00:00:00Z"),
    };
    const opts = {
      downloadFolder: dir,
      embedComicInfo: true,
    } as Options;
    const checksums: Record<string, Checksums> = {};

    // Embed ComicInfo.xml in place and record post-embed checksum
    const embedRes = await writeComicInfoSidecar(dl, true, true, false);
    assertEquals(embedRes.cbzModified, true);
    await recordEmbeddedCbzChecksum(dl, checksums, "Issue1.cbz", opts);
    assertEquals(checksums["Issue1.cbz"].embeddedComicInfo, true);

    // 1. checkSignatureMatch must recognize the embedded CBZ as valid (no re-download!)
    const matched = await checkSignatureMatch(
      dl,
      checksums,
      progress,
      makeTotals(),
      dir,
    );
    assertEquals(matched, true);

    // 2. verifyItems must pass with 0 failures!
    const totals = makeTotals();
    const queues: Queues = {
      fileCheck: newQueue(2),
      orderInfo: newQueue(1),
      downloads: newQueue(2),
    };
    verifyItems([dl], progress, checksums, queues, totals, undefined, opts);
    await queues.fileCheck.done();
    await queues.downloads.done();
    assertEquals(totals.failedDownloads?.length ?? 0, 0);
    assertEquals(totals.doneDownloads, 1);
  } finally {
    progress.stop();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("downloadItems - fails fast on permanent HTTP 404 without wasting retry attempts", async () => {
  const dir = await Deno.makeTempDir();
  const origFetch = globalThis.fetch;
  const progress = new MultiBarWrapper({ quietTerminal: true });
  let fetchAttempts = 0;
  try {
    globalThis.fetch = () => {
      fetchAttempts++;
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    };
    const dl: DownloadInfo = {
      name: "Dead Link Book",
      bundle: "Old Bundle",
      gameKey: "gk_dead",
      machineName: "dead_book",
      fileName: "dead.epub",
      downloadPath: dir,
      filePath: join(dir, "dead.epub"),
      url: new URL("https://cdn.example.com/dead.epub"),
      structName: "EPUB",
      date: new Date("2026-01-01T00:00:00Z"),
    };
    const totals = makeTotals();
    const queues: Queues = {
      fileCheck: newQueue(1),
      orderInfo: newQueue(1),
      downloads: newQueue(1),
    };
    downloadItems(
      [dl],
      progress,
      {},
      queues,
      totals,
      undefined,
      { downloadFolder: dir, retries: 5 } as Options,
    );
    await queues.fileCheck.done();
    await queues.downloads.done();

    assertEquals(fetchAttempts, 1);
    assertEquals(totals.failedDownloads?.length, 1);
    assertEquals(totals.failedDownloads?.[0].permanent, true);
  } finally {
    progress.stop();
    globalThis.fetch = origFetch;
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("verifyItems - supports --older-than incremental scrubbing and stamps lastVerifiedAt", async () => {
  const dir = await Deno.makeTempDir();
  const progress = new MultiBarWrapper({ quietTerminal: true });
  try {
    const freshPath = join(dir, "fresh.epub");
    const stalePath = join(dir, "stale.epub");
    await Deno.writeTextFile(freshPath, "Hello World");
    await Deno.writeTextFile(stalePath, "Hello World");
    const validSha1 = "0a4d55a8d778e5022fab701977c5d840bbc486d0";

    const checksums: Record<string, Checksums> = {
      "fresh.epub": {
        sha1: validSha1,
        verifiedSize: 11,
        lastVerifiedAt: Date.now() - 60_000, // verified 1m ago
      },
      "stale.epub": {
        sha1: validSha1,
        verifiedSize: 11,
        lastVerifiedAt: Date.now() - 40 * 86_400_000, // verified 40d ago
      },
    };
    const items: DownloadInfo[] = [
      {
        name: "Fresh",
        bundle: "B",
        gameKey: "gk",
        machineName: "fresh",
        fileName: "fresh.epub",
        downloadPath: dir,
        filePath: freshPath,
        url: new URL("https://example.com/fresh.epub"),
        structName: "EPUB",
        sha1: validSha1,
        date: new Date("2026-01-01T00:00:00Z"),
      },
      {
        name: "Stale",
        bundle: "B",
        gameKey: "gk",
        machineName: "stale",
        fileName: "stale.epub",
        downloadPath: dir,
        filePath: stalePath,
        url: new URL("https://example.com/stale.epub"),
        structName: "EPUB",
        sha1: validSha1,
        date: new Date("2026-01-01T00:00:00Z"),
      },
    ];
    const totals = makeTotals();
    const queues: Queues = {
      fileCheck: newQueue(2),
      orderInfo: newQueue(1),
      downloads: newQueue(1),
    };
    verifyItems(
      items,
      progress,
      checksums,
      queues,
      totals,
      undefined,
      { downloadFolder: dir, olderThan: "30d" } as Options,
      false,
    );
    await queues.fileCheck.done();

    assertEquals(totals.skippedFresh, 1);
    assertEquals(totals.doneDownloads, 1);
    assertEquals(totals.checksums, 1);
    assert(
      (checksums["stale.epub"]?.lastVerifiedAt ?? 0) > Date.now() - 60_000,
    );
  } finally {
    progress.stop();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("isPermanentDownloadError - classifies LegacyUnmigratedError as permanent and downloadItems skips retries", async () => {
  assertEquals(
    isPermanentDownloadError(
      new LegacyUnmigratedError("Humble eBook Bundle", "Eu2756Hf8RT4"),
    ),
    true,
  );

  const dir = await Deno.makeTempDir();
  const origFetch = globalThis.fetch;
  const progress = new MultiBarWrapper({ quietTerminal: true });
  let cdnCalls = 0;
  let libraryCalls = 0;
  try {
    globalThis.fetch = (input) => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL
        ? input.href
        : input.url;
      if (url.includes("/home/library/")) {
        libraryCalls++;
        return Promise.resolve(
          new Response(
            `0:{"P":null}\n20:E{"digest":"NEXT_HTTP_ERROR_FALLBACK;404"}\n`,
            { status: 200, headers: { "content-type": "text/x-component" } },
          ),
        );
      }
      cdnCalls++;
      return Promise.resolve(new Response("Forbidden", { status: 403 }));
    };

    const dl: DownloadInfo = {
      name: "Save Yourself, Mammal!",
      bundle: "Humble eBook Bundle",
      gameKey: "Eu2756Hf8RT4",
      machineName: "saveyourselfmammal",
      fileName: "Save Yourself, Mammal!.hd.pdf",
      downloadPath: dir,
      filePath: join(dir, "Save Yourself, Mammal!.hd.pdf"),
      url: new URL("https://cdn.humble.com/mammal-high.pdf?expired=1"),
      structName: "PDF (HD)",
      date: new Date("2012-10-10T00:00:00Z"),
    };
    const totals = makeTotals();
    const queues: Queues = {
      fileCheck: newQueue(1),
      orderInfo: newQueue(1),
      downloads: newQueue(1),
    };
    downloadItems(
      [dl],
      progress,
      {},
      queues,
      totals,
      undefined,
      {
        downloadFolder: dir,
        authToken: "legacy_perm_test_token",
        retries: 4,
      } as Options,
    );
    await queues.fileCheck.done();
    await queues.downloads.done();

    assertEquals(cdnCalls, 1);
    assertEquals(libraryCalls, 1);
    assertEquals(totals.failedDownloads?.length, 1);
    assertEquals(totals.failedDownloads?.[0].permanent, true);
    assert(
      totals.failedDownloads?.[0].error.includes(
        "has not been migrated to Humble's new library yet",
      ),
    );
  } finally {
    progress.stop();
    globalThis.fetch = origFetch;
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
