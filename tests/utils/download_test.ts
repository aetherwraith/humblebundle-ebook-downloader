import { assert, assertEquals, assertRejects } from "@std/assert";
import { exists } from "@std/fs";
import { join } from "@std/path";
import {
  doDownload,
  downloadItems,
  runShellHook,
  verifyItems,
} from "../../utils/download.ts";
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
  } finally {
    progress.stop();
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
