import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join, resolve } from "@std/path";
import { Bundle } from "../types/bundle.ts";

const ENTRYPOINT = resolve("index.ts");
const DENO_CONFIG = resolve("deno.json");

async function runCli(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  // Run in an isolated temp CWD with HUMBLE_* env vars stripped so a developer's
  // local `.humblerc.json` or `cookie.txt` never bleeds into integration tests.
  const isolatedCwd = await Deno.makeTempDir();
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(Deno.env.toObject())) {
    if (!k.startsWith("HUMBLE_")) cleanEnv[k] = v;
  }
  try {
    const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--config", DENO_CONFIG, "-A", ENTRYPOINT, ...args],
      cwd: isolatedCwd,
      env: { ...cleanEnv, ...env },
      stdout: "piped",
      stderr: "piped",
    }).output();
    return {
      code,
      stdout: new TextDecoder().decode(stdout),
      stderr: new TextDecoder().decode(stderr),
    };
  } finally {
    await Deno.remove(isolatedCwd, { recursive: true }).catch(() => {});
  }
}

function makeMinimalCachedBundles() {
  return [
    {
      amount_spent: 10,
      gamekey: "11111111-1111-1111-1111-111111111111",
      uid: "11111111-1111-1111-1111-111111111111",
      created: "2026-01-15T00:00:00Z",
      missed_credit: null,
      total_choices: 0,
      choices_remaining: 0,
      currency: "USD",
      is_giftee: false,
      claimed: true,
      total: 10,
      path_ids: [],
      product: {
        category: "bundle",
        machine_name: "test_bundle",
        empty_tpkds: {},
        post_purchase_text: "",
        human_name: "Test Bundle",
        partial_gift_enabled: false,
      },
      subproducts: [
        {
          machine_name: "book_one",
          human_name: "Book One",
          url: "https://example.com/book-one",
          library_family_name: null,
          payee: { human_name: "Test Pub", machine_name: "test_pub" },
          custom_download_page_box_css: null,
          custom_download_page_box_html: null,
          icon: null,
          downloads: [
            {
              desktop_app_only: false,
              machine_name: "book_one_ebook",
              options_dict: null,
              download_identifier: null,
              platform: "ebook",
              download_version_number: 1,
              download_struct: [
                {
                  name: "EPUB",
                  human_size: "10 B",
                  file_size: 10,
                  sha1: "0a4d55a8d778e5022fab701977c5d840bbc486d0",
                  url: { web: "https://example.com/book_one.epub" },
                },
              ],
            },
          ],
        },
      ],
    },
  ];
}

