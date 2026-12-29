import { createHash } from "node:crypto";
import * as nodeZlib from "node:zlib";
import { crypto as stdCrypto } from "@std/crypto";
import { encodeHex } from "@std/encoding/hex";
import { Checksums } from "../types/bundle.ts";

export interface HasherOptions {
  sha1?: boolean;
  md5?: boolean;
}

export interface StreamHasher {
  update(chunk: Uint8Array): void;
  digest(): Promise<Checksums>;
  dispose(): void;
}

// --- Hardware-accelerated CRC-32 via built-in `node:zlib` (ARMv8 CRC32/PMULL & x86 PCLMULQDQ) ---

const nativeZlibCrc32: ((data: Uint8Array, value?: number) => number) | null =
  typeof (nodeZlib as { crc32?: unknown }).crc32 === "function"
    ? (nodeZlib as { crc32: (data: Uint8Array, value?: number) => number })
      .crc32
    : null;

// Standard IEEE 802.3 CRC-32 fallback lookup table (only used if node:zlib.crc32 is unavailable)
let fallbackCrcTable: Uint32Array | undefined;

function getFallbackCrcTable(): Uint32Array {
  if (!fallbackCrcTable) {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      table[i] = c >>> 0;
    }
    fallbackCrcTable = table;
  }
  return fallbackCrcTable;
}

/**
 * Updates a running IEEE 802.3 CRC-32 checksum over `data`.
 * Uses Deno's native SIMD/hardware-accelerated `node:zlib.crc32` when available (~60x faster).
 */
