import { assertEquals } from "@std/assert";
import {
  compileBundleRules,
  compileItemFilters,
  createExcludeMatcher,
  detectAudioFormat,
  detectVideoQuality,
  expandFormatPreferences,
  formatHumanFilename,
  getExtension,
  getVideoQualityScore,
  isMigratedPlatformKey,
  matchesFilter,
  normalizeBundleKey,
  normalizeFormat,
  parseBundleKeys,
  parseCookieExpiry,
  parseCookieInput,
  parseDateOption,
  parseDurationMs,
  parseSize,
  replaceFileExtension,
  resolveOutputTemplate,
  safeDecodeURIComponent,
  sanitizeFilename,
  stripAnsi,
  stripFileExtension,
} from "../../utils/generic.ts";

Deno.test("sanitizeFilename - strips illegal, control, and reserved characters", () => {
  assertEquals(sanitizeFilename("normal_file.epub"), "normal_file.epub");
  assertEquals(
    sanitizeFilename('bad:file*name?"<>|\\/test.pdf'),
    "badfilenametest.pdf",
  );
  assertEquals(sanitizeFilename("trailing.dots... "), "trailing.dots");
  assertEquals(sanitizeFilename("CON"), "");
  assertEquals(sanitizeFilename(".."), "");
  // Truncates >255 UTF-8 bytes safely
  const longName = "a".repeat(300);
  assertEquals(sanitizeFilename(longName).length, 255);
});

Deno.test("normalizeFormat - handles special format aliases", () => {
  assertEquals(normalizeFormat(".cbz"), "cbz");
  assertEquals(normalizeFormat(".cbr"), "cbr");
  assertEquals(normalizeFormat("cbz"), "cbz");
  assertEquals(normalizeFormat("CBZ"), "cbz");
  assertEquals(normalizeFormat("CBR"), "cbr");
  assertEquals(
    expandFormatPreferences(["cb?", "epub", "pdf"]),
    ["cbz", "cbr", "cb7", "cbt", "cba", "epub", "pdf"],
  );
  assertEquals(
    detectAudioFormat("ZIP", "kizumonogatari_audiobook-flac.zip"),
    "flac",
  );
  assertEquals(
    detectAudioFormat("Bound (MP3)", "Bound.zip"),
    "mp3",
  );
  assertEquals(detectAudioFormat("ZIP", "bastion_ost.zip"), undefined);
  assertEquals(detectVideoQuality("MP4 DougStanhope1080.mp4"), "1080p");
  assertEquals(detectVideoQuality("720p Louis-720_1377554337.zip"), "720p");
  assertEquals(normalizeFormat("PDF (HQ)"), "pdf_hd");
  assertEquals(normalizeFormat("pdf (hd)"), "pdf_hd");
  assertEquals(normalizeFormat("PDF (HD)"), "pdf_hd");
  assertEquals(normalizeFormat("Download"), "pdf");
  assertEquals(normalizeFormat("download"), "pdf");
  assertEquals(normalizeFormat("EPUB"), "epub");
  assertEquals(normalizeFormat("mobi"), "mobi");
  assertEquals(normalizeFormat("custom_format"), "custom_format");
});

Deno.test("getExtension - returns proper file extension", () => {
  assertEquals(getExtension("pdf_hd"), ".hd.pdf");
  assertEquals(getExtension("epub"), ".epub");
  assertEquals(getExtension("cbz"), ".cbz");
  assertEquals(getExtension("mobi"), ".mobi");
  assertEquals(getExtension("pdf"), ".pdf");
});

Deno.test("parseSize - parses human-readable byte sizes", () => {
  assertEquals(parseSize(undefined), undefined);
  assertEquals(parseSize("invalid"), undefined);
  assertEquals(parseSize("100"), 100);
  assertEquals(parseSize("500KB"), 500_000);
  assertEquals(parseSize("1.5 MB"), 1_500_000);
  assertEquals(parseSize("2GB"), 2_000_000_000);
  assertEquals(parseSize("1GiB"), 1024 ** 3);
});

