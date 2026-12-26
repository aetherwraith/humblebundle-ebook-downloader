import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  appendOrReplaceZipEntry,
  crc32,
  extractZipArchive,
  findZipEocd,
  hasZipEntry,
  isSafeArchiveEntryPath,
  listZipEntries,
  readZipEntry,
  verifyZipArchiveIntegrity,
  withZipArchive,
} from "../../utils/zipReader.ts";

/**
 * Minimal pure-JS ZIP builder for deterministic unit tests (supports Stored & Deflate,
 * custom GPBF flags, Unix symlink external attrs, and trailing archive comments).
 */
async function buildTestZip(
  entries: Array<{
    name: string;
    data: Uint8Array;
    method?: 0 | 8;
    flags?: number;
    externalAttrs?: number;
    versionMadeBy?: number;
    overrideUncompressedSize?: number;
    overrideCdSize?: number;
    rawCompressedOverride?: Uint8Array;
  }>,
  comment: Uint8Array = new Uint8Array(0),
): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const method = e.method ?? 0;
    const flags = e.flags ?? 0x0800; // UTF-8
    const nameBytes = enc.encode(e.name);
    let compressed: Uint8Array;
    if (e.rawCompressedOverride) {
      compressed = e.rawCompressedOverride;
    } else if (method === 8) {
      const cs = new CompressionStream("deflate-raw");
      const w = cs.writable.getWriter();
      const writeBuf = new Uint8Array(new ArrayBuffer(e.data.byteLength));
      writeBuf.set(e.data);
      const wp = w.write(writeBuf).then(() => w.close());
      const chunks: Uint8Array[] = [];
      let total = 0;
      const r = cs.readable.getReader();
      while (true) {
        const { value, done } = await r.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          total += value.byteLength;
        }
      }
      await wp;
      compressed = new Uint8Array(total);
      let p = 0;
      for (const c of chunks) {
        compressed.set(c, p);
        p += c.byteLength;
      }
    } else {
      compressed = e.data;
    }

    const uncompSize = e.overrideUncompressedSize ?? e.data.byteLength;
    const compSize = compressed.byteLength;
    const entryCrc = crc32(e.data);

    const lfh = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, entryCrc, true);
    lv.setUint32(18, compSize, true);
    lv.setUint32(22, uncompSize, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lfh.set(nameBytes, 30);

    localParts.push(lfh, compressed);

    const cd = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, e.versionMadeBy ?? ((3 << 8) | 20), true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, entryCrc, true);
    cv.setUint32(20, compSize, true);
    cv.setUint32(24, uncompSize, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(38, e.externalAttrs ?? 0, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += lfh.byteLength + compressed.byteLength;
  }

  const cdOffset = offset;
  const cdSize = cdParts.reduce((s, p) => s + p.byteLength, 0);

  const eocd = new Uint8Array(22 + comment.byteLength);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, entries[0]?.overrideCdSize ?? cdSize, true);
  ev.setUint32(16, cdOffset, true);
  ev.setUint16(20, comment.byteLength, true);
  eocd.set(comment, 22);

  const all = [...localParts, ...cdParts, eocd];
  const out = new Uint8Array(all.reduce((s, p) => s + p.byteLength, 0));
  let cursor = 0;
  for (const part of all) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
}

