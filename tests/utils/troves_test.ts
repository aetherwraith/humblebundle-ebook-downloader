import { assertEquals } from "@std/assert";
import { filterTroves } from "../../utils/troves.ts";
import { Trove } from "../../types/trove.ts";
import { Options, Totals } from "../../types/general.ts";
import { MultiBarWrapper } from "../../utils/progressWrapper.ts";

Deno.test("filterTroves - empty list returns empty array", () => {
  const troves: Trove[] = [];
  const options: Options = {
    platform: ["windows"],
    downloadFolder: "/tmp",
    dedup: true,
    bundleFolders: true,
    productFolders: true,
    humanFileNames: false,
    parallel: 5,
    format: [],
    videoQuality: ["best"],
    authToken: "test",
  };
  const totals: Totals = {
    bundles: 0,
    checksums: 0,
    checksumsLoaded: 0,
    hashErrors: 0,
    preFilteredDownloads: 0,
    filteredDownloads: 0,
    removedFiles: 0,
    removedChecksums: 0,
    downloads: 0,
    doneDownloads: 0,
  };
  const progress = {
    log: () => {},
  } as unknown as MultiBarWrapper;

  const result = filterTroves(troves, options, totals, progress);
  assertEquals(result, []);
  assertEquals(totals.filteredDownloads, 0);
});

Deno.test("filterTroves - filters out platforms not selected", () => {
  const troves: Trove[] = [
    {
      machine_name: "test_game",
      "hero-marketing-blurb": null,
      "hero-background-image": null,
      image: "",
      "human-name": "Test Game",
      logo: null,
      "all-access": true,
      "trove-showcase-css": null,
      "youtube-link": null,
      "humble-original": false,
      developers: [],
      "background-color": null,
      "marketing-blurb": "",
      publishers: null,
      downloads: {
        windows: {
          uploaded_at: 1000,
          name: "test.zip",
          url: { web: "test.zip", bittorrent: "" },
          timestamp: 1000,
          machine_name: "test_win",
          file_size: 500,
          small: 0,
          size: "500B",
          md5: "abc",
        },
      },
      "description-text": "",
      "date-added": 1000,
      "background-image": null,
      popularity: 1,
      "hero-character-image": null,
      "hero-game-logo": null,
      "carousel-content": { thumbnail: [], screenshot: [] },
      "date-ended": 0,
      trove_category: "",
      "is-client-hero": null,
    },
  ];

  // Selected platform is Linux, while trove only has Windows
  const options: Options = {
    platform: ["linux"],
    downloadFolder: "/tmp",
    dedup: true,
    bundleFolders: true,
    productFolders: true,
    humanFileNames: false,
    parallel: 5,
    format: [],
    videoQuality: ["best"],
    authToken: "test",
  };
  const totals: Totals = {
    bundles: 0,
    checksums: 0,
    checksumsLoaded: 0,
    hashErrors: 0,
    preFilteredDownloads: 0,
    filteredDownloads: 0,
    removedFiles: 0,
    removedChecksums: 0,
    downloads: 0,
    doneDownloads: 0,
  };
  const progress = {
    log: () => {},
  } as unknown as MultiBarWrapper;

  const result = filterTroves(troves, options, totals, progress);
  assertEquals(result.length, 0);
});

Deno.test("filterTroves - populates webFilename lazily without network calls", async () => {
  const troves: Trove[] = [
    {
      machine_name: "test_game",
      "hero-marketing-blurb": null,
      "hero-background-image": null,
      image: "",
      "human-name": "Test Game",
      logo: null,
      "all-access": true,
      "trove-showcase-css": null,
      "youtube-link": null,
      "humble-original": false,
      developers: [],
      "background-color": null,
      "marketing-blurb": "",
      publishers: null,
      downloads: {
        windows: {
          uploaded_at: 1700000000,
          name: "test.zip",
          url: { web: "folder/test_installer.zip", bittorrent: "" },
          timestamp: 1700000000,
          machine_name: "test_win",
          file_size: 500,
          small: 0,
          size: "500B",
          md5: "abc",
        },
      },
      "description-text": "",
      "date-added": 1700000000,
      "background-image": null,
      popularity: 1,
      "hero-character-image": null,
      "hero-game-logo": null,
      "carousel-content": { thumbnail: [], screenshot: [] },
      "date-ended": 0,
      trove_category: "",
      "is-client-hero": null,
    },
  ];

  const options: Options = {
    platform: ["windows"],
    downloadFolder: "/tmp/trove",
    dedup: true,
    bundleFolders: true,
    productFolders: true,
    humanFileNames: false,
    parallel: 5,
    format: [],
    videoQuality: ["best"],
    authToken: "test",
  };
  const totals: Totals = {
    bundles: 0,
    checksums: 0,
    checksumsLoaded: 0,
    hashErrors: 0,
    preFilteredDownloads: 0,
    filteredDownloads: 0,
    removedFiles: 0,
    removedChecksums: 0,
    downloads: 0,
    doneDownloads: 0,
  };
  const progress = { log: () => {} } as unknown as MultiBarWrapper;

  const result = await filterTroves(troves, options, totals, progress);
  assertEquals(result.length, 1);
  assertEquals(result[0].fileName, "test_installer.zip");
  assertEquals(result[0].webFilename, "folder/test_installer.zip");
  assertEquals(result[0].date.getFullYear(), 2023);
});

