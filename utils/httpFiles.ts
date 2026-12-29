import { isAbsolute } from "@std/path";
import { extractEmbeddedCoverFromArchive } from "./embeddedMetadata.ts";
import { getMimeTypeForFile } from "./opdsFeed.ts";
import { extractZipImagePage } from "./zipReader.ts";
import { DownloadInfo } from "../types/general.ts";

const RANGE_STREAM_CHUNK = 64 * 1024;
const MAX_EXTRACTED_COVER_CACHE = 128;

export function parseHttpByteRange(
  rangeHeader: string,
  fileSize: number,
): { start: number; end: number } | "unsatisfiable" | "invalid" {
  const trimmed = rangeHeader.trim();
  if (!/^bytes=/i.test(trimmed)) return "invalid";
  const spec = trimmed.slice(6).trim();
  if (spec.includes(",")) return "invalid";

  const suffixMatch = /^-(\d+)$/.exec(spec);
  if (suffixMatch) {
    const suffixLen = Number(suffixMatch[1]);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0 || fileSize <= 0) {
      return "unsatisfiable";
    }
    const start = Math.max(0, fileSize - suffixLen);
    return { start, end: fileSize - 1 };
  }

  const stdMatch = /^(\d+)-(\d*)$/.exec(spec);
  if (!stdMatch) return "invalid";
  const start = Number(stdMatch[1]);
  const end = stdMatch[2]
    ? Math.min(Number(stdMatch[2]), fileSize - 1)
    : fileSize - 1;
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= fileSize ||
    start > end
  ) {
    return "unsatisfiable";
  }
  return { start, end };
}

/**
 * Streams a `[start, end]` byte slice from an open file in constant 64 KiB memory
 * (prevents OOM on multi-GB video/comic Range requests on memory-constrained ARM servers).
 */
export function createBoundedFileRangeStream(
  file: Deno.FsFile,
  start: number,
  length: number,
): ReadableStream<Uint8Array> {
  let remaining = length;
  let initialized = false;
  let closed = false;

  const closeFile = () => {
    if (!closed) {
      closed = true;
      try {
        file.close();
      } catch {
        // ignore
      }
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!initialized) {
          await file.seek(start, Deno.SeekMode.Start);
          initialized = true;
        }
        if (remaining <= 0) {
          closeFile();
          controller.close();
          return;
        }
        const toRead = Math.min(remaining, RANGE_STREAM_CHUNK);
        const buf = new Uint8Array(toRead);
        const n = await file.read(buf);
        if (n === null || n === 0) {
          closeFile();
          controller.close();
          return;
        }
        remaining -= n;
        controller.enqueue(n === toRead ? buf : buf.subarray(0, n));
        if (remaining <= 0) {
          closeFile();
          controller.close();
        }
      } catch (err) {
        closeFile();
        controller.error(err);
      }
    },
    cancel() {
      closeFile();
    },
  });
}

/**
 * Serves a strictly allowlisted local file under `/files/...` with `HEAD`, `ETag`/`304`,
 * streaming `Range`/`206`/`416`, and safe error handling if a file disappears mid-request.
 */