export function crc32Update(crc: number, data: Uint8Array): number {
  if (data.byteLength === 0) return crc >>> 0;
  if (nativeZlibCrc32) {
    return nativeZlibCrc32(data, crc >>> 0) >>> 0;
  }
  const table = getFallbackCrcTable();
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.byteLength; i++) {
    c = table[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Computes the IEEE 802.3 CRC-32 checksum of `data`.
 */
export function crc32(data: Uint8Array): number {
  return crc32Update(0, data);
}

// --- Optional hardware-accelerated streaming SHA-1 via system OpenSSL `libcrypto` (ARMv8 sha1 & x86 SHA-NI) ---

const OPENSSL_CORE_SYMBOLS = {
  EVP_MD_CTX_new: { parameters: [], result: "pointer" },
  EVP_MD_CTX_free: { parameters: ["pointer"], result: "void" },
  EVP_sha1: { parameters: [], result: "pointer" },
  EVP_DigestInit_ex: {
    parameters: ["pointer", "pointer", "pointer"],
    result: "i32",
  },
  EVP_DigestUpdate: {
    parameters: ["pointer", "buffer", "usize"],
    result: "i32",
  },
  EVP_DigestFinal_ex: {
    parameters: ["pointer", "buffer", "buffer"],
    result: "i32",
  },
} as const;

const OPENSSL3_FETCH_SYMBOLS = {
  ...OPENSSL_CORE_SYMBOLS,
  EVP_MD_fetch: {
    parameters: ["pointer", "buffer", "pointer"],
    result: "pointer",
  },
} as const;

type OpenSslLib = Deno.DynamicLibrary<typeof OPENSSL_CORE_SYMBOLS>;

interface OpenSslSha1State {
  lib: OpenSslLib;
  sha1Md: Deno.PointerValue;
  libName: string;
  ctxPool: Deno.PointerObject[];
  sharedOneShotCtx: Deno.PointerObject;
  sharedOutBuf: Uint8Array<ArrayBuffer>;
}

const MAX_CTX_POOL_SIZE = 16;
let openSslProbeDone = false;
let openSslState: OpenSslSha1State | null = null;

// Safety net: free any native EVP_MD_CTX if a caller abandons a StreamHasher without calling digest()/dispose()
const ctxFinalizer = new FinalizationRegistry<Deno.PointerObject>((ctxPtr) => {
  try {
    openSslState?.lib.symbols.EVP_MD_CTX_free(ctxPtr);
  } catch {
    // Process exiting or library closed
  }
});

function hasGrantedFfiPermission(): boolean {
  try {
    return Deno.permissions.querySync({ name: "ffi" }).state === "granted";
  } catch {
    return false;
  }
}

function getOpenSslLibCandidates(): string[] {
  if (Deno.build.os === "linux") {
    return ["libcrypto.so.3", "libcrypto.so.1.1", "libcrypto.so"];
  }
  if (Deno.build.os === "darwin") {
    return [
      "libcrypto.3.dylib",
      "libcrypto.dylib",
      "/opt/homebrew/opt/openssl@3/lib/libcrypto.3.dylib",
      "/usr/local/opt/openssl@3/lib/libcrypto.3.dylib",
    ];
  }
  if (Deno.build.os === "windows") {
    return [
      "libcrypto-3-x64.dll",
      "libcrypto-3-arm64.dll",
      "libcrypto-1_1-x64.dll",
    ];
  }
  return [];
}

function getOpenSslSha1(): OpenSslSha1State | null {
  if (openSslProbeDone) return openSslState;
  openSslProbeDone = true;

  // Never prompt interactively if `--allow-ffi` was not already granted
  if (!hasGrantedFfiPermission() || typeof Deno.dlopen !== "function") {
    return null;
  }

  const sha1NameCstr = new Uint8Array([0x53, 0x48, 0x41, 0x31, 0x00]); // "SHA1\0"

  for (const candidate of getOpenSslLibCandidates()) {
    try {
      let lib: OpenSslLib;
      let sha1Md: Deno.PointerValue = null;
      try {
        const lib3 = Deno.dlopen(candidate, OPENSSL3_FETCH_SYMBOLS);
        sha1Md = lib3.symbols.EVP_MD_fetch(null, sha1NameCstr, null);
        lib = lib3 as unknown as OpenSslLib;
      } catch {
        lib = Deno.dlopen(candidate, OPENSSL_CORE_SYMBOLS);
      }

      if (!sha1Md) {
        sha1Md = lib.symbols.EVP_sha1();
      }
      if (!sha1Md) {
        lib.close();
        continue;
      }
      const sharedOneShotCtx = lib.symbols.EVP_MD_CTX_new();
      if (!sharedOneShotCtx) {
        lib.close();
        continue;
      }
      if (lib.symbols.EVP_DigestInit_ex(sharedOneShotCtx, sha1Md, null) !== 1) {
        lib.symbols.EVP_MD_CTX_free(sharedOneShotCtx);
        lib.close();
        continue;
      }
      openSslState = {
        lib,
        sha1Md,
        libName: candidate,
        ctxPool: [],
        sharedOneShotCtx,
        sharedOutBuf: new Uint8Array(new ArrayBuffer(20)),
      };
      return openSslState;
    } catch {
      // Try next library name
    }
  }
  return null;
}

function acquireOpenSslCtx(ossl: OpenSslSha1State): Deno.PointerObject | null {
  const ctx = ossl.ctxPool.pop() ?? ossl.lib.symbols.EVP_MD_CTX_new();
  if (!ctx) return null;
  if (ossl.lib.symbols.EVP_DigestInit_ex(ctx, ossl.sha1Md, null) !== 1) {
    ossl.lib.symbols.EVP_MD_CTX_free(ctx);
    return null;
  }
  return ctx;
}

function releaseOpenSslCtx(
  ossl: OpenSslSha1State,
  ctx: Deno.PointerObject,
): void {
  if (ossl.ctxPool.length < MAX_CTX_POOL_SIZE) {
    ossl.ctxPool.push(ctx);
  } else {
    ossl.lib.symbols.EVP_MD_CTX_free(ctx);
  }
}

/**
 * Reports which underlying checksum acceleration engines are active on this system.
 */
export function getHashBackendInfo(): {
  crc32: "node:zlib-native" | "js-table";
  sha1Streaming: string;
  sha1OneShot: "openssl-ffi" | "webcrypto-native";
  md5: "node:crypto-native";
} {
  const ossl = getOpenSslSha1();
  return {
    crc32: nativeZlibCrc32 ? "node:zlib-native" : "js-table",
    sha1Streaming: ossl ? `openssl-ffi (${ossl.libName})` : "std-crypto-wasm",
    sha1OneShot: ossl ? "openssl-ffi" : "webcrypto-native",
    md5: "node:crypto-native",
  };
}

/**
 * Fast one-shot buffer hashing:
 * - SHA-1 uses hardware-accelerated OpenSSL FFI (reused fetched EVP_MD & CTX) or native WebCrypto (`aws-lc-rs`/ring)
 * - MD5 uses Deno's native Rust `node:crypto`
 */
export async function hashBuffer(
  bytes: Uint8Array,
  options: HasherOptions = { sha1: true, md5: true },
): Promise<Checksums> {
  const needSha1 = options.sha1 ?? true;
  const needMd5 = options.md5 ?? true;
  const result: Checksums = {};

  if (needMd5) {
    result.md5 = createHash("md5").update(bytes).digest("hex");
  }

  if (needSha1) {
    const ossl = getOpenSslSha1();
    if (ossl) {
      // Synchronous execution on the JS thread: safe to reuse `sharedOneShotCtx` & `sharedOutBuf`
      if (
        ossl.lib.symbols.EVP_DigestInit_ex(
          ossl.sharedOneShotCtx,
          ossl.sha1Md,
          null,
        ) === 1
      ) {
        let updateOk = true;
        if (bytes.byteLength > 0) {
          updateOk = ossl.lib.symbols.EVP_DigestUpdate(
            ossl.sharedOneShotCtx,
            bytes as Uint8Array<ArrayBuffer>,
            BigInt(bytes.byteLength),
          ) === 1;
        }
        if (
          updateOk &&
          ossl.lib.symbols.EVP_DigestFinal_ex(
              ossl.sharedOneShotCtx,
              ossl.sharedOutBuf,
              null,
            ) === 1
        ) {
          result.sha1 = encodeHex(ossl.sharedOutBuf);
        }
      }
    }
    if (!result.sha1) {
      // Native WebCrypto uses hardware ARMv8 SHA1 / x86 SHA-NI via aws-lc-rs/ring
      const buf = bytes.byteOffset === 0 &&
          bytes.byteLength === bytes.buffer.byteLength &&
          bytes.buffer instanceof ArrayBuffer
        ? bytes as Uint8Array<ArrayBuffer>
        : bytes.slice();
      const digest = await globalThis.crypto.subtle.digest("SHA-1", buf);
      result.sha1 = encodeHex(digest);
    }
  }

  return result;
}

/**
 * Creates a streaming single-pass SHA-1 / MD5 hasher without `ReadableStream.tee()`:
 * - SHA-1 uses hardware-accelerated OpenSSL `EVP_sha1` FFI with pooled `EVP_MD_CTX` when
 *   `--allow-ffi` & `libcrypto` are available, transparently falling back to `@std/crypto` WASM
 *   (cloning enqueued slices so reusable caller buffers never alias/corrupt async WASM reads).
 * - MD5 uses Deno's native Rust `node:crypto` `createHash("md5")` synchronously.
 */
export function createStreamHasher(
  options: HasherOptions = { sha1: true, md5: true },
): StreamHasher {
  const needSha1 = options.sha1 ?? true;
  const needMd5 = options.md5 ?? true;

  const md5Hasher = needMd5 ? createHash("md5") : undefined;

  let ossl: OpenSslSha1State | null = null;
  let osslCtx: Deno.PointerObject | null = null;
  let sha1Ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
  let sha1FallbackPromise: Promise<ArrayBuffer> | undefined;
  let finalized = false;

  if (needSha1) {
    const candidate = getOpenSslSha1();
    if (candidate) {
      const ctx = acquireOpenSslCtx(candidate);
      if (ctx) {
        ossl = candidate;
        osslCtx = ctx;
      }
    }

    if (!osslCtx) {
      sha1FallbackPromise = stdCrypto.subtle.digest(
        "SHA-1",
        new ReadableStream<Uint8Array>({
          start(c) {
            sha1Ctrl = c;
          },
        }) as unknown as AsyncIterable<BufferSource>,
      );
      sha1FallbackPromise.catch(() => {});
    }
  }

  const token = {};
  if (osslCtx) {
    ctxFinalizer.register(token, osslCtx, token);
  }

  const returnOpenSslCtx = () => {
    if (ossl && osslCtx) {
      ctxFinalizer.unregister(token);
      releaseOpenSslCtx(ossl, osslCtx);
      osslCtx = null;
    }
  };

  return {
    update(chunk: Uint8Array): void {
      if (finalized || chunk.byteLength === 0) return;
      if (md5Hasher) {
        md5Hasher.update(chunk);
      }
      if (ossl && osslCtx) {
        if (
          ossl.lib.symbols.EVP_DigestUpdate(
            osslCtx,
            chunk as Uint8Array<ArrayBuffer>,
            BigInt(chunk.byteLength),
          ) !== 1
        ) {
          throw new Error("OpenSSL EVP_DigestUpdate failed");
        }
      } else if (sha1Ctrl) {
        // Clone chunk so callers reusing a read buffer cannot overwrite bytes before WASM drains it
        sha1Ctrl.enqueue(chunk.slice());
      }
    },

    async digest(): Promise<Checksums> {
      if (finalized) {
        throw new Error("StreamHasher has already been finalized or disposed");
      }
      finalized = true;
      const result: Checksums = {};

      if (md5Hasher) {
        result.md5 = md5Hasher.digest("hex");
      }

      if (ossl && osslCtx) {
        try {
          if (
            ossl.lib.symbols.EVP_DigestFinal_ex(
              osslCtx,
              ossl.sharedOutBuf,
              null,
            ) !== 1
          ) {
            throw new Error("OpenSSL EVP_DigestFinal_ex failed");
          }
          result.sha1 = encodeHex(ossl.sharedOutBuf);
        } finally {
          returnOpenSslCtx();
        }
      } else if (sha1FallbackPromise) {
        sha1Ctrl?.close();
        result.sha1 = encodeHex(await sha1FallbackPromise);
      }

      return result;
    },

    dispose(): void {
      if (finalized) return;
      finalized = true;
      returnOpenSslCtx();
      if (sha1Ctrl) {
        try {
          sha1Ctrl.error(new Error("Hasher disposed"));
        } catch {
          // Already closed/errored
        }
      }
    },
  };
}

export const ONE_SHOT_HASH_MAX_BYTES = 16 * 1024 * 1024;
const DIRECT_FILE_READ_BUFFER_SIZE = 1024 * 1024; // 1 MiB reusable buffer

// Small reusable pair of 1 MiB buffers for double-buffered DMA + FFI hashing
const freeReadBuffers: Uint8Array<ArrayBuffer>[] = [];
const MAX_POOLED_READ_BUFFERS = 8;

function acquireReadBuffer(): Uint8Array<ArrayBuffer> {
  return freeReadBuffers.pop() ??
    new Uint8Array(new ArrayBuffer(DIRECT_FILE_READ_BUFFER_SIZE));
}

function releaseReadBuffer(buf: Uint8Array<ArrayBuffer>): void {
  if (freeReadBuffers.length < MAX_POOLED_READ_BUFFERS) {
    freeReadBuffers.push(buf);
  }
}

/**
 * Hashes a file directly from disk:
 * - When OpenSSL FFI is active (or MD5-only): uses double-buffered 1 MiB pooled reads
 *   to pipeline async OS disk reads concurrently with synchronous hardware SHA-1 / native MD5
 *   (constant 2 MiB memory, zero per-file 16 MiB allocations).
 * - When OpenSSL FFI is unavailable and SHA-1 is requested:
 *   - `<= 16 MiB`: single `Deno.readFile` + hardware WebCrypto (`aws-lc-rs`/ring) 1-shot
 *   - `> 16 MiB`: pull-based `ReadableStream` (natural backpressure, zero buffer-aliasing)
 */
export async function hashFileDirect(
  filePath: string,
  knownSize?: number,
  options: HasherOptions = { sha1: true, md5: true },
  onBytesRead?: (bytesDelta: number, totalRead: number) => void,
): Promise<Checksums> {
  const needSha1 = options.sha1 ?? true;
  const needMd5 = options.md5 ?? true;
  const size = knownSize ?? (await Deno.stat(filePath)).size;

  const hasSyncSha1 = !needSha1 || Boolean(getOpenSslSha1());

  // Small files without FFI: WebCrypto 1-shot uses hardware SHA-NI/ARMv8 sha1
  if (!hasSyncSha1 && size <= ONE_SHOT_HASH_MAX_BYTES) {
    const bytes = await Deno.readFile(filePath);
    onBytesRead?.(bytes.byteLength, bytes.byteLength);
    return await hashBuffer(bytes, options);
  }

  // Tiny files (<= 1 MiB) with FFI/MD5: single readFile avoids double-buffer overhead
  if (hasSyncSha1 && size <= DIRECT_FILE_READ_BUFFER_SIZE) {
    const bytes = await Deno.readFile(filePath);
    onBytesRead?.(bytes.byteLength, bytes.byteLength);
    return await hashBuffer(bytes, options);
  }

  const file = await Deno.open(filePath, { read: true });

  // Non-FFI SHA-1 on > 16 MiB files: pull-based stream gives natural backpressure & ping-pong pooled buffers
  if (!hasSyncSha1) {
    const md5Hasher = needMd5 ? createHash("md5") : undefined;
    let totalRead = 0;
    const bufA = acquireReadBuffer();
    const bufB = acquireReadBuffer();
    let toggle = false;
    const pullStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const chunkBuf = toggle ? bufB : bufA;
        toggle = !toggle;
        const n = await file.read(chunkBuf);
        if (n === null) {
          controller.close();
          return;
        }
        const slice = n === chunkBuf.byteLength
          ? chunkBuf
          : chunkBuf.subarray(0, n);
        if (md5Hasher) md5Hasher.update(slice);
        totalRead += n;
        onBytesRead?.(n, totalRead);
        controller.enqueue(slice);
      },
    });
    try {
      const shaBuf = await stdCrypto.subtle.digest(
        "SHA-1",
        pullStream as unknown as AsyncIterable<BufferSource>,
      );
      const res: Checksums = { sha1: encodeHex(shaBuf) };
      if (md5Hasher) res.md5 = md5Hasher.digest("hex");
      return res;
    } finally {
      releaseReadBuffer(bufA);
      releaseReadBuffer(bufB);
      try {
        file.close();
      } catch {
        // ignore
      }
    }
  }

  // Hardware FFI SHA-1 / synchronous MD5: double-buffered 1 MiB read loop (DMA overlaps CPU hashing)
  const hasher = createStreamHasher(options);
  let bufA = acquireReadBuffer();
  let bufB = acquireReadBuffer();
  let totalRead = 0;
  let inFlightRead: Promise<number | null> | undefined;
  try {
    let pendingRead = file.read(bufA);
    inFlightRead = pendingRead;
    while (true) {
      const n = await pendingRead;
      inFlightRead = undefined;
      if (n === null) break;
      // Kick off the next 1 MiB OS read into bufB BEFORE hashing bufA synchronously
      const nextRead = file.read(bufB);
      inFlightRead = nextRead;
      if (n > 0) {
        hasher.update(bufA.subarray(0, n));
        totalRead += n;
        onBytesRead?.(n, totalRead);
      }
      const swap = bufA;
      bufA = bufB;
      bufB = swap;
      pendingRead = nextRead;
    }
    return await hasher.digest();
  } finally {
    // Wait for any in-flight OS read into bufB/bufA to settle before closing the file or returning buffers to the pool
    if (inFlightRead) {
      await inFlightRead.catch(() => {});
    }
    hasher.dispose();
    releaseReadBuffer(bufA);
    releaseReadBuffer(bufB);
    try {
      file.close();
    } catch {
      // ignore
    }
  }
}