Deno.test("CLI integration - --diff --json prints valid single JSON object to stdout", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(
      join(dir, "bundles.json"),
      JSON.stringify(makeMinimalCachedBundles()),
    );
    const res = await runCli([
      "stats",
      "-d",
      dir,
      "--diff",
      "--json",
    ]);
    assertEquals(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assertEquals(Array.isArray(parsed.newDownloads), true);
    assertEquals(parsed.newDownloads.length, 1);
    assertEquals(parsed.newDownloads[0].fileName, "book_one.epub");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("CLI integration - --retry-failed skips clean() and preserves existing library files", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(
      join(dir, "bundles.json"),
      JSON.stringify(makeMinimalCachedBundles()),
    );
    const existingBookDir = join(dir, "Test Bundle", "Book One");
    await Deno.mkdir(existingBookDir, { recursive: true });
    const existingBookPath = join(existingBookDir, "book_one.epub");
    await Deno.writeTextFile(existingBookPath, "Hello World");
    await Deno.writeTextFile(join(dir, "failed.json"), JSON.stringify([]));

    // Run ebooks --retry-failed against empty failed store with a dummy token
    const res = await runCli([
      "ebooks",
      "-d",
      dir,
      "-t",
      "dummy_token",
      "--retry-failed",
    ]);
    assertEquals(res.code, 0, res.stderr);
    // Existing library file MUST NOT have been deleted by clean()!
    assertEquals(await Deno.readTextFile(existingBookPath), "Hello World");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("CLI integration - empty --format is rejected with CLI_ERROR (exit code 3)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const res = await runCli([
      "ebooks",
      "-d",
      dir,
      "-t",
      "dummy_token",
      "-f",
      ",",
    ]);
    assertEquals(res.code, 3);
    assertStringIncludes(res.stderr, "invalid value");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("CLI integration - doctor --json, export --opds, and --show-config --json redaction", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(
      join(dir, "bundles.json"),
      JSON.stringify(makeMinimalCachedBundles()),
    );

    // 1. doctor --json
    const docRes = await runCli(["doctor", "-d", dir, "--json"]);
    assertEquals(docRes.code, 0, docRes.stderr);
    const docJson = JSON.parse(docRes.stdout);
    assertEquals(docJson.healthy, true);
    assertEquals(Array.isArray(docJson.checks), true);

    // 2. export --opds
    const expRes = await runCli(["export", "-d", dir, "--opds"]);
    assertEquals(expRes.code, 0, expRes.stderr);
    const opdsXml = await Deno.readTextFile(join(dir, "opds.xml"));
    assertStringIncludes(opdsXml, "http://opds-spec.org/acquisition");
    assertStringIncludes(opdsXml, "Book One");

    // 3. --show-config --json redacts authToken and webhookHeader
    const cfgRes = await runCli([
      "ebooks",
      "-d",
      dir,
      "-t",
      "TOP_SECRET_TOKEN",
      "--webhook-header",
      "Authorization: Bearer TOP_SECRET_KEY",
      "--show-config",
      "--json",
    ]);
    assertEquals(cfgRes.code, 0, cfgRes.stderr);
    assertEquals(cfgRes.stdout.includes("TOP_SECRET_TOKEN"), false);
    assertEquals(cfgRes.stdout.includes("TOP_SECRET_KEY"), false);
    const cfgJson = JSON.parse(cfgRes.stdout);
    assertEquals(cfgJson.authToken, "[REDACTED]");
    assertEquals(cfgJson.webhookHeader, ["Authorization: [REDACTED]"]);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("CLI integration - bundles --field, details, search, and -i item index ranges", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const bundles = [
      {
        gamekey: "11111111-1111-4111-8111-111111111111",
        created: "2026-06-10T00:00:00Z",
        choices_remaining: 0,
        product: {
          human_name: "Rust Systems, Vol. 1",
          machine_name: "rust_systems",
          empty_tpkds: [{ human_name: "Bonus Steam Key" }],
        },
        subproducts: [
          {
            human_name: "Book Alpha",
            machine_name: "book_alpha",
            payee: { human_name: "No Starch", machine_name: "no_starch" },
            downloads: [
              {
                platform: "ebook",
                machine_name: "book_alpha_ebook",
                download_struct: [
                  {
                    name: "EPUB",
                    file_size: 1000,
                    url: { web: "https://example.com/book_alpha.epub" },
                  },
                ],
              },
            ],
          },
          {
            human_name: "Book Beta",
            machine_name: "book_beta",
            payee: { human_name: "No Starch", machine_name: "no_starch" },
            downloads: [
              {
                platform: "ebook",
                machine_name: "book_beta_ebook",
                download_struct: [
                  {
                    name: "EPUB",
                    file_size: 2000,
                    url: { web: "https://example.com/book_beta.epub" },
                  },
                ],
              },
            ],
          },
        ],
      },
    ];
    await Deno.writeTextFile(
      join(dir, "bundles.json"),
      JSON.stringify(bundles),
    );

    // 1. `bundles --field key` prints bare gamekey with no summary noise
    const keyRes = await runCli(["bundles", "-d", dir, "--field", "key"]);
    assertEquals(keyRes.code, 0, keyRes.stderr);
    assertEquals(
      keyRes.stdout.trim(),
      "11111111-1111-4111-8111-111111111111",
    );

    // 2. `bundles --field key,name,claimed` prints RFC-4180 CSV
    const csvRes = await runCli([
      "bundles",
      "-d",
      dir,
      "--field",
      "key,name,claimed",
    ]);
    assertEquals(csvRes.code, 0, csvRes.stderr);
    assertEquals(
      csvRes.stdout.trim(),
      '11111111-1111-4111-8111-111111111111,"Rust Systems, Vol. 1",no',
    );

    // 3. `details <key> --json` lists numbered items #1 and #2 + unredeemed key
    const detRes = await runCli([
      "details",
      "11111111-1111-4111-8111-111111111111",
      "-d",
      dir,
      "--json",
    ]);
    assertEquals(detRes.code, 0, detRes.stderr);
    const detJson = JSON.parse(detRes.stdout);
    assertEquals(detJson.items.length, 2);
    assertEquals(detJson.items[0].index, 1);
    assertEquals(detJson.items[0].name, "Book Alpha");
    assertEquals(detJson.items[1].index, 2);
    assertEquals(detJson.unredeemedKeys, ["Bonus Steam Key"]);

    // 4. `search` matches both downloadable products and unredeemed keys
    const searchRes = await runCli([
      "search",
      "steam",
      "key",
      "-d",
      dir,
      "--json",
    ]);
    assertEquals(searchRes.code, 0, searchRes.stderr);
    const searchJson = JSON.parse(searchRes.stdout);
    assertEquals(searchJson.length, 1);
    assertEquals(searchJson[0].kind, "key");
    assertEquals(searchJson[0].product, "Bonus Steam Key");

    // 5. `ebooks -k <key> -i 2 --dry-run --json` selects only item #2
    const itemsRes = await runCli([
      "ebooks",
      "-d",
      dir,
      "-t",
      "dummy_token",
      "-k",
      "11111111-1111-4111-8111-111111111111",
      "-i",
      "2",
      "--dry-run",
      "--json",
    ]);
    assertEquals(itemsRes.code, 0, itemsRes.stderr);
    const itemsJson = JSON.parse(itemsRes.stdout);
    assertEquals(itemsJson.filteredDownloads, 1);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("CLI integration - duplicates, checksums --export-sums, --cookies-from-browser, and flag validation", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(dir, "A"), { recursive: true });
    await Deno.mkdir(join(dir, "B"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "A", "book.epub"),
      "duplicate-book-body",
    );
    await Deno.writeTextFile(
      join(dir, "B", "book.epub"),
      "duplicate-book-body",
    );

    // 1. checksums --export-sums both creates SHA1SUMS and MD5SUMS
    const sumRes = await runCli([
      "checksums",
      "-d",
      dir,
      "--export-sums",
      "both",
    ]);
    assertEquals(sumRes.code, 0, sumRes.stderr);
    const sha1Manifest = await Deno.readTextFile(join(dir, "SHA1SUMS"));
    const md5Manifest = await Deno.readTextFile(join(dir, "MD5SUMS"));
    assertStringIncludes(sha1Manifest, "A/book.epub");
    assertStringIncludes(sha1Manifest, "B/book.epub");
    assertStringIncludes(md5Manifest, "A/book.epub");

    // 2. duplicates --json detects the duplicate pair
    const dupRes = await runCli(["duplicates", "-d", dir, "--json"]);
    assertEquals(dupRes.code, 0, dupRes.stderr);
    const dupJson = JSON.parse(dupRes.stdout);
    assertEquals(dupJson.duplicateGroups.length, 1);
    assertEquals(dupJson.totalDuplicateFiles, 1);
    assertEquals(dupJson.wastedBytes, 19);

    // 3. duplicates --dedup-disk --json hardlinks them
    const dedupRes = await runCli([
      "duplicates",
      "-d",
      dir,
      "--dedup-disk",
      "--json",
    ]);
    assertEquals(dedupRes.code, 0, dedupRes.stderr);
    const dedupJson = JSON.parse(dedupRes.stdout);
    assertEquals(dedupJson.hardlinkedFiles, 1);
    assertEquals(dedupJson.reclaimedBytes, 19);

    // 4. Invalid --watch (< 1m), invalid --export-sums, and invalid --cookies-from-browser fail with CLI_ERROR (3)
    const badWatch = await runCli([
      "ebooks",
      "-d",
      dir,
      "-t",
      "dummy",
      "--watch",
      "10s",
    ]);
    assertEquals(badWatch.code, 3);
    assertStringIncludes(badWatch.stderr, "Invalid --watch");

    const badSums = await runCli([
      "checksums",
      "-d",
      dir,
      "--export-sums",
      "sha256",
    ]);
    assertEquals(badSums.code, 3);
    assertStringIncludes(badSums.stderr, "Invalid --export-sums");

    const badBrowser = await runCli([
      "ebooks",
      "-d",
      dir,
      "--cookies-from-browser",
      "netscape",
    ]);
    assertEquals(badBrowser.code, 3);
    assertStringIncludes(badBrowser.stderr, "Unsupported browser");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("CLI integration - doctor --fix, restore-trash, --publisher, and --sqlite FTS5 search", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const bundle: Bundle = {
      gamekey: "11111111-1111-1111-1111-111111111111",
      created: "2026-01-01T00:00:00Z",
      product: {
        machine_name: "sci_bundle",
        human_name: "Science Bundle",
        category: "bundle",
        empty_tpkds: {},
        post_purchase_text: "",
      },
      subproducts: [
        {
          machine_name: "quantum_book",
          human_name: "Quantum Computing Essentials",
          url: "",
          payee: { human_name: "O'Reilly", machine_name: "oreilly" },
          icon: "",
          custom_download_page_box_css: "",
          custom_download_page_box_html: "",
          downloads: [
            {
              platform: "ebook",
              machine_name: "quantum_dl",
              download_struct: [
                {
                  name: "EPUB",
                  file_size: 1000,
                  url: { web: "https://dl.humble.com/quantum.epub" },
                },
              ],
            },
          ],
        },
      ],
      tpkd_dict: { all_tpks: [] },
    } as unknown as Bundle;

    await Deno.writeTextFile(
      join(dir, "bundles.json"),
      JSON.stringify([bundle]),
    );
    await Deno.writeTextFile(join(dir, "stale.pdf.part"), "partial");

    // 1. doctor --fix --json removes orphaned .part file
    const docRes = await runCli([
      "doctor",
      "-d",
      dir,
      "--fix",
      "--json",
    ]);
    assertEquals(docRes.code, 0, docRes.stderr);
    const docJson = JSON.parse(docRes.stdout);
    assert(docJson.fixesApplied.length >= 1);

    // 2. search --json automatically migrates bundles.json into library.db and returns matches
    const searchRes = await runCli([
      "search",
      "Quantum",
      "-d",
      dir,
      "--json",
    ]);
    assertEquals(searchRes.code, 0, searchRes.stderr);
    const searchJson = JSON.parse(searchRes.stdout);
    assertEquals(searchJson.length, 1);
    assertEquals(searchJson[0].product, "Quantum Computing Essentials");
    // Verify library.db was created automatically by SQLite-first migration
    const dbStat = await Deno.stat(join(dir, "library.db"));
    assert(dbStat.isFile && dbStat.size > 0);

    // 3. restore-trash restores a trashed file via CLI
    await Deno.mkdir(join(dir, ".trash"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, ".trash", "restored.epub"),
      "book-bytes",
    );
    const restoreRes = await runCli([
      "restore-trash",
      "-d",
      dir,
      "--json",
    ]);
    assertEquals(restoreRes.code, 0, restoreRes.stderr);
    const restoreJson = JSON.parse(restoreRes.stdout);
    assertEquals(restoreJson.restored, 1);
    assertEquals(
      await Deno.readTextFile(join(dir, "restored.epub")),
      "book-bytes",
    );

    // 4. --publisher filters stats output
    const pubMiss = await runCli([
      "stats",
      "-d",
      dir,
      "--publisher",
      "NoSuchPublisher",
      "--json",
    ]);
    assertEquals(pubMiss.code, 0, pubMiss.stderr);
    const pubMissJson = JSON.parse(pubMiss.stdout);
    assertEquals(pubMissJson.matchedItems, 0);

    const pubHit = await runCli([
      "stats",
      "-d",
      dir,
      "--publisher",
      "O'Reilly",
      "--json",
    ]);
    assertEquals(pubHit.code, 0, pubHit.stderr);
    const pubHitJson = JSON.parse(pubHit.stdout);
    assertEquals(pubHitJson.matchedItems, 1);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("CLI integration - offline sidecars command, --require-existing-cache mount guard, and flag validation", async () => {
  const dir = await Deno.makeTempDir();
  const emptyDir = await Deno.makeTempDir();
  try {
    // 1. --require-existing-cache aborts with CLI_ERROR (3) on empty/unmounted directory
    const guardRes = await runCli([
      "stats",
      "-d",
      emptyDir,
      "--require-existing-cache",
      "--json",
    ]);
    assertEquals(guardRes.code, 3);
    assert(guardRes.stdout.includes("--require-existing-cache"));

    // 2. Invalid --hash-parallel or --rate-limit-schedule rejected with CLI_ERROR (3)
    const badHashPar = await runCli([
      "doctor",
      "-d",
      dir,
      "--hash-parallel",
      "0",
    ]);
    assertEquals(badHashPar.code, 3);

    const badSched = await runCli([
      "doctor",
      "-d",
      dir,
      "--rate-limit-schedule",
      "bad-schedule",
    ]);
    assertEquals(badSched.code, 3);

    // 3. Offline `sidecars` command generates .opf and series.json for existing local files
    const bundle: Bundle = {
      gamekey: "22222222-2222-2222-2222-222222222222",
      created: "2026-02-01T00:00:00Z",
      product: {
        machine_name: "sidecar_bundle",
        human_name: "Sidecar Test Bundle",
        category: "bundle",
        empty_tpkds: {},
        post_purchase_text: "",
      },
      subproducts: [
        {
          machine_name: "sc_book",
          human_name: "Offline Guide",
          url: "",
          payee: { human_name: "Test Press", machine_name: "testpress" },
          icon: "",
          custom_download_page_box_css: "",
          custom_download_page_box_html: "",
          downloads: [
            {
              platform: "ebook",
              machine_name: "sc_dl",
              download_struct: [
                {
                  name: "EPUB",
                  file_size: 12,
                  url: { web: "https://dl.humble.com/offline_guide.epub" },
                },
              ],
            },
          ],
        },
      ],
      tpkd_dict: { all_tpks: [] },
    } as unknown as Bundle;

    await Deno.writeTextFile(
      join(dir, "bundles.json"),
      JSON.stringify([bundle]),
    );
    const bookPath = join(dir, "offline_guide.epub");
    await Deno.writeTextFile(bookPath, "epub-content");

    const scRes = await runCli([
      "sidecars",
      "-d",
      dir,
      "--opf",
      "--series-json",
      "--no-bundle-folders",
      "--no-product-folders",
    ]);
    assertEquals(scRes.code, 0, scRes.stderr);
    const opfContent = await Deno.readTextFile(
      join(dir, "offline_guide.opf"),
    );
    assert(opfContent.includes("Offline Guide"));
    const seriesContent = await Deno.readTextFile(join(dir, "series.json"));
    assert(seriesContent.includes("Sidecar Test Bundle"));
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
    await Deno.remove(emptyDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("CLI integration - v5.1 stats --storage, export --db-snapshot, history, and Calibre coverage", async () => {
  const dir = await Deno.makeTempDir();
  const calibreDir = await Deno.makeTempDir();
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const cdb = new DatabaseSync(join(calibreDir, "metadata.db"));
    try {
      cdb.exec(`
        CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
        CREATE TABLE identifiers (id INTEGER PRIMARY KEY, book INTEGER NOT NULL, type TEXT NOT NULL, val TEXT NOT NULL);
        CREATE TABLE data (id INTEGER PRIMARY KEY, book INTEGER NOT NULL, format TEXT NOT NULL, name TEXT NOT NULL);
        INSERT INTO books (id, title) VALUES (1, 'Already Imported Book');
      `);
    } finally {
      cdb.close();
    }

    const bundle: Bundle = {
      gamekey: "33333333-3333-3333-3333-333333333333",
      created: "2026-03-01T00:00:00Z",
      product: {
        machine_name: "v51_bundle",
        human_name: "v5.1 Test Bundle",
        category: "bundle",
        empty_tpkds: [{ human_name: "Bonus Steam Game" }],
        post_purchase_text: "",
      },
      subproducts: [
        {
          machine_name: "imported_book",
          human_name: "Already Imported Book",
          url: "",
          payee: { human_name: "No Starch", machine_name: "nostarch" },
          icon: "",
          downloads: [
            {
              platform: "ebook",
              machine_name: "imported_dl",
              download_struct: [
                {
                  name: "EPUB",
                  file_size: 2048,
                  url: { web: "https://dl.humble.com/imported.epub" },
                },
              ],
            },
          ],
        },
        {
          machine_name: "missing_book",
          human_name: "Missing From Calibre",
          url: "",
          payee: { human_name: "No Starch", machine_name: "nostarch" },
          icon: "",
          downloads: [
            {
              platform: "ebook",
              machine_name: "missing_dl",
              download_struct: [
                {
                  name: "EPUB",
                  file_size: 4096,
                  url: { web: "https://dl.humble.com/missing.epub" },
                },
              ],
            },
          ],
        },
      ],
    } as unknown as Bundle;

    await Deno.writeTextFile(
      join(dir, "bundles.json"),
      JSON.stringify([bundle]),
    );

    // 1. stats --storage --json
    const storageRes = await runCli([
      "stats",
      "-d",
      dir,
      "--storage",
      "--json",
    ]);
    assertEquals(storageRes.code, 0, storageRes.stderr);
    const storageJson = JSON.parse(storageRes.stdout);
    assertEquals(storageJson.matchedItems, 2);
    assertEquals(storageJson.catalogBytes, 6144);

    // 2. stats --calibre --json
    const calRes = await runCli([
      "stats",
      "-d",
      dir,
      "--calibre",
      calibreDir,
      "--json",
    ]);
    assertEquals(calRes.code, 0, calRes.stderr);
    const calJson = JSON.parse(calRes.stdout);
    assertEquals(calJson.calibre.inCalibreCount, 1);
    assertEquals(calJson.calibre.missingFromCalibreCount, 1);

    // 3. bundles --not-in-calibre --json
    const notInCalRes = await runCli([
      "bundles",
      "-d",
      dir,
      "--not-in-calibre",
      calibreDir,
      "--json",
    ]);
    assertEquals(notInCalRes.code, 0, notInCalRes.stderr);
    const notInCalJson = JSON.parse(notInCalRes.stdout);
    assertEquals(notInCalJson.length, 1);
    assertEquals(notInCalJson[0].missingFromCalibre, 1);

    // 4. export --db-snapshot
    const snapPath = join(dir, "snapshot.db");
    const exportRes = await runCli([
      "export",
      "-d",
      dir,
      "--db-snapshot",
      snapPath,
    ]);
    assertEquals(exportRes.code, 0, exportRes.stderr);
    const snapStat = await Deno.stat(snapPath);
    assert(snapStat.isFile && snapStat.size > 0);

    // 5. checksums records run_history -> history --json returns it
    const csRes = await runCli(["checksums", "-d", dir]);
    assertEquals(csRes.code, 0, csRes.stderr);
    const histRes = await runCli(["history", "-d", dir, "--json"]);
    assertEquals(histRes.code, 0, histRes.stderr);
    const histJson = JSON.parse(histRes.stdout);
    assert(Array.isArray(histJson) && histJson.length >= 1);
    assertEquals(histJson[0].command, "checksums");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
    await Deno.remove(calibreDir, { recursive: true }).catch(() => {});
  }
});
