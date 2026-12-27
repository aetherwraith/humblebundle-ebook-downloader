import { assertEquals, assertExists } from "@std/assert";
import { join } from "@std/path";
import { deflateRawSync } from "node:zlib";
import {
  crc32,
  crc32Update,
  createStreamHasher,
  getHashBackendInfo,
  hashBuffer,
  hashFileDirect,
} from "../../utils/hasher.ts";
import { CryptoWorkerPool } from "../../utils/workerPool.ts";

Deno.test("hasher - crc32 & crc32Update match standard IEEE 802.3 test vector across chunks", () => {
  const enc = new TextEncoder();
  const full = enc.encode("123456789");
  // Standard IEEE 802.3 CRC-32 of "123456789" is 0xcbf43926
  assertEquals(crc32(full), 0xcbf43926);

  let running = 0;
  running = crc32Update(running, enc.encode("1234"));
  running = crc32Update(running, new Uint8Array(0));
  running = crc32Update(running, enc.encode("56789"));
  assertEquals(running, 0xcbf43926);
});

Deno.test("hasher - hashBuffer and createStreamHasher match SHA-1 & MD5 vectors including subarrays and empty input", async () => {
  const enc = new TextEncoder();
  const expectedSha1 = "2aae6c35c94fcfb415dbe95f408b9ce91ee846ed";
  const expectedMd5 = "5eb63bbbe01eeed093cb22bb8f5acdc3";

  // Subarray with non-zero byteOffset (verifies FFI & WebCrypto offset handling)
  const padded = enc.encode("XXXXhello worldYYYY");
  const sub = padded.subarray(4, 15);

  const oneShot = await hashBuffer(sub);
  assertEquals(oneShot.sha1, expectedSha1);
  assertEquals(oneShot.md5, expectedMd5);

  // Streaming across multiple subarray chunks
  const hasher = createStreamHasher({ sha1: true, md5: true });
  hasher.update(padded.subarray(4, 9)); // "hello"
  hasher.update(new Uint8Array(0));
  hasher.update(padded.subarray(9, 15)); // " world"
  const streamed = await hasher.digest();
  assertEquals(streamed.sha1, expectedSha1);
  assertEquals(streamed.md5, expectedMd5);

  // Empty input vectors
  const emptyOneShot = await hashBuffer(new Uint8Array(0));
  assertEquals(emptyOneShot.sha1, "da39a3ee5e6b4b0d3255bfef95601890afd80709");
  assertEquals(emptyOneShot.md5, "d41d8cd98f00b204e9800998ecf8427e");

  const emptyStream = createStreamHasher({ sha1: true, md5: true });
  const emptyStreamRes = await emptyStream.digest();
  assertEquals(
    emptyStreamRes.sha1,
    "da39a3ee5e6b4b0d3255bfef95601890afd80709",
  );
  assertEquals(emptyStreamRes.md5, "d41d8cd98f00b204e9800998ecf8427e");

  // Single-algorithm mode & safe dispose() without digest()
  const shaOnly = createStreamHasher({ sha1: true, md5: false });
  shaOnly.update(sub);
  const shaOnlyRes = await shaOnly.digest();
  assertEquals(shaOnlyRes.sha1, expectedSha1);
  assertEquals(shaOnlyRes.md5, undefined);

  const disposed = createStreamHasher({ sha1: true, md5: true });
  disposed.update(sub);
  disposed.dispose();
  disposed.dispose(); // idempotent

  const info = getHashBackendInfo();
  assertExists(info.crc32);
  assertExists(info.sha1Streaming);
  assertExists(info.sha1OneShot);
  assertEquals(info.md5, "node:crypto-native");
});

Deno.test("hasher - createStreamHasher is immune to caller buffer reuse/mutation between update() calls", async () => {
  const enc = new TextEncoder();
  const expected = await hashBuffer(enc.encode("AABBCCDD"));
  const sharedBuf = new Uint8Array(2);
  const hasher = createStreamHasher({ sha1: true, md5: true });
  for (const chunk of ["AA", "BB", "CC", "DD"]) {
    sharedBuf.set(enc.encode(chunk));
    hasher.update(sharedBuf);
    // Overwrite caller buffer immediately after update()
    sharedBuf.fill(0xff);
  }
  const actual = await hasher.digest();
  assertEquals(actual.sha1, expected.sha1);
  assertEquals(actual.md5, expected.md5);
});

Deno.test("hashFileDirect & CryptoWorkerPool - offloads file hashing and Deflate ZIP verification cleanly across workers", async () => {
  const dir = await Deno.makeTempDir();
  const pool = new CryptoWorkerPool(2, { minOffloadBytes: 0 });
  try {
    const f1 = join(dir, "a.bin");
    const f2 = join(dir, "b.bin");
    await Deno.writeTextFile(f1, "hello world");
    await Deno.writeTextFile(f2, "hello world");

    // Build a valid Deflate-compressed ZIP to verify worker-side node:zlib + CRC-32
    const enc = new TextEncoder();
    const raw = enc.encode("Compressed payload repeated ".repeat(200));
    const comp = deflateRawSync(raw);
    const nameBytes = enc.encode("doc.txt");
    const c = crc32(raw);

    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 8, true); // Deflate
    lv.setUint32(14, c, true);
    lv.setUint32(18, comp.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 8, true);
    cv.setUint32(16, c, true);
    cv.setUint32(20, comp.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cd.set(nameBytes, 46);

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, 1, true);
    ev.setUint16(10, 1, true);
    ev.setUint32(12, cd.length, true);
    ev.setUint32(16, lh.length + comp.length, true);

    const zipBytes = new Uint8Array(
      lh.length + comp.length + cd.length + eocd.length,
    );
    zipBytes.set(lh, 0);
    zipBytes.set(comp, lh.length);
    zipBytes.set(cd, lh.length + comp.length);
    zipBytes.set(eocd, lh.length + comp.length + cd.length);
    const zipPath = join(dir, "sample.zip");
    await Deno.writeFile(zipPath, zipBytes);

    const direct = await hashFileDirect(f1, 11, { sha1: true, md5: true });
    assertEquals(direct.sha1, "2aae6c35c94fcfb415dbe95f408b9ce91ee846ed");
    assertEquals(direct.md5, "5eb63bbbe01eeed093cb22bb8f5acdc3");

    const [h1, h2, zipRes] = await Promise.all([
      pool.hashFile(f1, 11, { sha1: true, md5: false }),
      pool.hashFile(f2, 11, { sha1: true, md5: true }),
      pool.verifyZip(zipPath),
    ]);
    assertEquals(h1.sha1, "2aae6c35c94fcfb415dbe95f408b9ce91ee846ed");
    assertEquals(h1.md5, undefined);
    assertEquals(h2.sha1, "2aae6c35c94fcfb415dbe95f408b9ce91ee846ed");
    assertEquals(h2.md5, "5eb63bbbe01eeed093cb22bb8f5acdc3");
    assertEquals(zipRes.valid, true);
  } finally {
    pool.close();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