Deno.test("matchesFilter - matches substring and regex case-insensitively", () => {
  assertEquals(matchesFilter(undefined, "Anything"), true);
  assertEquals(
    matchesFilter("warhammer", "Humble Book Bundle: Warhammer 40K"),
    true,
  );
  assertEquals(matchesFilter("^O'Reilly", "O'Reilly Python Bundle"), true);
  assertEquals(matchesFilter("nonexistent", "Book A", "Bundle B"), false);
});

Deno.test("createExcludeMatcher - excludes matching substring or regex", () => {
  const noExclude = createExcludeMatcher(undefined);
  assertEquals(noExclude("Anything"), false);

  const excludeSampler = createExcludeMatcher("sample|ost");
  assertEquals(excludeSampler("Book Sample Chapter"), true);
  assertEquals(excludeSampler("Game OST"), true);
  assertEquals(excludeSampler("Main Book"), false);
});

Deno.test("parseDateOption - parses date-only and ISO dates with start/end of day", () => {
  assertEquals(parseDateOption(undefined), undefined);
  assertEquals(parseDateOption("not-a-date"), undefined);

  const start = parseDateOption("2025-05-01", false);
  assertEquals(start?.toISOString(), "2025-05-01T00:00:00.000Z");

  const end = parseDateOption("2025-05-01", true);
  assertEquals(end?.toISOString(), "2025-05-01T23:59:59.999Z");
});

Deno.test("stripAnsi - removes ANSI color escape codes", () => {
  assertEquals(
    stripAnsi("\x1b[32m10\x1b[39m checksums loaded"),
    "10 checksums loaded",
  );
});

Deno.test("resolveOutputTemplate - expands placeholders and appends extension when missing", () => {
  const res = resolveOutputTemplate(
    "/tmp/dl",
    "{publisher}/{year}/{bundle}/{product}.{ext}",
    {
      bundle: "Python Bundle",
      publisher: "No Starch Press",
      product: "Automate the Boring Stuff",
      format: "epub",
      ext: ".epub",
      year: "2025",
      filename: "automate.epub",
    },
  );
  assertEquals(res.downloadPath, "/tmp/dl/No Starch Press/2025/Python Bundle");
  assertEquals(res.fileName, "Automate the Boring Stuff.epub");
  assertEquals(
    res.filePath,
    "/tmp/dl/No Starch Press/2025/Python Bundle/Automate the Boring Stuff.epub",
  );
});

Deno.test("resolveOutputTemplate - supports month, day, date, gamekey, and platform tokens", () => {
  const res = resolveOutputTemplate(
    "/tmp/dl",
    "{year}/{month}/{day}/{date}/{platform}/{gamekey}/{filename}",
    {
      bundle: "Test Bundle",
      publisher: "Pub",
      product: "Prod",
      format: "EPUB",
      ext: "epub",
      year: "2026",
      month: "03",
      day: "09",
      date: "2026-03-09",
      gamekey: "gk_123",
      platform: "ebook",
      filename: "book.epub",
    },
  );
  assertEquals(res.downloadPath, "/tmp/dl/2026/03/09/2026-03-09/ebook/gk_123");
  assertEquals(res.fileName, "book.epub");
});

Deno.test("stripFileExtension & replaceFileExtension - handles compound and torrent extensions", () => {
  assertEquals(stripFileExtension("/dl/Infidel.hd.pdf"), "/dl/Infidel");
  assertEquals(stripFileExtension("/dl/game.tar.gz"), "/dl/game");
  assertEquals(stripFileExtension("/dl/dune.epub.torrent"), "/dl/dune");
  assertEquals(
    replaceFileExtension("/dl/Infidel.hd.pdf", ".opf"),
    "/dl/Infidel.opf",
  );
  assertEquals(replaceFileExtension("/dl/game.tar.gz", "jpg"), "/dl/game.jpg");
});

