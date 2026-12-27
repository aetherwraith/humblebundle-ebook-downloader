import { assertEquals, assertExists } from "@std/assert";
import { join } from "@std/path";
import {
  extractEmbeddedCoverFromArchive,
  readAudioEmbeddedTags,
  readEpubEmbeddedInfo,
  readPdfEmbeddedInfo,
} from "../../utils/embeddedMetadata.ts";
import { crc32 } from "../../utils/zipReader.ts";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir();
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

function buildStoredZip(
  entries: Array<{ name: string; content: Uint8Array }>,
): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const data = entry.content;
    const checksum = crc32(data);

    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);
    localParts.push(lh, data);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += lh.length + data.length;
  }

  const cdSize = cdParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of [...localParts, ...cdParts, eocd]) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

Deno.test("readEpubEmbeddedInfo & extractEmbeddedCoverFromArchive - parses co-authors, ISBN, description, date, language, and cover", async () => {
  await withTempDir(async (dir) => {
    const enc = new TextEncoder();
    const coverPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const epubBytes = buildStoredZip([
      {
        name: "META-INF/container.xml",
        content: enc.encode(
          `<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>`,
        ),
      },
      {
        name: "OEBPS/content.opf",
        content: enc.encode(`<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:creator>Alice Smith</dc:creator>
    <dc:creator>Bob Jones</dc:creator>
    <dc:publisher>Pragmatic Press</dc:publisher>
    <dc:identifier opf:scheme="ISBN">978-1-23456-789-7</dc:identifier>
    <dc:description>&lt;p&gt;Great &amp;amp; thorough guide.&lt;/p&gt;</dc:description>
    <dc:date>2024-09-12T00:00:00Z</dc:date>
    <dc:language>en</dc:language>
    <meta name="cover" content="cover-img"/>
  </metadata>
  <manifest>
    <item id="cover-img" href="images/cover.png" media-type="image/png"/>
  </manifest>
</package>`),
      },
      {
        name: "OEBPS/images/cover.png",
        content: coverPng,
      },
    ]);

    const epubPath = join(dir, "guide.epub");
    await Deno.writeFile(epubPath, epubBytes);

    const info = await readEpubEmbeddedInfo(epubPath);
    assertExists(info);
    assertEquals(info.creator, "Alice Smith, Bob Jones");
    assertEquals(info.creators, ["Alice Smith", "Bob Jones"]);
    assertEquals(info.publisher, "Pragmatic Press");
    assertEquals(info.isbn, "9781234567897");
    assertEquals(info.date, "2024-09-12");
    assertEquals(info.language, "en");
    assertEquals(info.coverEntryPath, "OEBPS/images/cover.png");
    assertEquals(info.coverExt, ".png");

    const extracted = await extractEmbeddedCoverFromArchive(epubPath);
    assertExists(extracted);
    assertEquals(extracted.ext, ".png");
    assertEquals(extracted.bytes, coverPng);
  });
});

Deno.test("readPdfEmbeddedInfo - parses balanced nested parens, CreationDate, and XMP description", async () => {
  await withTempDir(async (dir) => {
    const pdfPath = join(dir, "nested.pdf");
    await Deno.writeTextFile(
      pdfPath,
      `%PDF-1.7
1 0 obj
<< /Author (Jane Doe (Ed.)) /CreationDate (D:20231105120000Z) >>
endobj
<x:xmpmeta><rdf:RDF><rdf:Description>
  <dc:description><rdf:Alt><rdf:li xml:lang="x-default">A deep dive into systems.</rdf:li></rdf:Alt></dc:description>
</rdf:Description></rdf:RDF></x:xmpmeta>
%%EOF
`,
    );

    const info = await readPdfEmbeddedInfo(pdfPath);
    assertExists(info);
    assertEquals(info.author, "Jane Doe (Ed.)");
    assertEquals(info.date, "2023-11-05");
    assertEquals(info.description, "A deep dive into systems.");
  });
});