export async function handleStaticFileRequest(
  req: Request,
  relEncoded: string,
  allowedFiles: ReadonlyMap<string, string>,
  isHead: boolean,
): Promise<Response> {
  let relDecoded: string;
  try {
    relDecoded = relEncoded
      .split("/")
      .map((seg) => decodeURIComponent(seg))
      .join("/");
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  const normalizedRel = relDecoded.replaceAll("\\", "/");
  if (
    !normalizedRel ||
    normalizedRel.includes("..") ||
    isAbsolute(normalizedRel)
  ) {
    return new Response("Forbidden", { status: 403 });
  }
  const targetPath = allowedFiles.get(normalizedRel);
  if (!targetPath) {
    return new Response("Forbidden", { status: 403 });
  }

  let st: Deno.FileInfo;
  try {
    st = await Deno.lstat(targetPath);
    if (!st.isFile) return new Response("Not Found", { status: 404 });
  } catch {
    return new Response("Not Found", { status: 404 });
  }

  const mime = getMimeTypeForFile(targetPath);
  const mtimeMs = st.mtime?.getTime() ?? 0;
  const etag = `W/"${st.size}-${mtimeMs}"`;
  const lastModified = st.mtime ? st.mtime.toUTCString() : undefined;
  const baseHeaders: Record<string, string> = {
    "content-type": mime,
    "accept-ranges": "bytes",
    etag,
    ...(lastModified ? { "last-modified": lastModified } : {}),
    "cache-control": mime.startsWith("image/")
      ? "public, max-age=86400"
      : "private, max-age=60",
  };

  const ifNoneMatch = req.headers.get("if-none-match");
  if (ifNoneMatch && ifNoneMatch.trim() === etag) {
    return new Response(null, { status: 304, headers: baseHeaders });
  }

  const rangeHeader = req.headers.get("range");
  if (rangeHeader) {
    const parsedRange = parseHttpByteRange(rangeHeader, st.size);
    if (parsedRange === "unsatisfiable") {
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: {
          ...baseHeaders,
          "content-range": `bytes */${st.size}`,
        },
      });
    }
    if (parsedRange !== "invalid") {
      const { start, end } = parsedRange;
      const len = end - start + 1;
      const headers = {
        ...baseHeaders,
        "content-length": String(len),
        "content-range": `bytes ${start}-${end}/${st.size}`,
      };
      if (isHead) {
        return new Response(null, { status: 206, headers });
      }
      try {
        const f = await Deno.open(targetPath, { read: true });
        const stream = createBoundedFileRangeStream(f, start, len);
        return new Response(stream, { status: 206, headers });
      } catch {
        return new Response("Not Found", { status: 404 });
      }
    }
  }

  const headers = {
    ...baseHeaders,
    "content-length": String(st.size),
  };
  if (isHead) {
    return new Response(null, { status: 200, headers });
  }
  try {
    const file = await Deno.open(targetPath, { read: true });
    return new Response(file.readable, { headers });
  } catch {
    return new Response("Not Found", { status: 404 });
  }
}

/**
 * Serves on-the-fly extracted covers for `.cbz`/`.epub` items keyed by stable content ID
 * (and legacy numeric index for backward compatibility).
 */
export async function handleCoverRequest(
  item: DownloadInfo | undefined,
  coverThumbCache: Map<string, { bytes: Uint8Array; mime: string }>,
  isHead: boolean,
): Promise<Response> {
  if (!item) {
    return new Response("Not Found", { status: 404 });
  }
  const cacheKey = item.filePath;
  const cached = coverThumbCache.get(cacheKey);
  if (cached) {
    return new Response(
      isHead ? null : (cached.bytes as Uint8Array<ArrayBuffer>),
      {
        headers: {
          "content-type": cached.mime,
          "content-length": String(cached.bytes.byteLength),
          "cache-control": "public, max-age=86400",
        },
      },
    );
  }
  const extracted = await extractEmbeddedCoverFromArchive(item.filePath);
  if (!extracted || extracted.bytes.byteLength === 0) {
    return new Response("Not Found", { status: 404 });
  }
  const mime = getMimeTypeForFile(`cover${extracted.ext}`);
  if (coverThumbCache.size >= MAX_EXTRACTED_COVER_CACHE) {
    const oldest = coverThumbCache.keys().next().value;
    if (oldest) coverThumbCache.delete(oldest);
  }
  coverThumbCache.set(cacheKey, { bytes: extracted.bytes, mime });
  return new Response(
    isHead ? null : (extracted.bytes as Uint8Array<ArrayBuffer>),
    {
      headers: {
        "content-type": mime,
        "content-length": String(extracted.bytes.byteLength),
        "cache-control": "public, max-age=86400",
      },
    },
  );
}

/**
 * Serves a single comic page image from a `.cbz` archive for OPDS Page Streaming
 * Extension (PSE 1.1: `/opds/pse/<id>/page/<n>`, 0-indexed) using random-access
 * Central Directory reads with zero full-archive extraction.
 */
export async function handlePsePageRequest(
  item: DownloadInfo | undefined,
  pageIndex: number,
  isHead: boolean,
): Promise<Response> {
  if (!item || !item.filePath.toLowerCase().endsWith(".cbz")) {
    return new Response("Not Found", { status: 404 });
  }
  if (!Number.isInteger(pageIndex) || pageIndex < 0) {
    return new Response("Bad Request", { status: 400 });
  }
  const page = await extractZipImagePage(item.filePath, pageIndex);
  if (!page || page.data.byteLength === 0) {
    return new Response("Not Found", { status: 404 });
  }
  const mime = getMimeTypeForFile(page.fileName);
  return new Response(
    isHead ? null : (page.data as Uint8Array<ArrayBuffer>),
    {
      headers: {
        "content-type": mime,
        "content-length": String(page.data.byteLength),
        "cache-control": "public, max-age=86400",
        "x-pse-total-pages": String(page.totalPages),
      },
    },
  );
}