Deno.test("filterTroves - includes multi-struct variants and respects --torrent", () => {
  const troves: Trove[] = [
    {
      machine_name: "multi_game",
      "hero-marketing-blurb": null,
      "hero-background-image": null,
      image: "",
      "human-name": "Multi Game",
      logo: null,
      "all-access": true,
      "trove-showcase-css": null,
      "youtube-link": null,
      "humble-original": false,
      developers: [],
      "background-color": null,
      "marketing-blurb": "",
      publishers: null,
      downloads: {
        windows: {
          uploaded_at: 1700000000,
          name: "64-bit",
          url: {
            web: "multi_64.zip",
            bittorrent: "multi_64.zip.torrent",
          },
          timestamp: 1700000000,
          machine_name: "multi_win64",
          file_size: 200,
          small: 0,
          size: "200B",
          md5: "aaa",
        },
        windows_1: {
          uploaded_at: 1700000000,
          name: "32-bit",
          url: { web: "multi_32.zip", bittorrent: "" },
          timestamp: 1700000000,
          machine_name: "multi_win32",
          file_size: 100,
          small: 0,
          size: "100B",
          md5: "bbb",
        },
      },
      "description-text": "",
      "date-added": 1700000000,
      "background-image": null,
      popularity: 1,
      "hero-character-image": null,
      "hero-game-logo": null,
      "carousel-content": { thumbnail: [], screenshot: [] },
      "date-ended": 0,
      trove_category: "",
      "is-client-hero": null,
    },
  ];
  const options: Options = {
    platform: ["windows"],
    downloadFolder: "/tmp",
    dedup: true,
    bundleFolders: true,
    productFolders: true,
    humanFileNames: false,
    torrent: true,
    parallel: 5,
    format: [],
    videoQuality: ["best"],
    authToken: "test",
  };
  const totals: Totals = {
    bundles: 0,
    checksums: 0,
    checksumsLoaded: 0,
    hashErrors: 0,
    preFilteredDownloads: 0,
    filteredDownloads: 0,
    removedFiles: 0,
    removedChecksums: 0,
    downloads: 0,
    doneDownloads: 0,
  };
  const progress = { log: () => {} } as unknown as MultiBarWrapper;

  const result = filterTroves(troves, options, totals, progress);
  assertEquals(result.length, 2);
  assertEquals(result.map((r) => r.fileName), [
    "multi_64.zip.torrent",
    "multi_32.zip",
  ]);

  const humanResult = filterTroves(
    troves,
    { ...options, torrent: false, humanFileNames: true },
    totals,
    progress,
  );
  assertEquals(humanResult.length, 2);
  assertEquals(humanResult.map((r) => r.fileName), [
    "Multi Game (64-bit).zip",
    "Multi Game (32-bit).zip",
  ]);
});

Deno.test("filterTroves - disambiguates multi-platform humanFileNames", () => {
  const troves: Trove[] = [
    {
      "human-name": "Cross Platform Game",
      machine_name: "cross_platform_trove",
      "date-added": 1700000000,
      downloads: {
        windows: {
          name: "ZIP",
          machine_name: "cp_win",
          file_size: 1000,
          url: { web: "https://example.com/cp_win.zip", bittorrent: "" },
          uploaded_at: 1700000000,
          timestamp: 1700000000,
          small: 0,
          size: "1 KB",
        },
        linux: {
          name: "ZIP",
          machine_name: "cp_linux",
          file_size: 1100,
          url: { web: "https://example.com/cp_linux.zip", bittorrent: "" },
          uploaded_at: 1700000000,
          timestamp: 1700000000,
          small: 0,
          size: "1.1 KB",
        },
      },
    } as unknown as Trove,
  ];
  const progress = { log: () => {} } as unknown as MultiBarWrapper;
  const totals: Totals = {
    bundles: 0,
    checksums: 0,
    checksumsLoaded: 0,
    hashErrors: 0,
    preFilteredDownloads: 0,
    filteredDownloads: 0,
    removedFiles: 0,
    removedChecksums: 0,
    downloads: 0,
    doneDownloads: 0,
  };
  const res = filterTroves(
    troves,
    {
      downloadFolder: "/tmp",
      platform: ["windows", "linux"],
      humanFileNames: true,
    } as Options,
    totals,
    progress,
  );
  assertEquals(
    res.map((r) => r.fileName).sort(),
    [
      "Cross Platform Game (linux).zip",
      "Cross Platform Game (windows).zip",
    ],
  );
});

Deno.test("filterTroves - disambiguates same-platform variants sharing identical download.name under --human-file-names", () => {
  const troves: Trove[] = [
    {
      machine_name: "dup_name_game",
      "human-name": "Dup Name Game",
      "date-added": 1700000000,
      downloads: {
        windows: {
          uploaded_at: 1700000000,
          name: "ZIP",
          url: { web: "part1.zip" },
          timestamp: 1700000000,
          machine_name: "dup_win_1",
          file_size: 100,
          small: 0,
          size: "100B",
        },
        windows_1: {
          uploaded_at: 1700000000,
          name: "ZIP",
          url: { web: "part2.zip" },
          timestamp: 1700000000,
          machine_name: "dup_win_2",
          file_size: 100,
          small: 0,
          size: "100B",
        },
      },
    } as unknown as Trove,
  ];
  const progress = { log: () => {} } as unknown as MultiBarWrapper;
  const totals: Totals = {
    bundles: 0,
    checksums: 0,
    checksumsLoaded: 0,
    hashErrors: 0,
    preFilteredDownloads: 0,
    filteredDownloads: 0,
    removedFiles: 0,
    removedChecksums: 0,
    downloads: 0,
    doneDownloads: 0,
  };
  const res = filterTroves(
    troves,
    {
      downloadFolder: "/tmp",
      platform: ["windows"],
      humanFileNames: true,
    } as Options,
    totals,
    progress,
  );
  assertEquals(res.length, 2);
});