Deno.test("readAudioEmbeddedTags - parses MP3 ID3v2.3 and FLAC Vorbis comments", async () => {
  await withTempDir(async (dir) => {
    const enc = new TextEncoder();

    // Build minimal MP3 with ID3v2.3 frames (TIT2, TPE1, TALB, TYER, TRCK)
    function makeId3Frame(id: string, text: string): Uint8Array {
      const payload = enc.encode(text);
      const frame = new Uint8Array(10 + 1 + payload.length);
      frame.set(enc.encode(id), 0);
      const dv = new DataView(frame.buffer);
      dv.setUint32(4, 1 + payload.length, false);
      frame[10] = 3; // UTF-8
      frame.set(payload, 11);
      return frame;
    }
    const frames = [
      makeId3Frame("TIT2", "Opening Theme"),
      makeId3Frame("TPE1", "Lena Raine"),
      makeId3Frame("TALB", "Celeste OST"),
      makeId3Frame("TYER", "2018"),
      makeId3Frame("TRCK", "01/21"),
    ];
    const framesLen = frames.reduce((s, f) => s + f.length, 0);
    const mp3 = new Uint8Array(10 + framesLen);
    mp3.set([0x49, 0x44, 0x33, 3, 0, 0], 0);
    mp3[6] = (framesLen >> 21) & 0x7f;
    mp3[7] = (framesLen >> 14) & 0x7f;
    mp3[8] = (framesLen >> 7) & 0x7f;
    mp3[9] = framesLen & 0x7f;
    let pos = 10;
    for (const f of frames) {
      mp3.set(f, pos);
      pos += f.length;
    }
    const mp3Path = join(dir, "theme.mp3");
    await Deno.writeFile(mp3Path, mp3);

    const mp3Tags = await readAudioEmbeddedTags(mp3Path);
    assertExists(mp3Tags);
    assertEquals(mp3Tags.title, "Opening Theme");
    assertEquals(mp3Tags.artist, "Lena Raine");
    assertEquals(mp3Tags.album, "Celeste OST");
    assertEquals(mp3Tags.year, "2018");
    assertEquals(mp3Tags.track, 1);

    // Build minimal FLAC with VORBIS_COMMENT block (type 4, last block)
    const vendor = enc.encode("reference libFLAC");
    const comments = [
      "TITLE=Starlight",
      "ARTIST=Synthwave Artist",
      "ALBUM=Night Drive",
      "DATE=2025-04-01",
      "TRACKNUMBER=3",
    ].map((c) => enc.encode(c));
    const vcLen = 4 + vendor.length + 4 +
      comments.reduce((s, c) => s + 4 + c.length, 0);
    const flac = new Uint8Array(4 + 4 + vcLen);
    flac.set(enc.encode("fLaC"), 0);
    flac[4] = 0x80 | 4; // isLast=1, type=4 (VORBIS_COMMENT)
    flac[5] = (vcLen >> 16) & 0xff;
    flac[6] = (vcLen >> 8) & 0xff;
    flac[7] = vcLen & 0xff;
    const fv = new DataView(flac.buffer, 8);
    let cp = 0;
    fv.setUint32(cp, vendor.length, true);
    cp += 4;
    flac.set(vendor, 8 + cp);
    cp += vendor.length;
    fv.setUint32(cp, comments.length, true);
    cp += 4;
    for (const c of comments) {
      fv.setUint32(cp, c.length, true);
      cp += 4;
      flac.set(c, 8 + cp);
      cp += c.length;
    }
    const flacPath = join(dir, "starlight.flac");
    await Deno.writeFile(flacPath, flac);

    const flacTags = await readAudioEmbeddedTags(flacPath);
    assertExists(flacTags);
    assertEquals(flacTags.title, "Starlight");
    assertEquals(flacTags.artist, "Synthwave Artist");
    assertEquals(flacTags.album, "Night Drive");
    assertEquals(flacTags.year, "2025");
    assertEquals(flacTags.track, 3);
  });
});