Deno.test("normalizeBundleKey & parseBundleKeys - extracts gamekeys from raw strings and Humble URLs", () => {
  assertEquals(
    normalizeBundleKey(
      "https://www.humblebundle.com/downloads?key=aBcDeFgHiJkLmNoP",
    ),
    "aBcDeFgHiJkLmNoP",
  );
  assertEquals(normalizeBundleKey("  rawKey123  "), "rawKey123");

  const parsed = parseBundleKeys([
    "https://www.humblebundle.com/downloads?key=KeyOne",
    "KeyTwo, KeyThree",
  ]);
  assertEquals([...(parsed ?? [])], ["keyone", "keytwo", "keythree"]);
});

Deno.test("detectVideoQuality, parseCookieInput & resolveOutputTemplate - edge cases", () => {
  assertEquals(detectVideoQuality("Course_4k_Part1.mp4"), "2160p");
  assertEquals(detectVideoQuality("video_hd.mp4"), "hd");

  const netscapeCookies = [
    ".not-humblebundle.com\tTRUE\t/\tTRUE\t0\tevil\t1",
    ".humblebundle.com\tTRUE\t/\tTRUE\t0\t_simpleauth_sess\tabc123",
  ].join("\n");
  assertEquals(parseCookieInput(netscapeCookies), "_simpleauth_sess=abc123");

  const emptyTpl = resolveOutputTemplate("/tmp/dl", "{filename}", {
    bundle: "B",
    publisher: "P",
    product: "Prod",
    format: "EPUB",
    ext: "epub",
    year: "2026",
    filename: "CON",
  });
  assertEquals(emptyTpl.fileName, "file.epub");

  const longBase = "a".repeat(260);
  const longTpl = resolveOutputTemplate("/tmp/dl", "{filename}", {
    bundle: "B",
    publisher: "P",
    product: "Prod",
    format: "EPUB",
    ext: "epub",
    year: "2026",
    filename: `${longBase}.epub`,
  });
  assertEquals(longTpl.fileName.endsWith(".epub"), true);
  assertEquals(new TextEncoder().encode(longTpl.fileName).length <= 255, true);

  const longHuman = formatHumanFilename("x".repeat(260), ".epub", " (HD)");
  assertEquals(longHuman.endsWith(" (HD).epub"), true);
  assertEquals(new TextEncoder().encode(longHuman).length <= 255, true);

  const expiredNetscape = [
    "# Netscape HTTP Cookie File",
    ".humblebundle.com\tTRUE\t/\tTRUE\t1000\t_simpleauth_sess\texpired",
  ].join("\n");
  assertEquals(parseCookieInput(expiredNetscape), "");
  assertEquals(
    safeDecodeURIComponent("100%real%20book.epub"),
    "100%real%20book.epub",
  );
  assertEquals(sanitizeFilename("con "), "");
  assertEquals(sanitizeFilename(".. "), "");
  assertEquals(detectAudioFormat("Binding of Isaac", "isaac.zip"), undefined);
  assertEquals(detectAudioFormat("Album", "Magnum_Opus_MP3.zip"), "mp3");
  assertEquals(normalizeBundleKey("humblebundle.com/downloads?key=ABC"), "ABC");
  assertEquals(
    getVideoQualityScore(undefined, "1080p", "vid_1080.mp4") >
      getVideoQualityScore(500_000_000, "720p", "vid_720.mp4"),
    true,
  );
  // Base64 padding `==` must still wrap as `_simpleauth_sess`
  assertEquals(
    parseCookieInput("eyJ1c2VyX2lkIjoxfQ=="),
    '_simpleauth_sess="eyJ1c2VyX2lkIjoxfQ==";',
  );
  // Invalid calendar date must not silently roll over
  assertEquals(parseDateOption("2025-02-31"), undefined);
  assertEquals(
    isMigratedPlatformKey("group/11111111-2222-3333-4444-555555555555"),
    true,
  );
  // Cookie expiry parsing
  const futureSec = Math.floor(Date.now() / 1000) + 7200;
  const expiry = parseCookieExpiry(
    `.humblebundle.com\tTRUE\t/\tTRUE\t${futureSec}\tory_session_abc\tval\n`,
  );
  assertEquals(expiry.hasExpiredAuthCookie, false);
  assertEquals(expiry.earliestAuthExpiresAt?.getTime(), futureSec * 1000);
  // >255-byte outputTemplate filename preserves extension instead of chopping to .ep.epub
  const cjkTitle = "本".repeat(90); // 270 UTF-8 bytes
  const tpl = resolveOutputTemplate("/tmp/dl", "{product}{ext}", {
    bundle: "B",
    product: cjkTitle,
    format: "epub",
    ext: ".epub",
    year: "2026",
    filename: "book.epub",
  });
  assertEquals(tpl.fileName.endsWith(".epub"), true);
  assertEquals(tpl.fileName.endsWith(".ep.epub"), false);
  assertEquals(new TextEncoder().encode(tpl.fileName).length <= 255, true);

  // Bare legacy _simpleauth_sess token with single `=` before `|` must wrap as _simpleauth_sess
  assertEquals(
    parseCookieInput("eyJ1c2VyX2lkIjoxfQ=|1700000000|deadbeef"),
    '_simpleauth_sess="eyJ1c2VyX2lkIjoxfQ=|1700000000|deadbeef";',
  );

  // Huge/microsecond timestamp in cookies.txt must not produce Invalid Date
  const hugeExpiry = parseCookieExpiry(
    `.humblebundle.com\tTRUE\t/\tTRUE\t99999999999999\tory_session_abc\tval\n`,
  );
  assertEquals(hugeExpiry.earliestAuthExpiresAt, undefined);

  // PDF (HD) with {filename} must not produce double .pdf.hd.pdf
  const pdfHdTpl = resolveOutputTemplate("/tmp/dl", "{bundle}/{filename}", {
    bundle: "Comics",
    product: "Infidel",
    format: "pdf_hd",
    ext: ".hd.pdf",
    year: "2026",
    filename: "infidel_hd.pdf",
  });
  assertEquals(pdfHdTpl.fileName, "infidel_hd.hd.pdf");

  // retryFailed must mark hasSubsetFilter=true so clean() never deletes the library
  assertEquals(
    compileItemFilters({ retryFailed: true }).hasSubsetFilter,
    true,
  );

  // Audio false-positive guard (`Malac.zip` must not match `alac`)
  assertEquals(detectAudioFormat("ZIP", "Malac.zip"), undefined);
  assertEquals(detectAudioFormat("MP3", "album_flac_remaster.zip"), "mp3");

  // parseSize overflow returns undefined instead of Infinity
  assertEquals(
    parseSize(
      "9999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999TB",
    ),
    undefined,
  );
});

