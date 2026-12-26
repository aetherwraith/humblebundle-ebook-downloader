/**
 * Pure React Flight (Next.js App Router RSC & Server Action) stream parser and
 * reference resolver. Zero network or CLI dependencies.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Tracks row IDs parsed from literal `T<hexLen>,<utf8Bytes>` text chunks so
// `resolveFlightRefs` never interprets literal text starting with `$` as a Flight ref.
const rawTextRowIdsByMap = new WeakMap<Map<string, unknown>, Set<string>>();

// React 19 / Next.js Flight length-prefixed binary/text row tags: `<id>:<tag><hexLen>,<rawBytes>`
const LENGTH_PREFIXED_TAGS = new Set([
  0x54, // 'T' UTF-8 text
  0x41, // 'A' ArrayBuffer
  0x4f, // 'O' Int8Array
  0x62, // 'b' Uint8Array
  0x55, // 'U' Uint8ClampedArray
  0x53, // 'S' Int16Array
  0x73, // 's' Uint16Array
  0x4c, // 'L' Int32Array
  0x6c, // 'l' Uint32Array
  0x47, // 'G' Float32Array
  0x67, // 'g' Float64Array
  0x4d, // 'M' BigInt64Array
  0x6d, // 'm' BigUint64Array
  0x56, // 'V' DataView
]);

/**
 * Encodes each `/`-separated path segment per RFC 3986 (matching Humble's Next.js client lookup key).
 */
export function encodeRfc3986Path(relUrl: string): string {
  return relUrl
    .split("/")
    .map((seg) =>
      encodeURIComponent(seg).replace(
        /[!'()*]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
      )
    )
    .join("/");
}

/**
 * Extracts concatenated React Flight (`self.__next_f.push([1, "..."])`) bytes from a Next.js HTML document.
 */
export function extractFlightBytesFromHtml(html: string): Uint8Array {
  const chunks: string[] = [];
  const re = /self\.__next_f\.push\(\[\s*1\s*,\s*("(?:\\.|[^"\\])*")\s*\]\)/g;
  for (const m of html.matchAll(re)) {
    try {
      chunks.push(JSON.parse(m[1]));
    } catch {
      // Ignore malformed script fragment
    }
  }
  return textEncoder.encode(chunks.join(""));
}

/**
 * Byte-accurate React Flight (Next.js RSC / Server Action response) stream parser.
 * Supports raw length-prefixed UTF-8 text/binary chunks (`<id>:T<hexLen>,<bytes>`, etc.)
 * and JSON rows (`<id>:<json>\n`).
 */
export function parseRscStream(bytes: Uint8Array): Map<string, unknown> {
  const rows = new Map<string, unknown>();
  const rawTextIds = new Set<string>();
  rawTextRowIdsByMap.set(rows, rawTextIds);

  let pos = 0;
  const len = bytes.length;

  while (pos < len) {
    let colon = pos;
    while (colon < len && bytes[colon] !== 0x3a && bytes[colon] !== 0x0a) {
      colon++;
    }
    if (colon >= len) break;
    if (bytes[colon] === 0x0a) {
      pos = colon + 1;
      continue;
    }
    const id = textDecoder.decode(bytes.subarray(pos, colon)).trim();
    pos = colon + 1;
    if (pos >= len) break;

    const tagByte = bytes[pos];
    if (LENGTH_PREFIXED_TAGS.has(tagByte)) {
      let comma = pos + 1;
      while (comma < len && bytes[comma] !== 0x2c && comma - pos < 16) {
        comma++;
      }
      if (comma < len && bytes[comma] === 0x2c) {
        const hexStr = textDecoder.decode(bytes.subarray(pos + 1, comma));
        if (/^[0-9a-f]+$/i.test(hexStr)) {
          const byteLen = parseInt(hexStr, 16);
          if (!isNaN(byteLen) && byteLen >= 0) {
            const start = comma + 1;
            const end = Math.min(len, start + byteLen);
            if (tagByte === 0x54 /* 'T' */) {
              rows.set(id, textDecoder.decode(bytes.subarray(start, end)));
              rawTextIds.add(id);
            } else {
              rows.set(id, bytes.slice(start, end));
            }
            pos = end;
            continue;
          }
        }
      }
    }

    let nl = pos;
    while (nl < len && bytes[nl] !== 0x0a) nl++;
    const rawVal = textDecoder
      .decode(bytes.subarray(pos, nl))
      .replace(/\r$/, "");
    pos = nl + 1;

    const fc = rawVal[0];
    if (
      fc === "[" ||
      fc === "{" ||
      fc === '"' ||
      rawVal === "true" ||
      rawVal === "false" ||
      rawVal === "null" ||
      /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(rawVal)
    ) {
      try {
        rows.set(id, JSON.parse(rawVal));
      } catch {
        rows.set(id, rawVal);
      }
    } else {
      rows.set(id, rawVal);
    }
  }

  return rows;
}

/**
 * Resolves `$` Flight row references (`$undefined`, `$Lxx`, `$@xx`, `$xx`) within a parsed RSC value,
 * preserving literal `T` text chunks verbatim even if they begin with `$`.
 */
export function resolveFlightRefs(
  val: unknown,
  rows: Map<string, unknown>,
  depth = 0,
  memo = new Map<string, unknown>(),
  visiting = new Set<string>(),
  state: { impure: boolean } = { impure: false },
): unknown {
  if (depth > 16) {
    state.impure = true;
    return val;
  }
  if (typeof val === "string") {
    if (val === "$undefined") return undefined;
    if (val.startsWith("$$")) return val.slice(1);
    if (val.startsWith("$D") && val.length > 2) return val.slice(2);
    if (val.startsWith("$")) {
      const refId = val.slice(1).replace(/^[L@]/, "");
      if (memo.has(refId)) return memo.get(refId);
      if (visiting.has(refId)) {
        state.impure = true;
        return undefined;
      }
      if (rows.has(refId)) {
        const rawRef = rows.get(refId);
        // Raw `T` text chunks are literal strings (e.g. "$5 off") — never re-interpret as Flight refs
        if (rawTextRowIdsByMap.get(rows)?.has(refId)) {
          return rawRef;
        }
        visiting.add(refId);
        const childState = { impure: false };
        try {
          const resolved = resolveFlightRefs(
            rawRef,
            rows,
            depth + 1,
            memo,
            visiting,
            childState,
          );
          if (childState.impure) {
            state.impure = true;
          } else if (depth < 12) {
            memo.set(refId, resolved);
          }
          return resolved;
        } finally {
          visiting.delete(refId);
        }
      }
    }
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((v) =>
      resolveFlightRefs(v, rows, depth + 1, memo, visiting, state)
    );
  }
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = resolveFlightRefs(v, rows, depth + 1, memo, visiting, state);
    }
    return out;
  }
  return val;
}

/**
 * Recursively searches a parsed RSC tree for an object containing all `requiredKeys`.
 */
export function findObjectWithKeys(
  obj: unknown,
  requiredKeys: string[],
  depth = 0,
): Record<string, unknown> | undefined {
  if (!obj || typeof obj !== "object" || depth > 14) return undefined;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = findObjectWithKeys(item, requiredKeys, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  const rec = obj as Record<string, unknown>;
  if (requiredKeys.every((k) => k in rec)) return rec;
  for (const val of Object.values(rec)) {
    const found = findObjectWithKeys(val, requiredKeys, depth + 1);
    if (found) return found;
  }
  return undefined;
}