Deno.test("embeddedMetadata - seeks past >64 KiB APIC/PICTURE blocks in MP3 and FLAC", async () => {
  await withTempDir(async (dir) => {
    const enc = new TextEncoder();

    // 1. MP3 with 80 KiB APIC frame preceding TIT2 & TPE1
    const bigApicPayload = new Uint8Array(80 * 1024);
    const makeId3v23Frame = (id: string, payload: Uint8Array) => {
      const out = new Uint8Array(10 + payload.length);
      out.set(enc.encode(id), 0);
      new DataView(out.buffer).setUint32(4, payload.length, false);
      out.set(payload, 10);
      return out;
    };
    const makeTextPayload = (text: string) => {
      const b = enc.encode(text);
      const out = new Uint8Array(1 + b.length);
      out[0] = 3; // UTF-8
      out.set(b, 1);
      return out;
    };
    const mp3Frames = [
      makeId3v23Frame("APIC", bigApicPayload),
      makeId3v23Frame("TIT2", makeTextPayload("Deep Track")),
      makeId3v23Frame("TPE1", makeTextPayload("Late Artist")),
    ];
    const framesLen = mp3Frames.reduce((s, f) => s + f.length, 0);
    const mp3 = new Uint8Array(10 + framesLen);
    mp3.set([0x49, 0x44, 0x33, 3, 0, 0], 0);
    mp3[6] = (framesLen >> 21) & 0x7f;
    mp3[7] = (framesLen >> 14) & 0x7f;
    mp3[8] = (framesLen >> 7) & 0x7f;
    mp3[9] = framesLen & 0x7f;
    let mp = 10;
    for (const f of mp3Frames) {
      mp3.set(f, mp);
      mp += f.length;
    }
    const mp3Path = join(dir, "big_cover.mp3");
    await Deno.writeFile(mp3Path, mp3);

    const mp3Tags = await readAudioEmbeddedTags(mp3Path);
    assertExists(mp3Tags);
    assertEquals(mp3Tags.title, "Deep Track");
    assertEquals(mp3Tags.artist, "Late Artist");

    // 2. FLAC with 80 KiB PICTURE block (type 6) before VORBIS_COMMENT (type 4)
    const picLen = 80 * 1024;
    const vendor = enc.encode("libFLAC");
    const comments = [
      "TITLE=Beyond 64K",
      "ARTIST=Track Artist",
      "ALBUMARTIST=Album Maestro",
    ].map((c) => enc.encode(c));
    const vcLen = 4 + vendor.length + 4 +
      comments.reduce((s, c) => s + 4 + c.length, 0);

    const flac = new Uint8Array(4 + 4 + picLen + 4 + vcLen);
    flac.set(enc.encode("fLaC"), 0);
    // Block 1: PICTURE (type 6, not last)
    flac[4] = 6;
    flac[5] = (picLen >> 16) & 0xff;
    flac[6] = (picLen >> 8) & 0xff;
    flac[7] = picLen & 0xff;
    // Block 2: VORBIS_COMMENT (type 4, last)
    const vcOff = 8 + picLen;
    flac[vcOff] = 0x80 | 4;
    flac[vcOff + 1] = (vcLen >> 16) & 0xff;
    flac[vcOff + 2] = (vcLen >> 8) & 0xff;
    flac[vcOff + 3] = vcLen & 0xff;
    const fv = new DataView(flac.buffer, vcOff + 4);
    let cp = 0;
    fv.setUint32(cp, vendor.length, true);
    cp += 4;
    flac.set(vendor, vcOff + 4 + cp);
    cp += vendor.length;
    fv.setUint32(cp, comments.length, true);
    cp += 4;
    for (const c of comments) {
      fv.setUint32(cp, c.length, true);
      cp += 4;
      flac.set(c, vcOff + 4 + cp);
      cp += c.length;
    }
    const flacPath = join(dir, "big_cover.flac");
    await Deno.writeFile(flacPath, flac);

    const flacTags = await readAudioEmbeddedTags(flacPath);
    assertExists(flacTags);
    assertEquals(flacTags.title, "Beyond 64K");
    assertEquals(flacTags.artist, "Track Artist");
    assertEquals(flacTags.albumArtist, "Album Maestro");
  });
});
