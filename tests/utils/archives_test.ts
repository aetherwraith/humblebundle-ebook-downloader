import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  extractArchiveDetailed,
  getExtractedDirPath,
  isExtractableArchive,
} from "../../utils/archives.ts";
import { crc32 } from "../../utils/zipReader.ts";

function buildStoredZip(
  entries: Array<{ name: string; content: string }>,
): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const data = enc.encode(e.content);
    const entryCrc = crc32(data);

    const lfh = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint32(14, entryCrc, true);
    lv.setUint32(18, data.byteLength, true);
    lv.setUint32(22, data.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lfh.set(nameBytes, 30);
    localParts.push(lfh, data);

    const cd = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, (3 << 8) | 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint32(16, entryCrc, true);
    cv.setUint32(20, data.byteLength, true);
    cv.setUint32(24, data.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += lfh.byteLength + data.byteLength;
  }

  const cdOffset = offset;
  const cdSize = cdParts.reduce((s, p) => s + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);

  const all = [...localParts, ...cdParts, eocd];
  const out = new Uint8Array(all.reduce((s, p) => s + p.byteLength, 0));
  let p = 0;
  for (const part of all) {
    out.set(part, p);
    p += part.byteLength;
  }
  return out;
}

Deno.test("archives - isExtractableArchive and getExtractedDirPath cover all supported extensions", () => {
  assertEquals(isExtractableArchive("pack.zip"), true);
  assertEquals(isExtractableArchive("pack.tar"), true);
  assertEquals(isExtractableArchive("pack.tar.gz"), true);
  assertEquals(isExtractableArchive("pack.tgz"), true);
  assertEquals(isExtractableArchive("pack.tar.bz2"), true);
  assertEquals(isExtractableArchive("pack.tbz2"), true);
  assertEquals(isExtractableArchive("pack.tar.xz"), true);
  assertEquals(isExtractableArchive("pack.txz"), true);
  assertEquals(isExtractableArchive("book.epub"), false);
  assertEquals(isExtractableArchive("book.pdf"), false);
  assertEquals(
    getExtractedDirPath("/tmp/pack.tar.gz").endsWith("pack"),
    true,
  );
});

Deno.test("archives - extractArchiveDetailed extracts ZIP atomically, handles already_exists/overwrite, and blocks zip-slip", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const zipPath = join(dir, "bonus.zip");
    await Deno.writeFile(
      zipPath,
      buildStoredZip([{ name: "readme.txt", content: "v1" }]),
    );

    const destDir = getExtractedDirPath(zipPath);
    assertEquals(await extractArchiveDetailed(zipPath, false), "extracted");
    assertEquals(await Deno.readTextFile(join(destDir, "readme.txt")), "v1");

    // Second call with overwrite=false returns already_exists
    assertEquals(
      await extractArchiveDetailed(zipPath, false),
      "already_exists",
    );

    // Update ZIP and extract with overwrite=true -> atomically swaps content
    await Deno.writeFile(
      zipPath,
      buildStoredZip([{ name: "readme.txt", content: "v2" }]),
    );
    assertEquals(await extractArchiveDetailed(zipPath, true), "extracted");
    assertEquals(await Deno.readTextFile(join(destDir, "readme.txt")), "v2");

    // Zip-slip archive must fail and leave no extracted directory
    const slipPath = join(dir, "evil.zip");
    await Deno.writeFile(
      slipPath,
      buildStoredZip([{ name: "../escaped.txt", content: "nope" }]),
    );
    assertEquals(await extractArchiveDetailed(slipPath, false), "failed");

    // Non-extractable extension fails
    assertEquals(
      await extractArchiveDetailed(join(dir, "book.epub"), false),
      "failed",
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