Deno.test("zipReader - reads Stored and Deflate entries and supports withZipArchive", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const zipPath = join(dir, "sample.epub");
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const zipBytes = await buildTestZip([
      {
        name: "META-INF/container.xml",
        data: enc.encode("<container/>"),
        method: 0,
      },
      {
        name: "OEBPS/content.opf",
        data: enc.encode("<package>Hello Deflate!</package>"),
        method: 8,
      },
    ]);
    await Deno.writeFile(zipPath, zipBytes);

    assertEquals(await listZipEntries(zipPath), [
      "META-INF/container.xml",
      "OEBPS/content.opf",
    ]);
    assertEquals(await hasZipEntry(zipPath, "META-INF/container.xml"), true);
    assertEquals(
      await hasZipEntry(zipPath, "meta-inf\\container.xml", true),
      true,
    );
    assertEquals(await hasZipEntry(zipPath, "missing.txt"), false);

    const def = await readZipEntry(zipPath, "OEBPS/content.opf");
    assertEquals(dec.decode(def), "<package>Hello Deflate!</package>");

    const singlePass = await withZipArchive(zipPath, async (archive) => {
      const a = await archive.readEntry("META-INF/container.xml");
      const b = await archive.readEntry("OEBPS/content.opf");
      return [dec.decode(a), dec.decode(b)];
    });
    assertEquals(singlePass, [
      "<container/>",
      "<package>Hello Deflate!</package>",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("zipReader - findZipEocd ignores fake PK\\x05\\x06 inside trailing comment", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const zipPath = join(dir, "comment.zip");
    const fakeComment = new Uint8Array([
      0x41,
      0x42,
      0x50,
      0x4b,
      0x05,
      0x06,
      0x00,
      0x00,
      0x00,
      0x00,
    ]);
    const zipBytes = await buildTestZip(
      [{ name: "hello.txt", data: new TextEncoder().encode("hi"), method: 0 }],
      fakeComment,
    );
    await Deno.writeFile(zipPath, zipBytes);
    assertEquals(findZipEocd(zipBytes)?.totalEntries, 1);
    assertEquals(await listZipEntries(zipPath), ["hello.txt"]);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("zipReader - enforces maxBytes during deflate expansion (zip-bomb guard) and handles corrupt deflate without unhandled rejection", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const bombPath = join(dir, "bomb.zip");
    const bigPayload = new Uint8Array(64 * 1024).fill(0x41); // compresses tiny, expands to 64KB
    const bombBytes = await buildTestZip([
      {
        name: "payload.txt",
        data: bigPayload,
        method: 8,
        // Lie in header claiming tiny uncompressed size
        overrideUncompressedSize: 10,
      },
    ]);
    await Deno.writeFile(bombPath, bombBytes);
    assertEquals(await readZipEntry(bombPath, "payload.txt", 1024), undefined);

    const corruptPath = join(dir, "corrupt.zip");
    const corruptBytes = await buildTestZip([
      {
        name: "bad.txt",
        data: new Uint8Array(16),
        method: 8,
        rawCompressedOverride: new Uint8Array([0xff, 0xff, 0xff, 0x00, 0x12]),
      },
    ]);
    await Deno.writeFile(corruptPath, corruptBytes);
    assertEquals(await readZipEntry(corruptPath, "bad.txt"), undefined);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("zipReader - rejects encrypted entries, ZIP64 sentinels, zip-slip, and symlinks", async () => {
  const dir = await Deno.makeTempDir();
  try {
    assertEquals(isSafeArchiveEntryPath("sub/book.pdf", dir), true);
    assertEquals(isSafeArchiveEntryPath("../escape.txt", dir), false);
    assertEquals(isSafeArchiveEntryPath("/etc/passwd", dir), false);
    assertEquals(isSafeArchiveEntryPath("C:/Windows/win.ini", dir), false);

    // Encrypted entry (GPBF bit 0)
    const encPath = join(dir, "enc.zip");
    await Deno.writeFile(
      encPath,
      await buildTestZip([
        {
          name: "secret.txt",
          data: new TextEncoder().encode("ciphertext"),
          method: 0,
          flags: 0x0001,
        },
      ]),
    );
    assertEquals(await readZipEntry(encPath, "secret.txt"), undefined);
    assertEquals(
      await extractZipArchive(encPath, join(dir, "out-enc")),
      "unsupported",
    );

    // ZIP64 sentinel -> returns undefined (triggers external fallback)
    const zip64Path = join(dir, "zip64.zip");
    await Deno.writeFile(
      zip64Path,
      await buildTestZip([
        {
          name: "big.bin",
          data: new Uint8Array([1, 2, 3]),
          method: 0,
          overrideUncompressedSize: 0xffffffff,
        },
      ]),
    );
    assertEquals(await listZipEntries(zip64Path), undefined);
    assertEquals(
      await extractZipArchive(zip64Path, join(dir, "out-64")),
      "unsupported",
    );

    // Zip-slip entry -> returns "unsafe" and extracts nothing
    const slipPath = join(dir, "slip.zip");
    await Deno.writeFile(
      slipPath,
      await buildTestZip([
        {
          name: "../evil.txt",
          data: new TextEncoder().encode("pwned"),
          method: 0,
        },
      ]),
    );
    assertEquals(
      await extractZipArchive(slipPath, join(dir, "out-slip")),
      "unsafe",
    );

    // Symlink entry -> returns "unsafe"
    const symPath = join(dir, "sym.zip");
    await Deno.writeFile(
      symPath,
      await buildTestZip([
        {
          name: "link",
          data: new TextEncoder().encode("/etc/passwd"),
          method: 0,
          externalAttrs: (0o120777 << 16) >>> 0,
        },
      ]),
    );
    assertEquals(
      await extractZipArchive(symPath, join(dir, "out-sym")),
      "unsafe",
    );

    // Clean pure-Deno extraction
    const goodPath = join(dir, "good.zip");
    const outDir = join(dir, "extracted");
    await Deno.writeFile(
      goodPath,
      await buildTestZip([
        {
          name: "nested/hello.txt",
          data: new TextEncoder().encode("pure deno zip!"),
          method: 8,
        },
      ]),
    );
    assertEquals(await extractZipArchive(goodPath, outDir), "extracted");
    assertEquals(
      await Deno.readTextFile(join(outDir, "nested", "hello.txt")),
      "pure deno zip!",
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("zipReader - verifies CRC-32 integrity and supports appendOrReplaceZipEntry", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const cbzPath = join(dir, "issue1.cbz");
    await Deno.writeFile(
      cbzPath,
      await buildTestZip([
        {
          name: "page01.jpg",
          data: new TextEncoder().encode("fake-jpeg-bytes"),
          method: 8,
        },
      ]),
    );

    assertEquals((await verifyZipArchiveIntegrity(cbzPath)).valid, true);

    // Embed ComicInfo.xml directly inside the CBZ without recompressing page01.jpg
    const ok1 = await appendOrReplaceZipEntry(
      cbzPath,
      "ComicInfo.xml",
      "<ComicInfo><Title>Issue 1</Title></ComicInfo>",
    );
    assertEquals(ok1, true);
    assertEquals((await verifyZipArchiveIntegrity(cbzPath)).valid, true);
    assertEquals(
      new TextDecoder().decode(await readZipEntry(cbzPath, "ComicInfo.xml")),
      "<ComicInfo><Title>Issue 1</Title></ComicInfo>",
    );
    assertEquals(
      new TextDecoder().decode(await readZipEntry(cbzPath, "page01.jpg")),
      "fake-jpeg-bytes",
    );

    // Replace existing ComicInfo.xml case-insensitively without duplicating it
    const ok2 = await appendOrReplaceZipEntry(
      cbzPath,
      "ComicInfo.xml",
      "<ComicInfo><Title>Issue 1 Revised</Title></ComicInfo>",
    );
    assertEquals(ok2, true);
    const entries = await listZipEntries(cbzPath);
    assertEquals(entries, ["page01.jpg", "ComicInfo.xml"]);
    assertEquals(
      new TextDecoder().decode(await readZipEntry(cbzPath, "ComicInfo.xml")),
      "<ComicInfo><Title>Issue 1 Revised</Title></ComicInfo>",
    );

    // Corrupt a payload byte -> verifyZipArchiveIntegrity catches CRC-32 mismatch
    const corrupted = await Deno.readFile(cbzPath);
    const idx = new TextDecoder("latin1").decode(corrupted).indexOf("Revised");
    corrupted[idx] ^= 0xff;
    await Deno.writeFile(cbzPath, corrupted);
    assertEquals((await verifyZipArchiveIntegrity(cbzPath)).valid, false);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
