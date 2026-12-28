import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  buildOpdsFeedXml,
  createOpdsHttpHandler,
} from "../../utils/opdsServer.ts";
import { DownloadInfo } from "../../types/general.ts";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir();
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

Deno.test("opdsServer - serves HTML index, OPDS 1.2 feed with local covers & ?q=, file Range 206, and blocks traversal", async () => {
  await withTempDir(async (dir) => {
    const bundleDir = join(dir, "SciFi Bundle");
    await Deno.mkdir(bundleDir, { recursive: true });
    const bookPath = join(bundleDir, "Dune.epub");
    const coverPath = join(bundleDir, "Dune.png");
    await Deno.writeTextFile(bookPath, "0123456789ABCDEF");
    await Deno.writeFile(coverPath, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

    const items: DownloadInfo[] = [
      {
        name: "Dune",
        bundle: "SciFi Bundle",
        publisher: "Chilton",
        gameKey: "gk_dune",
        machineName: "dune_ebook",
        fileName: "Dune.epub",
        downloadPath: bundleDir,
        filePath: bookPath,
        url: new URL("https://example.com/Dune.epub"),
        structName: "EPUB",
        date: new Date("2026-02-01T00:00:00Z"),
        file_size: 16,
      },
    ];
    const localCovers = new Map<DownloadInfo, string>([[items[0], coverPath]]);

    // Static offline OPDS feed embeds local relative cover with image/png & thumbnail rel
    const staticXml = buildOpdsFeedXml(items, dir, "Test Lib", {
      localCoversByItem: localCovers,
    });
    assert(staticXml.includes('href="SciFi%20Bundle/Dune.png"'));
    assert(staticXml.includes('type="image/png"'));
    assert(staticXml.includes('rel="http://opds-spec.org/image/thumbnail"'));
    assert(staticXml.includes("urn:humble:"));

    const handler = createOpdsHttpHandler(items, dir, localCovers);

    // 1. HTML index page
    const indexRes = await handler(new Request("http://127.0.0.1:8080/"));
    assertEquals(indexRes.status, 200);
    const indexHtml = await indexRes.text();
    assert(indexHtml.includes("Dune"));
    assert(indexHtml.includes("/opds.xml"));

    // 2. OPDS feed with search filter (?q=)
    const opdsHit = await handler(
      new Request("http://127.0.0.1:8080/opds.xml?q=dune"),
    );
    assertEquals(opdsHit.status, 200);
    const opdsHitXml = await opdsHit.text();
    assert(opdsHitXml.includes('href="/files/SciFi%20Bundle/Dune.epub"'));
    assert(opdsHitXml.includes('href="/files/SciFi%20Bundle/Dune.png"'));

    const opdsMiss = await handler(
      new Request("http://127.0.0.1:8080/opds.xml?q=nonexistent"),
    );
    const opdsMissXml = await opdsMiss.text();
    assert(!opdsMissXml.includes("<entry>"));

    // 3. Full file download
    const fullRes = await handler(
      new Request("http://127.0.0.1:8080/files/SciFi%20Bundle/Dune.epub"),
    );
    assertEquals(fullRes.status, 200);
    assertEquals(fullRes.headers.get("content-type"), "application/epub+zip");
    assertEquals(await fullRes.text(), "0123456789ABCDEF");

    // 4. HTTP Byte Range (206 Partial Content)
    const rangeRes = await handler(
      new Request("http://127.0.0.1:8080/files/SciFi%20Bundle/Dune.epub", {
        headers: { range: "bytes=4-9" },
      }),
    );
    assertEquals(rangeRes.status, 206);
    assertEquals(rangeRes.headers.get("content-range"), "bytes 4-9/16");
    assertEquals(await rangeRes.text(), "456789");

    // 5. Path traversal protection
    const traversalRes = await handler(
      new Request("http://127.0.0.1:8080/files/..%2F..%2Fetc%2Fpasswd"),
    );
    assertEquals(traversalRes.status, 403);

    // 6. Strict allowlist blocks internal cache files (bundles.json, options.json, etc.)
    await Deno.writeTextFile(join(dir, "bundles.json"), '[{"secret":true}]');
    const secretRes = await handler(
      new Request("http://127.0.0.1:8080/files/bundles.json"),
    );
    assertEquals(secretRes.status, 403);

    // 7. Suffix range, unsatisfiable 416, HEAD, 405, and ETag/304
    const suffixRes = await handler(
      new Request("http://127.0.0.1:8080/files/SciFi%20Bundle/Dune.epub", {
        headers: { range: "bytes=-4" },
      }),
    );
    assertEquals(suffixRes.status, 206);
    assertEquals(suffixRes.headers.get("content-range"), "bytes 12-15/16");
    assertEquals(await suffixRes.text(), "CDEF");

    const badRangeRes = await handler(
      new Request("http://127.0.0.1:8080/files/SciFi%20Bundle/Dune.epub", {
        headers: { range: "bytes=999-1000" },
      }),
    );
    assertEquals(badRangeRes.status, 416);
    assertEquals(badRangeRes.headers.get("content-range"), "bytes */16");

    const headRes = await handler(
      new Request("http://127.0.0.1:8080/files/SciFi%20Bundle/Dune.epub", {
        method: "HEAD",
      }),
    );
    assertEquals(headRes.status, 200);
    assertEquals(await headRes.text(), "");
    const etag = headRes.headers.get("etag");
    assert(Boolean(etag));

    const notModRes = await handler(
      new Request("http://127.0.0.1:8080/files/SciFi%20Bundle/Dune.epub", {
        headers: { "if-none-match": etag! },
      }),
    );
    assertEquals(notModRes.status, 304);

    const methodRes = await handler(
      new Request("http://127.0.0.1:8080/opds.xml", { method: "DELETE" }),
    );
    assertEquals(methodRes.status, 405);

    // 8. OPDS 1.2 Navigation feeds & OpenSearch descriptor
    for (
      const path of [
        "/opds/nav.xml",
        "/opds/bundles.xml",
        "/opds/publishers.xml",
        "/opds/formats.xml",
        "/opensearch.xml",
      ]
    ) {
      const res = await handler(new Request(`http://127.0.0.1:8080${path}`));
      assertEquals(res.status, 200);
      const body = await res.text();
      assert(body.includes("<?xml"));
    }

    // 9. --serve-auth (Basic & Bearer) + --ui control plane (/api/status, POST /api/cookies, POST /api/jobs)
    let updatedCookiePath = "";
    let activeJob: {
      running: boolean;
      action?: "sync" | "verify" | "repair" | "sidecars";
    } = {
      running: false,
    };
    const authUiHandler = createOpdsHttpHandler(items, dir, localCovers, {
      serveAuth: "admin:s3cret",
      enableUi: true,
      onCookiesUpdated: (p) => {
        updatedCookiePath = p;
      },
      onStartJob: (action) => {
        if (activeJob.running) {
          return Promise.resolve({ ok: false, message: "Already running" });
        }
        activeJob = { running: true, action };
        return Promise.resolve({ ok: true, message: `Started ${action}` });
      },
      onCancelJob: () => {
        if (!activeJob.running) {
          return { ok: false, message: "No active job" };
        }
        activeJob = { running: false };
        return { ok: true, message: "Cancelled" };
      },
      getActiveJob: () => activeJob,
    });
    const unauthRes = await authUiHandler(
      new Request("http://127.0.0.1:8080/opds.xml"),
    );
    assertEquals(unauthRes.status, 401);

    const basicHeader = `Basic ${btoa("admin:s3cret")}`;
    const statusRes = await authUiHandler(
      new Request("http://127.0.0.1:8080/api/status", {
        headers: { authorization: basicHeader },
      }),
    );
    assertEquals(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assertEquals(statusJson.items, 1);
    assertEquals(statusJson.ui, true);
    assertEquals(statusJson.activeJob.running, false);

    // Start, overlap-reject (409), and cancel a Web UI job
    const startJobRes = await authUiHandler(
      new Request("http://127.0.0.1:8080/api/jobs", {
        method: "POST",
        headers: {
          authorization: basicHeader,
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "verify" }),
      }),
    );
    assertEquals(startJobRes.status, 202);
    const overlapRes = await authUiHandler(
      new Request("http://127.0.0.1:8080/api/jobs", {
        method: "POST",
        headers: {
          authorization: basicHeader,
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "sync" }),
      }),
    );
    assertEquals(overlapRes.status, 409);
    const cancelRes = await authUiHandler(
      new Request("http://127.0.0.1:8080/api/jobs/cancel", {
        method: "POST",
        headers: { authorization: basicHeader },
      }),
    );
    assertEquals(cancelRes.status, 200);

    const cookiePostRes = await authUiHandler(
      new Request("http://127.0.0.1:8080/api/cookies", {
        method: "POST",
        headers: {
          authorization: basicHeader,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          cookies: '_simpleauth_sess="fresh_token_123"',
        }),
      }),
    );
    assertEquals(cookiePostRes.status, 200);
    assert(updatedCookiePath.endsWith("cookie.txt"));
    const savedCookie = await Deno.readTextFile(join(dir, "cookie.txt"));
    assert(savedCookie.includes("fresh_token_123"));

    // Bearer token auth mode
    const bearerHandler = createOpdsHttpHandler(items, dir, localCovers, {
      serveAuth: "my-bearer-token",
    });
    assertEquals(
      (await bearerHandler(new Request("http://127.0.0.1:8080/opds.xml")))
        .status,
      401,
    );
    assertEquals(
      (
        await bearerHandler(
          new Request("http://127.0.0.1:8080/opds.xml", {
            headers: { authorization: "Bearer my-bearer-token" },
          }),
        )
      ).status,
      200,
    );

    // 10. CSRF protection, /api/history, /covers/<idx>, and live refresh callback
    let refreshFn: ((next: DownloadInfo[]) => Promise<void>) | undefined;
    const { writeStoredZip } = await import("../../utils/zipReader.ts");
    const cbzPath = join(bundleDir, "Comic.cbz");
    await writeStoredZip(cbzPath, [
      { name: "001.jpg", data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) },
    ]);
    const cbzItem: DownloadInfo = {
      ...items[0],
      name: "Comic Issue 1",
      fileName: "Comic.cbz",
      filePath: cbzPath,
      structName: "CBZ",
    };
    const csrfHandler = createOpdsHttpHandler([cbzItem], dir, new Map(), {
      enableUi: true,
      onStartJob: () => Promise.resolve({ ok: true, message: "ok" }),
      getRunHistory: () => [
        {
          id: 1,
          command: "verify",
          startedAt: "2026-01-01T00:00:00Z",
          finishedAt: "2026-01-01T00:00:05Z",
          durationMs: 5000,
          exitCode: 0,
          bundles: 1,
          downloaded: 1,
          downloadedBytes: 0,
          failed: 0,
        },
      ],
      onRegisterRefresh: (fn) => {
        refreshFn = fn;
      },
    });

    // Cross-origin POST /api/jobs must be rejected with 403
    const evilOrigin = await csrfHandler(
      new Request("http://127.0.0.1:8080/api/jobs", {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "verify" }),
      }),
    );
    assertEquals(evilOrigin.status, 403);

    // Non-JSON Content-Type on POST /api/jobs blocked (CSRF form guard)
    const formCsrf = await csrfHandler(
      new Request("http://127.0.0.1:8080/api/jobs", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ action: "verify" }),
      }),
    );
    assertEquals(formCsrf.status, 403);

    // GET /api/history returns run_history rows
    const histRes = await csrfHandler(
      new Request("http://127.0.0.1:8080/api/history"),
    );
    assertEquals(histRes.status, 200);
    const histJson = await histRes.json();
    assertEquals(histJson.length, 1);
    assertEquals(histJson[0].command, "verify");

    // On-the-fly CBZ cover extraction at /covers/0
    const coverRes = await csrfHandler(
      new Request("http://127.0.0.1:8080/covers/0"),
    );
    assertEquals(coverRes.status, 200);
    assertEquals(coverRes.headers.get("content-type"), "image/jpeg");
    assertEquals((await coverRes.bytes()).byteLength, 4);

    // Live refresh updates catalog & allowlist dynamically
    assert(Boolean(refreshFn));
    await refreshFn!([items[0], cbzItem]);
    const refreshedStatus = await (await csrfHandler(
      new Request("http://127.0.0.1:8080/api/status"),
    )).json();
    assertEquals(refreshedStatus.items, 2);
  });
});
