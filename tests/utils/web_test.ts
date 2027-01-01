import { assertEquals, assertRejects } from "@std/assert";
import {
  convertLibraryItemToBundle,
  convertVaultItemsToTroves,
  extractInlineSignedUrls,
  fetchBundleDetails,
  fetchHumbleChoices,
  getRequestHeaders,
  isNextJsSoft404,
  mergeUnmigratedLegacyBundles,
  refreshDownloadUrl,
} from "../../utils/web.ts";
import {
  encodeRfc3986Path,
  parseRscStream,
  resolveFlightRefs,
} from "../../utils/rscFlight.ts";
import {
  buildWebhookRequest,
  sendAlertWebhook,
  triggerMediaServerScans,
} from "../../utils/webhooks.ts";
import {
  isMigratedPlatformKey,
  normalizeBundleKey,
  parseCookieInput,
} from "../../utils/generic.ts";
import { DownloadInfo, Options } from "../../types/general.ts";
import { Bundle } from "../../types/bundle.ts";
import { LegacyUnmigratedError, userAgent } from "../../utils/constants.ts";

Deno.test("getRequestHeaders - correctly strips quotes and sets cookie & user-agent", () => {
  const options: Options = {
    authToken: '"my_secret_session_token"',
    downloadFolder: "/tmp",
    dedup: true,
    bundleFolders: true,
    productFolders: true,
    humanFileNames: false,
    parallel: 5,
    format: [],
    platform: [],
    videoQuality: ["best"],
  };

  const headers = getRequestHeaders(options);
  assertEquals(headers.get("User-Agent"), userAgent);
  assertEquals(headers.get("Accept"), "application/json");
  assertEquals(
    headers.get("Cookie"),
    '_simpleauth_sess="my_secret_session_token";',
  );
});

