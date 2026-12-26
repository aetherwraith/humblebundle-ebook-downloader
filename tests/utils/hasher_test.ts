import { assertEquals, assertExists } from "@std/assert";
import {
  crc32,
  crc32Update,
  createStreamHasher,
  getHashBackendInfo,
  hashBuffer,
} from "../../utils/hasher.ts";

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
