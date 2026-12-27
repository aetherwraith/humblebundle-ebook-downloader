import { assertEquals, assertExists } from "@std/assert";
import { join } from "@std/path";
import { exists } from "@std/fs";
import {
  checkSqliteIntegrity,
  searchSqliteCatalog,
  SQLITE_CATALOG_FILENAME,
  syncBundlesToSqlite,
  syncCatalogToSqlite,
  syncChecksumsToSqlite,
} from "../../utils/sqliteCatalog.ts";
import { Bundle, Checksums } from "../../types/bundle.ts";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir();
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

Deno.test("sqliteCatalog - syncs bundles & checksums and supports FTS5 prefix/special-char search", async () => {
  await withTempDir(async (dir) => {
    const bundles: Bundle[] = [
      {
        gamekey: "11111111-1111-1111-1111-111111111111",
        created: "2026-01-15T00:00:00Z",
        claimed: true,
        choices_remaining: 0,
        product: {
          machine_name: "rust_bundle",
          human_name: "Systems Programming Bundle",
          category: "bundle",
          empty_tpkds: {},
          post_purchase_text: "",
        },
        subproducts: [
          {
            machine_name: "rust_book",
            human_name: "Programming Rust (2nd Ed.)",
            url: "",
            payee: { human_name: "O'Reilly Media", machine_name: "oreilly" },
            icon: "",
            custom_download_page_box_css: "",
            custom_download_page_box_html: "",
            downloads: [
              {
                platform: "ebook",
                machine_name: "rust_dl",
                download_struct: [
                  { name: "EPUB", file_size: 5_000_000 },
                  { name: "PDF", file_size: 12_000_000 },
                ],
              },
            ],
          },
          {
            machine_name: "cpp_book",
            human_name: "C++ Concurrency in Action",
            url: "",
            payee: { human_name: "Manning", machine_name: "manning" },
            icon: "",
            custom_download_page_box_css: "",
            custom_download_page_box_html: "",
            downloads: [
              {
                platform: "ebook",
                machine_name: "cpp_dl",
                download_struct: [{ name: "PDF", file_size: 9_000_000 }],
              },
            ],
          },
        ],
        tpkd_dict: { all_tpks: [] },
      } as unknown as Bundle,
    ];

    const res = await syncBundlesToSqlite(dir, bundles);
    assertEquals(res.bundlesSynced, 1);
    assertEquals(res.itemsSynced, 2);
    assertEquals(await exists(join(dir, SQLITE_CATALOG_FILENAME)), true);

    const checksums: Record<string, Checksums> = {
      "rust.epub": {
        sha1: "a".repeat(40),
        md5: "b".repeat(32),
        verifiedSize: 5_000_000,
        acceptedApiMismatch: false,
      },
    };
    const checksumCount = await syncChecksumsToSqlite(dir, checksums);
    assertEquals(checksumCount, 1);

    // Multi-word prefix search across title + publisher
    const rustHits = searchSqliteCatalog(dir, "Rust Reilly");
    assertEquals(rustHits.length, 1);
    assertEquals(rustHits[0].name, "Programming Rust (2nd Ed.)");
    assertEquals(rustHits[0].publisher, "O'Reilly Media");
    assertExists(rustHits[0].formats);

    // Special characters (C++ / quotes / colons) must not break FTS5 MATCH syntax
    const cppHits = searchSqliteCatalog(dir, 'C++ "Concurrency"');
    assertEquals(cppHits.length, 1);
    assertEquals(cppHits[0].name, "C++ Concurrency in Action");

    // Empty / missing DB returns empty array safely
    assertEquals(searchSqliteCatalog(dir, "   "), []);
    assertEquals(searchSqliteCatalog(join(dir, "missing"), "Rust"), []);

    // Incremental sync skips unchanged bundles on second pass
    const res2 = await syncCatalogToSqlite(dir, { bundles });
    assertEquals(res2.bundlesSkipped, 1);
    assertEquals(res2.bundlesSynced, 0);

    // CLI filter parity (--publisher, --exclude, --bundle-key)
    const pubHits = searchSqliteCatalog(dir, "Rust", { publisher: "Manning" });
    assertEquals(pubHits.length, 0);
    const pubHitsMatch = searchSqliteCatalog(dir, "Concurrency", {
      publisher: "Manning",
    });
    assertEquals(pubHitsMatch.length, 1);
    const excludedHits = searchSqliteCatalog(dir, "Programming", {
      exclude: "Rust",
    });
    // Excludes "Programming Rust" while preserving "C++ Concurrency in Action" (in Systems Programming Bundle)
    assertEquals(excludedHits.length, 1);
    assertEquals(excludedHits[0].name, "C++ Concurrency in Action");

    // Integrity check reports healthy DB
    const integrity = await checkSqliteIntegrity(dir);
    assertEquals(integrity.exists, true);
    assertEquals(integrity.ok, true);
  });
});
