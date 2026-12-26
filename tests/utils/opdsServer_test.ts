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
  });
});
