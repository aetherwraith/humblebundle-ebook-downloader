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

const OPENSSL_SYMBOLS = {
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

type OpenSslLib = Deno.DynamicLibrary<typeof OPENSSL_SYMBOLS>;

interface OpenSslSha1State {
  lib: OpenSslLib;
  sha1Md: Deno.PointerValue;
  libName: string;
}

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
  return [];
}

function getOpenSslSha1(): OpenSslSha1State | null {
  if (openSslProbeDone) return openSslState;
  openSslProbeDone = true;

  // Never prompt interactively if `--allow-ffi` was not already granted
  if (!hasGrantedFfiPermission() || typeof Deno.dlopen !== "function") {
    return null;
  }

  for (const candidate of getOpenSslLibCandidates()) {
    try {
      const lib = Deno.dlopen(candidate, OPENSSL_SYMBOLS);
      const sha1Md = lib.symbols.EVP_sha1();
      if (!sha1Md) {
        lib.close();
        continue;
      }
      // Smoke-test one init/free cycle so broken stubs never get used
      const testCtx = lib.symbols.EVP_MD_CTX_new();
      if (!testCtx) {
        lib.close();
        continue;
      }
      const ok = lib.symbols.EVP_DigestInit_ex(testCtx, sha1Md, null);
      lib.symbols.EVP_MD_CTX_free(testCtx);
      if (ok !== 1) {
        lib.close();
        continue;
      }
      openSslState = { lib, sha1Md, libName: candidate };
      return openSslState;
    } catch {
      // Try next library name
    }
  }
  return null;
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
 * - SHA-1 uses hardware-accelerated OpenSSL FFI (if granted) or native WebCrypto (`aws-lc-rs`/ring)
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
      const ctx = ossl.lib.symbols.EVP_MD_CTX_new();
      if (ctx) {
        try {
          if (
            ossl.lib.symbols.EVP_DigestInit_ex(ctx, ossl.sha1Md, null) === 1
          ) {
            if (bytes.byteLength > 0) {
              ossl.lib.symbols.EVP_DigestUpdate(
                ctx,
                bytes as Uint8Array<ArrayBuffer>,
                BigInt(bytes.byteLength),
              );
            }
            const out = new Uint8Array(20);
            if (ossl.lib.symbols.EVP_DigestFinal_ex(ctx, out, null) === 1) {
              result.sha1 = encodeHex(out);
            }
          }
        } finally {
          ossl.lib.symbols.EVP_MD_CTX_free(ctx);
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
 * - SHA-1 uses hardware-accelerated OpenSSL `EVP_sha1` FFI when `--allow-ffi` & `libcrypto` are available
 *   (ARMv8 `sha1` / x86 `SHA-NI`), transparently falling back to `@std/crypto` WASM otherwise.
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
      const ctx = candidate.lib.symbols.EVP_MD_CTX_new();
      if (
        ctx &&
        candidate.lib.symbols.EVP_DigestInit_ex(ctx, candidate.sha1Md, null) ===
          1
      ) {
        ossl = candidate;
        osslCtx = ctx;
      } else if (ctx) {
        candidate.lib.symbols.EVP_MD_CTX_free(ctx);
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

  const freeOpenSslCtx = () => {
    if (ossl && osslCtx) {
      ctxFinalizer.unregister(token);
      ossl.lib.symbols.EVP_MD_CTX_free(osslCtx);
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
        sha1Ctrl.enqueue(chunk);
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
          const out = new Uint8Array(20);
          if (ossl.lib.symbols.EVP_DigestFinal_ex(osslCtx, out, null) !== 1) {
            throw new Error("OpenSSL EVP_DigestFinal_ex failed");
          }
          result.sha1 = encodeHex(out);
        } finally {
          freeOpenSslCtx();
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
      freeOpenSslCtx();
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

/**
 * Hashes a file directly from disk using:
 * - Single `Deno.readFile` + `hashBuffer` for files <= 16 MiB
 * - Reusable 1 MiB `file.read()` loop + `createStreamHasher` for larger files
 *   (avoids 16 KiB `FsFile.readable` / Web Stream chunking overhead).
 */
export async function hashFileDirect(
  filePath: string,
  knownSize?: number,
  options: HasherOptions = { sha1: true, md5: true },
  onBytesRead?: (bytesDelta: number, totalRead: number) => void,
): Promise<Checksums> {
  const size = knownSize ?? (await Deno.stat(filePath)).size;
  if (size <= ONE_SHOT_HASH_MAX_BYTES) {
    const bytes = await Deno.readFile(filePath);
    onBytesRead?.(bytes.byteLength, bytes.byteLength);
    return await hashBuffer(bytes, options);
  }

  const file = await Deno.open(filePath, { read: true });
  const hasher = createStreamHasher(options);
  const buf = new Uint8Array(DIRECT_FILE_READ_BUFFER_SIZE);
  let totalRead = 0;
  try {
    while (true) {
      const n = await file.read(buf);
      if (n === null) break;
      if (n > 0) {
        hasher.update(buf.subarray(0, n));
        totalRead += n;
        onBytesRead?.(n, totalRead);
      }
    }
    return await hasher.digest();
  } finally {
    hasher.dispose();
    try {
      file.close();
    } catch {
      // ignore
    }
  }
}