Deno.test("parseDurationMs - parses single and compound durations and rejects invalid values", () => {
  assertEquals(parseDurationMs("30s"), 30_000);
  assertEquals(parseDurationMs("15m"), 900_000);
  assertEquals(parseDurationMs("6h"), 21_600_000);
  assertEquals(parseDurationMs("1d"), 86_400_000);
  assertEquals(parseDurationMs("1w"), 604_800_000);
  assertEquals(parseDurationMs("1h30m"), 5_400_000);
  assertEquals(parseDurationMs("2d 12h"), 216_000_000);
  assertEquals(parseDurationMs("1.5h"), 5_400_000);
  assertEquals(parseDurationMs("0m"), undefined);
  assertEquals(parseDurationMs(""), undefined);
  assertEquals(parseDurationMs("abc"), undefined);
  assertEquals(parseDurationMs("6h extra"), undefined);
});

Deno.test("compileBundleRules - returns first matching rule against bundle, publisher, or subproduct", () => {
  const resolveRule = compileBundleRules([
    { match: "image comics|dark horse", format: ["cbz"], comicInfo: true },
    { match: "o'reilly", format: ["epub", "pdf"], opf: true },
  ]);

  assertEquals(
    resolveRule("Spawn Collection", "Image Comics", "Spawn Vol. 1")?.format,
    ["cbz"],
  );
  assertEquals(
    resolveRule("O'Reilly Security Bundle", "O'Reilly Media", "Zero Trust")
      ?.opf,
    true,
  );
  assertEquals(resolveRule("Random Bundle", "Other Pub", "Book"), undefined);
});