Deno.test("refreshDownloadUrl - throws when download cannot be matched", async () => {
  const download: DownloadInfo = {
    date: new Date(),
    bundle: "Test Bundle",
    gameKey: "non_existent_key",
    name: "Test Name",
    fileName: "test.epub",
    downloadPath: "/tmp",
    filePath: "/tmp/test.epub",
    url: new URL("http://example.com/test.epub"),
    machineName: "non_existent_machine",
    structName: "test.epub",
  };

  const options: Options = {
    authToken: "dummy_token",
    downloadFolder: "/tmp",
    dedup: true,
    bundleFolders: true,
    productFolders: true,
    humanFileNames: false,
    parallel: 5,
    format: [],
    platform: [],
    videoQuality: ["best"],
  };

  const origFetch = globalThis.fetch;
  globalThis.fetch = () =>
    Promise.resolve(new Response("Not Found", { status: 404 }));
  try {
    await assertRejects(
      async () => {
        await refreshDownloadUrl(download, options);
      },
      Error,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

Deno.test("parseCookieInput & normalizeBundleKey - supports Netscape cookies.txt, Ory cookies, and /home/library URLs", () => {
  const netscape = [
    "# Netscape HTTP Cookie File",
    "#HttpOnly_.humblebundle.com\tTRUE\t/\tTRUE\t1800000000\tory_session_abc\tsess_val_123",
    ".humblebundle.com\tTRUE\t/\tTRUE\t1800000000\tcf_clearance\tcf_456",
    ".example.com\tTRUE\t/\tTRUE\t1800000000\tother\tignored",
  ].join("\n");

  assertEquals(
    parseCookieInput(netscape),
    "ory_session_abc=sess_val_123; cf_clearance=cf_456",
  );
  assertEquals(
    parseCookieInput("Cookie: ory_session_xyz=tok999; __cf_bm=bm1"),
    "ory_session_xyz=tok999; __cf_bm=bm1",
  );
  assertEquals(
    normalizeBundleKey(
      "https://www.humblebundle.com/home/library/c7a551c0-0d75-4f36-86d3-491180af3cb7",
    ),
    "c7a551c0-0d75-4f36-86d3-491180af3cb7",
  );
  assertEquals(
    normalizeBundleKey(
      "https://www.humblebundle.com/home/library/group/c7a551c0-0b11-4ee2-8698-df67428bbdd0",
    ),
    "group/c7a551c0-0b11-4ee2-8698-df67428bbdd0",
  );
  assertEquals(
    isMigratedPlatformKey("c7a551c0-0d75-4f36-86d3-491180af3cb7"),
    true,
  );
  assertEquals(
    isMigratedPlatformKey("group/c7a551c0-0b11-4ee2-8698-df67428bbdd0"),
    true,
  );
  assertEquals(isMigratedPlatformKey("Eu2756Hf8RT4"), false);
});

Deno.test("mergeUnmigratedLegacyBundles - retains unmigrated legacy bundles and skips migrated ones", () => {
  const makeBundle = (
    gamekey: string,
    title: string,
    subMachines: string[],
  ): Bundle =>
    ({
      gamekey,
      created: "2013-07-06T00:00:00Z",
      product: { human_name: title },
      subproducts: subMachines.map((m) => ({
        machine_name: m,
        human_name: m,
        downloads: [{ machine_name: `${m}_ebook`, download_struct: [] }],
      })),
    }) as unknown as Bundle;

  const live = [
    makeBundle(
      "c7a551c0-08ec-4ed8-886f-0692dccf3881",
      "Humble Book Bundle: Adventures in Science Fiction",
      ["across_billion_years", "forge_of_god"],
    ),
  ];
  const legacyPool = [
    makeBundle(
      "migratedKey1",
      "Humble Book Bundle: Adventures in Science Fiction",
      ["across_billion_years", "forge_of_god"],
    ),
    makeBundle("renamedMigratedKey", "Adventures in SF (Old Title)", [
      "across_billion_years",
      "forge_of_god",
    ]),
    makeBundle("DNabs77e4yba", "Humble eBook Bundle 2", [
      "boneshaker",
      "last_unicorn",
    ]),
  ];

  const retained = mergeUnmigratedLegacyBundles(
    live,
    legacyPool,
    new Set(["humble book bundle: adventures in science fiction"]),
  );
  assertEquals(retained.length, 1);
  assertEquals(retained[0].gamekey, "DNabs77e4yba");
});

Deno.test("parseRscStream, resolveFlightRefs & encodeRfc3986Path - parses React Flight binary/text and JSON rows", () => {
  const textPayload = "Hello\nMultiline World!";
  const hexLen = new TextEncoder().encode(textPayload).byteLength.toString(16);
  const streamStr =
    `1:T${hexLen},${textPayload}2:{"msg":"$1","empty":"$undefined"}\n`;
  const rows = parseRscStream(new TextEncoder().encode(streamStr));
  const resolved = resolveFlightRefs(rows.get("2"), rows) as Record<
    string,
    unknown
  >;

  assertEquals(resolved.msg, textPayload);
  assertEquals(resolved.empty, undefined);
  assertEquals(
    encodeRfc3986Path("Bonus Art (HD)/ Kid's Track!.mp3"),
    "Bonus%20Art%20%28HD%29/%20Kid%27s%20Track%21.mp3",
  );
});

Deno.test("convertVaultItemsToTroves & convertLibraryItemToBundle - maps Next.js library schemas", () => {
  const troves = convertVaultItemsToTroves([
    {
      id: "v1",
      title: "Getting Over It with Bennett Foddy (subscriber_vault)",
      entitlements: {
        downloads: [
          {
            id: "gettingoveritwithbennettfoddy",
            downloads: [
              {
                key: "gettingoveritwithbennettfoddy_linux",
                platform: "linux",
                downloadStruct: [
                  {
                    name: "ZIP",
                    fileSize: 1128366350,
                    sha1: "49865256daab264ccf63e9d2e1813cf0e68a344d",
                    md5: "f66f6b1c9d2c7afd01eabd0cbe544498",
                    url: {
                      web: "gettingoveritwithbennettfoddy_linux.zip",
                      bittorrent:
                        "gettingoveritwithbennettfoddy_linux.zip.torrent",
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    },
  ]);

  assertEquals(troves.length, 1);
  assertEquals(troves[0]["human-name"], "Getting Over It with Bennett Foddy");
  assertEquals(troves[0].subProductId, "gettingoveritwithbennettfoddy");
  assertEquals(
    troves[0].downloads.linux?.url.web,
    "gettingoveritwithbennettfoddy_linux.zip",
  );

  const bundle = convertLibraryItemToBundle("bundle-uuid-1", {
    id: "item-uuid-1",
    title: "Humble Book Bundle: Sci-Fi Classics by Open Road Media",
    entitlements: {
      keys: [{ id: "k1", title: "Bonus Key" }],
      downloads: [
        {
          id: "ent-dl-1",
          title: "Cryptozoic!",
          downloads: [
            {
              key: "cryptozoic_ebook",
              platform: "ebook",
              createdAt: "2026-09-21T20:16:26.224Z",
              downloadStruct: [
                {
                  name: "EPUB",
                  fileSize: 2194746,
                  sha1: "032993cb0778266270cf5a888c71b91c28f2533f",
                  url: { web: "cryptozoic.epub" },
                },
              ],
            },
          ],
        },
      ],
    },
  });

  assertEquals(bundle.gamekey, "bundle-uuid-1");
  assertEquals(bundle.subproducts.length, 1);
  assertEquals(bundle.subproducts[0].entitlement_id, "ent-dl-1");
  assertEquals(bundle.subproducts[0].machine_name, "cryptozoic");
  assertEquals(bundle.subproducts[0].payee.human_name, "Open Road Media");
});

Deno.test("fetchBundleDetails - requests RSC Flight stream (RSC: 1) and parses text/x-component directly", async () => {
  let receivedRscHeader: string | null = null;
  let receivedAccept: string | null = null;
  let receivedPath = "";

  const rscBody = [
    '1:I[123,["static/chunks/app-item.js"],"default"]',
    '2:{"userLibraryItem":{"id":"item-rsc-1","title":"Humble Tech Book Bundle by O\'Reilly","entitlements":{"downloads":[{"id":"ent-rsc-1","title":"Designing Data-Intensive Applications","downloads":[{"key":"ddia_ebook","platform":"ebook","createdAt":"2026-05-01T00:00:00.000Z","downloadStruct":[{"name":"EPUB","fileSize":123456,"sha1":"abc123def","url":{"web":"ddia.epub"}}]}]}]}}}',
    "",
  ].join("\n");

  const ac = new AbortController();
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", signal: ac.signal, onListen: () => {} },
    (req) => {
      const u = new URL(req.url);
      receivedPath = u.pathname;
      receivedRscHeader = req.headers.get("rsc");
      receivedAccept = req.headers.get("accept");
      return new Response(rscBody, {
        status: 200,
        headers: { "content-type": "text/x-component; charset=utf-8" },
      });
    },
  );

  try {
    const baseUrl = `http://127.0.0.1:${server.addr.port}`;
    const bundle = await fetchBundleDetails(
      baseUrl,
      "group/test-uuid-99",
      new Headers(),
    );

    assertEquals(receivedPath, "/home/library/group/test-uuid-99");
    assertEquals(receivedRscHeader, "1");
    assertEquals(receivedAccept, "text/x-component");
    assertEquals(bundle.gamekey, "group/test-uuid-99");
    assertEquals(
      bundle.product.human_name,
      "Humble Tech Book Bundle by O'Reilly",
    );
    assertEquals(bundle.subproducts.length, 1);
    assertEquals(
      bundle.subproducts[0].human_name,
      "Designing Data-Intensive Applications",
    );
    assertEquals(
      bundle.subproducts[0].downloads[0].download_struct[0].sha1,
      "abc123def",
    );
  } finally {
    ac.abort();
    await server.finished;
  }
});

Deno.test("resolveFlightRefs - unescapes $$ prefixes, decodes $D dates, and guards cycles", () => {
  const rows = new Map<string, unknown>([
    ["1", {
      title: "$$100 Startup",
      date: "$D2026-01-15T00:00:00Z",
      self: "$1",
    }],
  ]);
  const resolved = resolveFlightRefs("$1", rows) as Record<string, unknown>;
  assertEquals(resolved.title, "$100 Startup");
  assertEquals(resolved.date, "2026-01-15T00:00:00Z");
  assertEquals(resolved.self, undefined);
});

Deno.test("parseRscStream - parses primitive JSON values and trims CRLF", () => {
  const raw = new TextEncoder().encode("1:true\r\n2:null\r\n3:42\r\n");
  const rows = parseRscStream(raw);
  assertEquals(rows.get("1"), true);
  assertEquals(rows.get("2"), null);
  assertEquals(rows.get("3"), 42);
});

Deno.test("buildWebhookRequest - formats discord/slack/ntfy/gotify payloads and overrides headers case-insensitively", () => {
  const totals = {
    bundles: 5,
    checksums: 0,
    checksumsLoaded: 0,
    hashErrors: 0,
    preFilteredDownloads: 10,
    filteredDownloads: 10,
    removedFiles: 0,
    removedChecksums: 0,
    downloads: 3,
    doneDownloads: 3,
    downloadedBytes: 2048,
    failedDownloads: [],
  };

  const discord = buildWebhookRequest("ebooks", totals, "discord", [
    "content-type: application/vnd.custom+json",
    "X-API-Key: secret",
  ]);
  assertEquals(
    discord.headers.get("Content-Type"),
    "application/vnd.custom+json",
  );
  assertEquals(discord.headers.get("X-API-Key"), "secret");
  const discordJson = JSON.parse(discord.body);
  assertEquals(Array.isArray(discordJson.embeds), true);

  const slack = buildWebhookRequest("ebooks", totals, "slack");
  assertEquals(typeof JSON.parse(slack.body).text, "string");

  const ntfy = buildWebhookRequest("ebooks", totals, "ntfy");
  assertEquals(ntfy.headers.get("Title"), "Humble Bundle Sync (ebooks)");
  assertEquals(ntfy.body.includes("3/3 downloaded"), true);

  const gotify = buildWebhookRequest("ebooks", totals, "gotify");
  assertEquals(JSON.parse(gotify.body).priority, 4);
});

Deno.test("extractInlineSignedUrls & convertLibraryItemToBundle - warms signed URL cache to skip server action", async () => {
  const entId = "ent-inline-signed-test-123";
  const signedCdnUrl =
    "https://dl.humble.com/rust_book.epub?gamekey=gk&ttl=9999&t=signed";
  const bundle = convertLibraryItemToBundle("gk-inline-1", {
    id: "gk-inline-1",
    title: "Rust Inline Bundle",
    entitlements: {
      downloads: [
        {
          id: entId,
          title: "Rust Book",
          signedUrls: {
            subproductMachineName: "rust_book",
            signedUrls: {
              rust_book: {
                rust_book_ebook: {
                  "rust_book.epub": signedCdnUrl,
                },
              },
            },
          },
          downloads: [
            {
              key: "rust_book_ebook",
              platform: "ebook",
              downloadStruct: [
                {
                  name: "EPUB",
                  fileSize: 4096,
                  url: { web: "rust_book.epub" },
                },
              ],
            },
          ],
        },
      ],
    },
  });

  assertEquals(bundle.subproducts.length, 1);
  assertEquals(extractInlineSignedUrls({}), undefined);

  const download: DownloadInfo = {
    date: new Date(),
    bundle: bundle.product.human_name,
    gameKey: "gk-inline-1",
    name: "Rust Book",
    entitlementId: entId,
    downloadKey: "rust_book_ebook",
    fileName: "rust_book.epub",
    webFilename: "rust_book.epub",
    downloadPath: "/tmp",
    filePath: "/tmp/rust_book.epub",
    url: new URL("https://www.humblebundle.com/rust_book.epub"),
    machineName: "rust_book",
    structName: "EPUB",
  };
  const options: Options = {
    authToken: "ory_session_test=abc",
    downloadFolder: "/tmp",
    dedup: true,
    bundleFolders: true,
    productFolders: true,
    humanFileNames: false,
    parallel: 5,
    format: ["epub"],
    platform: ["ebook"],
    videoQuality: ["best"],
  };

  const origFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = () => {
    fetchCalled = true;
    return Promise.resolve(new Response("unexpected", { status: 500 }));
  };
  try {
    const resolved = await refreshDownloadUrl(download, options);
    assertEquals(resolved.toString(), signedCdnUrl);
    assertEquals(fetchCalled, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

Deno.test("fetchHumbleChoices - parses subscriptionProducts from RSC payload", async () => {
  const ac = new AbortController();
  const server = Deno.serve({ port: 0, signal: ac.signal }, (req) => {
    const u = new URL(req.url);
    if (u.pathname === "/membership/december-2026") {
      const rsc =
        `1:{"subscriptionProducts":[{"title":"Game Alpha","publisher":"Indie Co","deliveryMethods":["steam"]},{"title":"Game Beta"}]}\n`;
      return new Response(rsc, {
        status: 200,
        headers: { "Content-Type": "text/x-component" },
      });
    }
    return new Response("Unauthorized", { status: 401 });
  });

  const baseUrl = `http://127.0.0.1:${server.addr.port}`;
  const options: Options = {
    authToken: "ory_session_abc=val",
    downloadFolder: "/tmp",
    dedup: true,
    bundleFolders: true,
    productFolders: true,
    humanFileNames: false,
    parallel: 5,
    format: [],
    platform: [],
    videoQuality: ["best"],
  };

  try {
    const res = await fetchHumbleChoices(options, "december-2026", baseUrl);
    assertEquals(res.period, "december-2026");
    assertEquals(res.products.length, 2);
    assertEquals(res.products[0].title, "Game Alpha");
    assertEquals(res.products[0].publisher, "Indie Co");
    assertEquals(res.products[1].title, "Game Beta");

    await assertRejects(
      () => fetchHumbleChoices(options, "missing", baseUrl),
      Error,
    );
  } finally {
    ac.abort();
    await server.finished;
  }
});

Deno.test("rscFlight - preserves literal T text chunks starting with '$' without resolving them as Flight refs", () => {
  const payload = new TextEncoder().encode(
    `2:T6,$5 off1:{"promo":"$2","ref":"$3"}\n3:{"ok":true}\n`,
  );
  const chunks = parseRscStream(payload);
  const resolved = resolveFlightRefs(chunks.get("1"), chunks) as Record<
    string,
    unknown
  >;
  assertEquals(resolved.promo, "$5 off");
  assertEquals(resolved.ref, { ok: true });
});

Deno.test("webhooks - sendAlertWebhook & triggerMediaServerScans post formatted alerts and scan triggers", async () => {
  const calls: Array<
    { url: string; method: string; headers: Headers; body: string }
  > = [];
  const mockFetch = (url: string, init: RequestInit) => {
    calls.push({
      url,
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? init.body : "",
    });
    return Promise.resolve(new Response("ok", { status: 200 }));
  };

  const alertOk = await sendAlertWebhook(
    "https://hooks.example.test/discord",
    "Cookie Expiring",
    "Expires in 12h",
    undefined,
    ["X-Custom: abc"],
    "discord",
    mockFetch,
  );
  assertEquals(alertOk, true);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].headers.get("X-Custom"), "abc");
  assertEquals(
    JSON.parse(calls[0].body).content.includes("Cookie Expiring"),
    true,
  );

  const scanCount = await triggerMediaServerScans(
    {
      komga: "http://komga.local:25600|lib-1|k-api-key",
      kavita: "http://kavita.local:5000|42|kav-key",
      abs: "http://abs.local:13378|abs-lib|abs-token",
    },
    undefined,
    mockFetch,
  );
  assertEquals(scanCount, 3);
  assertEquals(
    calls[1].url,
    "http://komga.local:25600/api/v1/libraries/lib-1/scan",
  );
  assertEquals(calls[1].headers.get("X-API-Key"), "k-api-key");
  assertEquals(
    calls[2].url,
    "http://kavita.local:5000/api/Library/scan?libraryId=42",
  );
  assertEquals(
    calls[3].url,
    "http://abs.local:13378/api/libraries/abs-lib/scan",
  );
  assertEquals(calls[3].headers.get("Authorization"), "Bearer abs-token");
});

Deno.test("fetchBundleDetails & refreshDownloadUrl - fails fast on Next.js soft-404 for unmigrated legacy bundles", async () => {
  const origFetch = globalThis.fetch;
  let fetchCount = 0;
  try {
    const soft404Rsc =
      `0:{"P":null}\n1e:E{"digest":"NEXT_HTTP_ERROR_FALLBACK;404"}\n`;
    assertEquals(
      isNextJsSoft404(parseRscStream(new TextEncoder().encode(soft404Rsc))),
      true,
    );

    globalThis.fetch = () => {
      fetchCount++;
      return Promise.resolve(
        new Response(soft404Rsc, {
          status: 200,
          headers: { "content-type": "text/x-component" },
        }),
      );
    };

    // 1. Direct fetchBundleDetails fails on attempt 1 with HTTP 404 (no 4x parse retry)
    await assertRejects(
      () =>
        fetchBundleDetails(
          "https://www.humblebundle.com",
          "DNabs77e4yba",
          new Headers(),
        ),
      Error,
      "HTTP 404 Not Found",
    );
    assertEquals(fetchCount, 1);

    // 2. refreshDownloadUrl converts legacy soft-404 into LegacyUnmigratedError and caches the gameKey
    fetchCount = 0;
    const opts = {
      authToken: "soft404_test_session_token",
      downloadFolder: "/tmp",
    } as Options;
    const legacyItem1: DownloadInfo = {
      bundle: "Humble eBook Bundle 2",
      gameKey: "DNabs77e4yba",
      name: "xkcd: volume 0",
      machineName: "xkcdvolume0",
      fileName: "xkcd volume 0.hd.pdf",
      downloadPath: "/tmp",
      filePath: "/tmp/xkcd volume 0.hd.pdf",
      url: new URL("https://cdn.humble.com/xkcd-volume0-high.pdf"),
      structName: "PDF (HD)",
      date: new Date("2013-07-06T00:00:00Z"),
    };
    const legacyItem2: DownloadInfo = {
      ...legacyItem1,
      name: "Little Brother",
      machineName: "littlebrother",
      fileName: "Little Brother.epub",
      filePath: "/tmp/Little Brother.epub",
    };

    await assertRejects(
      () => refreshDownloadUrl(legacyItem1, opts, true),
      LegacyUnmigratedError,
      "has not been migrated to Humble's new library yet",
    );
    assertEquals(fetchCount, 1);

    // Sibling item in the same unmigrated legacy bundle must fail immediately with 0 extra fetches
    await assertRejects(
      () => refreshDownloadUrl(legacyItem2, opts, true),
      LegacyUnmigratedError,
      "has not been migrated to Humble's new library yet",
    );
    assertEquals(fetchCount, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

Deno.test("refreshDownloadUrl - single-item signed-URL batch timer keeps event loop alive", async () => {
  const script = `
    import { refreshDownloadUrl } from "./utils/web.ts";
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.includes("/home/library/") && init?.method !== "POST") {
        return new Response('<script src="/_next/static/chunks/main.js"></script>', {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (url.includes("/_next/static/chunks/main.js")) {
        return new Response('createServerReference("0123456789abcdef0123456789abcdef01234567",callServer,void 0,findSourceMapURL,"getSignedUrlsForEntitlements")', {
          status: 200,
          headers: { "content-type": "application/javascript" },
        });
      }
      return new Response('0:{"a":"$@1","f":"","b":"build"}\\n1:{"ok":true,"data":{"signedUrls":{"book":{"dl":{"book.cbz":"https://cdn.example.com/signed-book.cbz"}}}}}\\n', {
        status: 200,
        headers: { "content-type": "text/x-component" },
      });
    };
    const url = await refreshDownloadUrl({
      bundle: "Test",
      gameKey: "gk1",
      name: "Book",
      machineName: "book",
      fileName: "book.cbz",
      downloadPath: "/tmp",
      filePath: "/tmp/book.cbz",
      url: new URL("https://www.humblebundle.com/book.cbz"),
      structName: "CBZ",
      entitlementId: "ent_1",
      webFilename: "book.cbz",
      date: new Date(),
    }, { authToken: "ory_kratos_session=test", downloadFolder: "/tmp" }, true);
    console.log("RESOLVED:" + url.href);
  `;
  const out = await new Deno.Command(Deno.execPath(), {
    args: ["eval", script],
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  const stdout = new TextDecoder().decode(out.stdout);
  const stderr = new TextDecoder().decode(out.stderr);
  assertEquals(out.success, true, `Subprocess failed: ${stderr}`);
  assertEquals(
    stdout.includes("RESOLVED:https://cdn.example.com/signed-book.cbz"),
    true,
    `Expected batch timer to fire and resolve URL, got stdout=${stdout} stderr=${stderr}`,
  );
});
