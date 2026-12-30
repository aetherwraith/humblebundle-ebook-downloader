# Humble Bundle Ebook Downloader

A fast, concurrent CLI tool built with [Deno](https://deno.com/) to download and
synchronize ebooks, comics, audiobooks/soundtracks, videos, games, and Humble
Vault (Trove) items from your Humble Bundle account.

## Features

- **Concurrent Downloads & Hashing**: Configurable parallel worker queues for
  fast Next.js RSC Flight metadata fetching, checksum verification, and file
  downloads.
- **Smart Deduplication & Format Prioritization**:
  - **Ebooks & Comics (`ebooks`)**: Prioritizes preferred formats (`cb?` (`cbz`
    → `cbr`) → `epub` → `pdf_hd` → `pdf` → `mobi`) and deduplicates across
    bundles, keeping the newest edition.
  - **Audio (`audio`)**: Prioritizes lossless and preferred audio codecs (`flac`
    → `alac` → `wav` → `aiff` → `m4b` → `m4a` → `aac` → `ogg` → `opus` → `mp3`)
    across soundtracks, audiobooks, and comedy albums.
  - **Videos (`videos`)**: Prioritizes preferred video resolutions (`best`,
    `1080p`, `4k`, etc.) across video courses and stand-up comedy specials while
    preserving subtitle/supplement archives and multi-part downloads.
- **SQLite-First Primary State Store (`library.db`, Schema v5)**: Stores bundles
  (with automatic one-time migration from legacy `bundles.json`,
  `bundles.legacy.json`, `checksums.json`, `troves.json`, and `failed.json`),
  row-level dirty checksums, Vault/Trove history, failed-download cooldowns,
  file revision & upgrade history (`file_history`), cached OpenLibrary metadata
  (`metadata_cache`), and an external-content FTS5 search index in
  `<downloadFolder>/library.db` (SQLite WAL mode) — eliminating multi-megabyte
  JSON rewrites on USB drives while preserving all unmigrated legacy Humble
  orders (`is_legacy = 1`).
- **Validated Resume, Integrity & Signed URL Refresh**: Mints fresh signed CDN
  URLs via Humble's Next.js Server Actions, validates resumable `.part`
  downloads with `If-Range` (`ETag`/`Last-Modified`) sidecars, verifies
  ZIP/EPUB/CBZ archives with pure-Deno IEEE CRC-32 & ZIP64 support
  (`verify --deep`), and audits local media for DRM-encrypted PDFs, broken EPUB
  spines, or corrupt comic images (`audit-media`).
- **Flexible Naming, Per-Bundle Rules & Media Server Sidecars**: Organize by
  Bundle/Product folders, custom `--output-template` (including `{author}`,
  `{series}`, `{isbn}`), or `--human-file-names`, apply per-bundle `rules` in
  `.humblerc.json`, generate rich `.opf` (co-authors, strictly validated ISBN,
  description, real pub date, and OpenLibrary enrichment via `enrich`), `.nfo`
  (`album.nfo` + `<track>.nfo` with MP3 ID3v2 / FLAC Vorbis tags), external or
  in-CBZ embedded `ComicInfo.xml` (`--embed-comic-info`), ComicBookLover `.cbl`
  reading lists (`--reading-list`), Komga/Kavita `series.json`
  (`--series-json`), cover art, `.m3u8` playlists, and archive extraction.
- **OPDS 1.2 / 2.0 + PSE 1.1 Server, Offline HTML Catalog, Calibre & Cold-Backup
  Mirror**: Serve your local library over HTTP with OPDS 1.2, OPDS 2.0 JSON
  (`/opds/v2/catalog.json`), and OPDS Page Streaming Extension (PSE 1.1
  `/opds/pse/<id>/page/<n>` for streaming comic pages to Panels/Chunky/Komga
  clients), optional `--serve-auth`, and interactive `--ui` live status/SSE
  control plane; export a zero-server self-contained `catalog.html`
  (`export --html`); batch-import into local Calibre or Calibre Content Server
  with format-gap merging
  (`calibre-import --calibre-add-formats --calibre-sync-metadata`); re-encode
  oversized `.cbz` pages (`optimize-cbz`); track cross-bundle format upgrades
  (`upgrades`); incrementally mirror libraries + `VACUUM INTO` DB snapshots to
  cold-backup drives (`mirror <destDir>`); backfill metadata offline
  (`sidecars`); protect external USB drives with mount sentinels
  (`--require-existing-cache`); run continuously with `--watch <interval>` (with
  `cookie.txt`/browser cookie hot-reload, `--watch-retry-failed`,
  `--rate-limit-schedule`, `--webhook-on-change`, proactive `<48h` cookie-expiry
  alerts, and native Komga/Kavita/Audiobookshelf scan triggers); pull session
  cookies from local browsers (including Linux GNOME Keyring `v11` and macOS
  Keychain); find/hardlink duplicates (`duplicates --dedup-disk`); export
  `SHA1SUMS`/`MD5SUMS` manifests; self-heal with `doctor --fix`; and roll back
  trashed files with `restore-trash`.
- **Humble Vault (Trove) Support**: Download DRM-free games and items from the
  Humble Choice Vault catalog.

---

## Installation

Ensure you have [Deno](https://deno.com/) installed (v2.x).

### Run Directly

```shell
deno run -A index.ts --help
# Or with minimal permissions (add `sh`/`cmd` for shell hooks, `df`/`powershell` for disk space checks):
deno run --allow-net --allow-read --allow-write --allow-env --allow-run=unzip,tar,df,ps,sh index.ts --help
```

### Install Globally

```shell
deno install --global -A -n humblebundle-ebook-downloader index.ts
```

### Optional External Tools

Core downloading, pure-Deno ZIP/EPUB/CBZ handling, SQLite catalog, OPDS server,
and sidecars require **only Deno**. Install these optional CLI tools if you want
`optimize-cbz`, RAR-based `cbr2cbz`, Linux GNOME Keyring cookie import, or
direct `calibredb` import:

- **Ubuntu / Debian**:
  ```shell
  sudo apt update && sudo apt install -y webp libavif-bin ffmpeg ghostscript poppler-utils qpdf 7zip 7zip-rar libarchive-tools libsecret-tools
  ```
  _(Add `calibre` if you also want `calibredb` for `calibre-import --calibre`.)_
- **Fedora**:
  ```shell
  sudo dnf install -y libwebp-tools libavif-tools ffmpeg-free ghostscript poppler-utils qpdf 7zip libarchive libsecret
  ```
- **Arch Linux**:
  ```shell
  sudo pacman -S --needed libwebp libavif ffmpeg ghostscript poppler qpdf 7zip libarchive libsecret
  ```
- **macOS (Homebrew)**:
  ```shell
  brew install webp libavif ffmpeg ghostscript poppler qpdf sevenzip
  ```
- **Windows (winget)**:
  ```powershell
  winget install Google.Libwebp Gyan.FFmpeg 7zip.7zip ImageMagick.ImageMagick
  ```

| Tool / Package                                                        | Used By                                                                        |
| :-------------------------------------------------------------------- | :----------------------------------------------------------------------------- |
| `cwebp` (`webp`)                                                      | `optimize-cbz --cbz-format webp` (fastest WebP encoder)                        |
| `avifenc` (`libavif-bin`)                                             | `optimize-cbz --cbz-format avif` (fastest AVIF encoder)                        |
| `ffmpeg` / `magick`                                                   | `optimize-cbz --cbz-format jpeg` (and WebP/AVIF fallback)                      |
| `gs` (`ghostscript`) + `pdfinfo` (`poppler-utils`)                    | `optimize-pdf` (downsampling large PDFs while verifying page counts)           |
| `qpdf`                                                                | `optimize-pdf --pdf-preset lossless` (lossless PDF object-stream optimization) |
| `7z` (`7zip` + `7zip-rar`), `bsdtar` (`libarchive-tools`), or `unrar` | `cbr2cbz` for RAR/RAR5 `.cbr` comics                                           |
| `secret-tool` (`libsecret-tools`)                                     | `--cookies-from-browser` Linux GNOME Keyring (`v11`) Chromium decryption       |
| `calibredb` (`calibre`)                                               | `calibre-import --calibre <libDir\|serverUrl>`                                 |

---

## Usage

```shell
humblebundle-ebook-downloader [command] [options]
# or via Deno:
deno run -A index.ts [command] [options]
```

### Commands

| Command                          | Description                                                                                                                                                                          |
| :------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ebooks`                         | Download ebooks and comics with format prioritization (Default)                                                                                                                      |
| `audio`                          | Download soundtracks, audiobooks, and comedy albums with audio format prioritization                                                                                                 |
| `videos` (or `video`)            | Download videos, courses, and comedy specials with video quality prioritization                                                                                                      |
| `all`                            | Download all items matching selected platforms                                                                                                                                       |
| `trove`                          | Download Humble Vault (Trove) catalog items                                                                                                                                          |
| `verify`                         | Re-hash local files from disk to verify integrity against Humble Bundle (`--deep`, `--older-than`, `--sample`)                                                                       |
| `repair`                         | Verify all matching local files from disk and automatically re-download missing or corrupted files                                                                                   |
| `stats` (`list`)                 | Display library breakdown, format statistics, top publishers, storage footprint (`--storage`), and Calibre coverage (`--calibre`)                                                    |
| `bundles`                        | List all purchased bundles with date, key/UUID, matched items, completion status, size, and `--not-in-calibre` filtering                                                             |
| `details [key]`                  | Inspect a bundle's numbered items, formats, sizes, download status, and unredeemed keys                                                                                              |
| `search <query>`                 | Search across all purchased bundles, downloadable items, and unredeemed game keys (SQLite FTS5)                                                                                      |
| `choices [month]`                | List Humble Choice titles for the current month or a specified month slug                                                                                                            |
| `unclaimed`                      | List unclaimed Humble Choice picks, unredeemed third-party keys, and external-link-only items                                                                                        |
| `export`                         | Export `catalog.json`, `catalog.csv`, OPDS 1.2 feed (`--opds`), zero-server offline `catalog.html` (`--html`), portable SQLite snapshot (`--db-snapshot`), and checksums             |
| `serve` (`opds`)                 | Serve local downloaded library over HTTP with OPDS 1.2, OPDS 2.0 JSON, PSE 1.1 comic page streaming, on-the-fly covers, Range, `--serve-auth`, and `--ui`                            |
| `sidecars`                       | Backfill or refresh metadata sidecars (`.opf`, `.nfo`, `ComicInfo.xml`, `--embed-comic-info`, `.cbl` `--reading-list`, `series.json`, covers, playlists) offline                     |
| `calibre-import`                 | Batch-import ebooks/comics into local Calibre or Calibre Content Server (`--calibre`, `--calibre-autoadd`, `--calibre-add-formats`, `--calibre-sync-metadata`)                       |
| `cbr2cbz`                        | Convert local `.cbr` archives to Stored `.cbz` (with optional embedded `ComicInfo.xml` & `--delete-original`)                                                                        |
| `audit-media` (`audit`)          | Audit local PDFs, EPUBs, and CBZs for DRM encryption, broken EPUB spines, corrupt image headers, and suspiciously tiny files                                                         |
| `optimize-cbz` (`shrink-cbz`)    | Re-encode oversized comic pages inside `.cbz` archives to WebP/AVIF/JPEG (`--cbz-format`, `--cbz-quality`, `--cbz-max-height`, `--cbz-min-savings`, `--all-pages`)                   |
| `optimize-pdf` (`shrink-pdf`)    | Downsample/recompress large `.pdf` files via Ghostscript or lossless `qpdf` while keeping vector text & preserving `originalApiHash` (`--pdf-preset`, `--pdf-dpi`, `--pdf-min-size`) |
| `enrich`                         | Enrich ebook `.opf` sidecars with OpenLibrary metadata (authors, subjects, blurbs, publish dates) cached in `library.db`                                                             |
| `mirror <destDir>` (`backup`)    | Incrementally mirror local files, sidecars, and a consistent `VACUUM INTO` snapshot of `library.db` to a cold-backup drive (`--clean`)                                               |
| `upgrades` (`revisions`)         | Report cross-bundle edition/format upgrades and recorded file revision history from `library.db`                                                                                     |
| `history`                        | Display recent command run history recorded in `library.db`                                                                                                                          |
| `duplicates`                     | Find identical files across bundles and optionally replace duplicates with hardlinks (`--dedup-disk`)                                                                                |
| `doctor`                         | Run local health checks on config, cookies, caches, lockfile, and free space (supports `--fix`)                                                                                      |
| `checksums`                      | Calculate and cache checksums of all existing files in the download folder (`--prune`, `--export-sums`)                                                                              |
| `cleanup`                        | Organize files and delete items that are no longer part of your bundles                                                                                                              |
| `cleanupaudio`                   | Clean up audio downloads specifically                                                                                                                                                |
| `cleanupebooks`                  | Clean up ebook downloads specifically                                                                                                                                                |
| `cleanuptrove`                   | Clean up Trove downloads                                                                                                                                                             |
| `cleanupvideos`                  | Clean up video downloads specifically                                                                                                                                                |
| `cleanuptrash`                   | Purge `.trash/` backup files older than `--trash-max-age` days                                                                                                                       |
| `restoretrash` (`restore-trash`) | Restore files from `<downloadFolder>/.trash/` using `.trash/manifest.json` (supports `-s`, `-n`)                                                                                     |
| `completions [shell]`            | Print shell tab-completion script (`bash`, `zsh`, or `fish`)                                                                                                                         |

### Options

| Flag                                         | Alias | Description                                                                                                                                                                                                           | Default                                                |
| :------------------------------------------- | :---- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------- |
| `--download-folder <dir>`                    | `-d`  | Target download directory (**Required**)                                                                                                                                                                              | —                                                      |
| `--auth-token <cookie>`                      | `-t`  | Path to Netscape `cookie.txt` file, `Cookie` header string, or `ory_session_*` cookie                                                                                                                                 | Auto-detected from `cookie.txt`                        |
| `--cookies-from-browser <spec>`              | —     | Import Humble Bundle cookies directly from a local browser profile (`firefox`, `librewolf`, `waterfox`, `floorp`, `zen`, `chrome`, `chromium`, `brave`, `edge`, `vivaldi`, `opera`, optionally `:profile` or `:path`) | —                                                      |
| `--parallel <num>`                           | `-l`  | Maximum concurrent downloads                                                                                                                                                                                          | `5`                                                    |
| `--hash-parallel <num>`                      | —     | Maximum concurrent CPU hashing/verification workers (tune lower on USB drives, higher on NVMe/multi-core CPUs)                                                                                                        | Matches `--parallel`                                   |
| `--require-existing-cache`                   | —     | Abort before syncing/cleaning if `<downloadFolder>` lacks an existing cache or `.humble-dl.mount-id` sentinel (protects unmounted USB/NAS drives)                                                                     | `false`                                                |
| `--bundle-key <key>`                         | `-k`  | Only process specific bundle UUID(s), `group/<uuid>`, legacy gamekey(s), or `/home/library/...` URLs. Repeatable.                                                                                                     | —                                                      |
| `--format <format>`                          | `-f`  | Ebook/comic format priority (`cb?` for `cbz`/`cbr`, or explicit `cbz`, `cbr`, `epub`, `pdf_hd`, `pdf`, `mobi`). Repeatable.                                                                                           | `cb?, epub, pdf_hd, pdf, mobi`                         |
| `--audio-format <fmt>`                       | `-a`  | Audio codec priority (`flac`, `alac`, `wav`, `aiff`, `m4b`, `m4a`, `aac`, `ogg`, `opus`, `mp3`). Repeatable.                                                                                                          | `flac, alac, wav, aiff, m4b, m4a, aac, ogg, opus, mp3` |
| `--platform <platform>`                      | `-p`  | Platform (`ebook`, `audio`, `video`, `comedy`, `windows`, `mac`, `linux`, `android`, `asmjs`, `other`). Repeatable.                                                                                                   | All platforms                                          |
| `--video-quality <quality>`                  | `-q`  | Video quality priority (`best`, `worst`, `4k`/`2160p`, `1440p`, `1080p`, `720p`, `480p`, `360p`, `hd`, `sd`). Repeatable (e.g. `-q 1080p -q best`).                                                                   | `best`                                                 |
| `--filter <pattern>`                         | `-s`  | Case-insensitive substring or regex to filter bundle or item names                                                                                                                                                    | —                                                      |
| `--exclude <pattern>`                        | `-x`  | Case-insensitive substring or regex to exclude bundle or item names                                                                                                                                                   | —                                                      |
| `--publisher <pattern>`                      | —     | Case-insensitive substring or regex to filter items by publisher/author (e.g. `--publisher "O'Reilly"`)                                                                                                               | —                                                      |
| `--since <date>`                             | —     | Only include bundles/items created or updated on or after `<date>` (e.g. `2025-01-01`)                                                                                                                                | —                                                      |
| `--before <date>`                            | —     | Only include bundles/items created or updated on or before `<date>` (e.g. `2025-12-31`)                                                                                                                               | —                                                      |
| `--max-size <size>`                          | `-m`  | Skip files larger than `<size>` (e.g. `500MB`, `2GB`)                                                                                                                                                                 | —                                                      |
| `--min-size <size>`                          | —     | Skip files smaller than `<size>` (e.g. `1MB`, `50KB`)                                                                                                                                                                 | —                                                      |
| `--rate-limit <speed>`                       | `-r`  | Cap total download bandwidth speed across all workers (e.g. `5MB`, `500KB`)                                                                                                                                           | —                                                      |
| `--rate-limit-schedule <spec>`               | —     | Time-of-day bandwidth schedule (`HH:MM-HH:MM=RATE,...`, e.g. `08:00-23:00=2MB,23:00-08:00=0`)                                                                                                                         | —                                                      |
| `--http-timeout <sec>`                       | —     | HTTP request timeout in seconds for API metadata calls (`0` disables)                                                                                                                                                 | `30`                                                   |
| `--stall-timeout <sec>`                      | —     | Abort and retry a download stream if no bytes arrive for `<sec>` seconds (`0` disables)                                                                                                                               | `60`                                                   |
| `--output-template <tpl>`                    | —     | Custom path template using `{bundle}`, `{publisher}`, `{author}`, `{series}`, `{isbn}`, `{product}`, `{title}`, `{platform}`, `{format}`, `{ext}`, `{year}`, `{month}`, `{day}`, `{date}`, `{gamekey}`, `{filename}`  | —                                                      |
| `--preserve-mtime`                           | —     | Set downloaded file modification timestamps to their Humble Bundle publication/upload date                                                                                                                            | `false`                                                |
| `--extract`                                  | —     | Automatically extract downloaded `.zip` (pure Deno, zero external dependencies) and `.tar.*` archives into subdirectories                                                                                             | `false`                                                |
| `--extract-clean`                            | —     | Delete the source archive after `--extract` succeeds                                                                                                                                                                  | `false`                                                |
| `--playlists`                                | —     | Generate `.m3u8` playlists in folders containing downloaded audio tracks                                                                                                                                              | `false`                                                |
| `--opf`                                      | —     | Generate Calibre / Komga / Kavita `.opf` metadata sidecars alongside downloads                                                                                                                                        | `false`                                                |
| `--nfo`                                      | —     | Generate Kodi / Jellyfin / Plex `.nfo` metadata sidecars for audio (`<album>`) and video (`<movie>`) downloads                                                                                                        | `false`                                                |
| `--comic-info`                               | —     | Generate Komga / Kavita / Mylar `ComicInfo.xml` (`<stem>.xml`) sidecars alongside `.cbz`/`.cbr` comic downloads                                                                                                       | `false`                                                |
| `--embed-comic-info`                         | —     | Embed `ComicInfo.xml` directly inside `.cbz` archives in pure Deno (no recompression) in addition to writing `<stem>.xml`                                                                                             | `false`                                                |
| `--series-json`                              | —     | Generate Komga / Kavita folder-level `series.json` metadata sidecars inside bundle/series folders                                                                                                                     | `false`                                                |
| `--fix`                                      | —     | Auto-repair stale dead-PID lockfiles, orphaned `.part`/`.part.meta`/`.tmp` files, and back up corrupt JSON during `doctor`                                                                                            | `false`                                                |
| `--port <port>`                              | —     | TCP port for the built-in `serve` OPDS 1.2 + local library HTTP server                                                                                                                                                | `8080`                                                 |
| `--host <addr>`                              | —     | Bind address for the built-in `serve` HTTP server (use `0.0.0.0` for LAN access)                                                                                                                                      | `127.0.0.1`                                            |
| `--serve-auth <cred>`                        | —     | Require HTTP Basic (`user:pass`) or Bearer (`token`) authentication on the `serve` HTTP/OPDS server                                                                                                                   | —                                                      |
| `--ui`                                       | —     | Enable the interactive Web Control Plane (`/api/status`, `/api/events` SSE, live cookie upload, and one-click `Verify`/`Repair`/`Sync`/`Sidecars` job triggers) on `serve`                                            | `false`                                                |
| `--covers`                                   | —     | Download cover art images (`.jpg`/`.png`) alongside items (or extract embedded covers from EPUB/CBZ when `icon` is omitted)                                                                                           | `false`                                                |
| `--diff`                                     | —     | Print a summary of new/migrated bundles, new/changed files, and files to remove/trash before syncing                                                                                                                  | `false`                                                |
| `--backup-replaced`                          | —     | Move deleted files into `<downloadFolder>/.trash/` instead of permanently deleting them during cleanup                                                                                                                | `false`                                                |
| `--torrent`                                  | —     | Download `.torrent` files instead of direct web downloads when available                                                                                                                                              | `false`                                                |
| `--bundle-folders` / `--no-bundle-folders`   | `-b`  | Organize downloads into bundle folders                                                                                                                                                                                | `true`                                                 |
| `--product-folders` / `--no-product-folders` | —     | Organize downloads into subproduct folders                                                                                                                                                                            | `true`                                                 |
| `--human-file-names`                         | —     | Rename files using human-readable item titles                                                                                                                                                                         | `false`                                                |
| `--dedup` / `--no-dedup`                     | —     | Deduplicate downloads across bundles                                                                                                                                                                                  | `true`                                                 |
| `--link-duplicates`                          | —     | Hardlink (or copy) already-verified identical local files instead of re-downloading under `--no-dedup`                                                                                                                | `false`                                                |
| `--deep`                                     | —     | Validate binary headers/trailers (`.pdf`, `.epub`, `.cbz`, `.cbr`, `.zip`, `.mobi`, `.flac`, `.mp3`, `.ogg`, `.mp4`, `.wav`, etc.) during `verify` and `repair`                                                       | `false`                                                |
| `--strict-checksums`                         | —     | Fail download and remove `.part` file if computed MD5/SHA1 mismatches API checksum                                                                                                                                    | `false`                                                |
| `--external-links`                           | —     | Write `.url` shortcut sidecars for external-link-only items during download/sync                                                                                                                                      | `false`                                                |
| `--trash-max-age <days>`                     | —     | Maximum age in days for `.trash/` files purged by `cleanuptrash`                                                                                                                                                      | `30`                                                   |
| `--prune`                                    | —     | Remove missing-file entries from `checksums.json` during `checksums`                                                                                                                                                  | `false`                                                |
| `--dedup-disk`                               | —     | Replace duplicate files on disk with hardlinks to save space (for `duplicates`)                                                                                                                                       | `false`                                                |
| `--export-sums <algo>`                       | —     | Export GNU coreutils `SHA1SUMS` and/or `MD5SUMS` manifests (`sha1`, `md5`, or `both`)                                                                                                                                 | —                                                      |
| `--watch <interval>`                         | —     | Run continuously in watch/daemon mode at this interval (e.g. `30m`, `6h`, `1d`; minimum `1m`) with automatic `--update` on cycle 2+                                                                                   | —                                                      |
| `--watch-retry-failed`                       | —     | In `--watch` mode, automatically retry due transient failures in `failed.json` while skipping permanent/cooling-down errors                                                                                           | `false`                                                |
| `--field <cols>`                             | —     | Select specific output columns for `bundles` (`key`, `name`, `date`, `size`, `downloaded`, `total`, `claimed`, `legacy`)                                                                                              | —                                                      |
| `--items <ranges>`                           | `-i`  | Select specific 1-based item indices or ranges to download (e.g. `-i 1,3,5-10`)                                                                                                                                       | —                                                      |
| `--webhook <url>`                            | —     | POST a completion payload to `<url>` upon sync/repair completion (plus proactive `<48h` cookie-expiry alerts)                                                                                                         | —                                                      |
| `--webhook-on-change`                        | —     | Only send completion `--webhook` when files were downloaded, moved, extracted, removed, or failed                                                                                                                     | `false`                                                |
| `--webhook-format <fmt>`                     | —     | Payload format for `--webhook`: `generic`, `discord`, `slack`, `ntfy`, or `gotify`                                                                                                                                    | `generic`                                              |
| `--webhook-header <header>`                  | —     | Custom HTTP header for `--webhook` and media server notifications in `"Name: Value"` format (repeatable)                                                                                                              | —                                                      |
| `--notify-komga <spec>`                      | —     | Trigger a Komga library scan after new downloads (`url\|libraryId\|apiKey`)                                                                                                                                           | —                                                      |
| `--notify-kavita <spec>`                     | —     | Trigger a Kavita library scan after new downloads (`url\|libraryId\|apiKey`)                                                                                                                                          | —                                                      |
| `--notify-abs <spec>`                        | —     | Trigger an Audiobookshelf library scan after new downloads (`url\|libraryId\|token`)                                                                                                                                  | —                                                      |
| `--on-download <cmd>`                        | —     | Shell command run after each completed download (supports `{file}`, `{dir}`, `{bundle}`, `{product}`, `{format}` and `HB_*` env vars)                                                                                 | —                                                      |
| `--post-sync <cmd>`                          | —     | Shell command run after sync/repair completes (supports `{folder}`, `{downloaded}`, `{failed}`, `{command}` and `HB_*` env vars)                                                                                      | —                                                      |
| `--retry-failed`                             | —     | Only process items recorded in `<downloadFolder>/failed.json` from a previous failed run                                                                                                                              | `false`                                                |
| `--retries <num>`                            | —     | Maximum retry attempts for failed downloads and API calls                                                                                                                                                             | `3`                                                    |
| `--limit <num>`                              | —     | Maximum number of files to download in a single run                                                                                                                                                                   | —                                                      |
| `--max-bytes <size>`                         | —     | Maximum total bytes to download in a single run (e.g. `500MB`, `5GB`)                                                                                                                                                 | —                                                      |
| `--min-free-space <size>`                    | —     | Stop queuing downloads if free disk space would drop below `<size>` (e.g. `5GB`, `500MB`)                                                                                                                             | —                                                      |
| `--opds`                                     | —     | Also generate a static OPDS 1.2 XML catalog feed (`opds.xml`) during `export`                                                                                                                                         | `false`                                                |
| `--html`                                     | —     | Also generate a zero-server self-contained offline HTML catalog (`catalog.html`) during `export`                                                                                                                      | `false`                                                |
| `--reading-list`                             | —     | Generate ComicBookLover `.cbl` reading lists per comic bundle (for Komga, Kavita, Mylar, YACReader)                                                                                                                   | `false`                                                |
| `--db-snapshot <path>`                       | —     | Write a compact, single-file offline SQLite snapshot via `VACUUM INTO` during `export`                                                                                                                                | —                                                      |
| `--calibre <libDir\|url>`                    | —     | Read Calibre `metadata.db` read-only (`stats --calibre`) or batch-import via `calibredb` (`calibre-import`, supports `http://host:8080/#Library`)                                                                     | —                                                      |
| `--not-in-calibre <libDir>`                  | —     | Filter `bundles` output to bundles with items missing from this Calibre library                                                                                                                                       | —                                                      |
| `--calibre-autoadd <dir>`                    | —     | Copy newly downloaded/updated books + `.opf`/cover sidecars into a Calibre Auto-Add watched folder (`calibre-import` or post-sync)                                                                                    | —                                                      |
| `--calibre-add-formats`                      | —     | Merge missing ebook formats onto existing Calibre books via `calibredb add_format` during `calibre-import`                                                                                                            | `false`                                                |
| `--calibre-sync-metadata`                    | —     | Push `.opf` sidecars / unique Humble identifiers / bundle tags into Calibre via `calibredb set_metadata` during `calibre-import`                                                                                      | `false`                                                |
| `--calibre-user <user>`                      | —     | Username for Calibre Content Server (`--calibre http://host:8080/#Library`)                                                                                                                                           | —                                                      |
| `--calibre-password <pass>`                  | —     | Password for Calibre Content Server (`--calibre http://host:8080/#Library`)                                                                                                                                           | —                                                      |
| `--cbz-format <fmt>`                         | —     | Target image codec for `optimize-cbz`: `webp`, `jpeg`, or `avif`                                                                                                                                                      | `webp`                                                 |
| `--cbz-quality <1-100>`                      | —     | Target image quality for `optimize-cbz`                                                                                                                                                                               | `82`                                                   |
| `--cbz-min-savings <pct>`                    | —     | Minimum percentage size reduction required before replacing a `.cbz` in `optimize-cbz`                                                                                                                                | `10`                                                   |
| `--cbz-max-height <px>`                      | —     | Downscale comic pages taller than `<px>` pixels (preserving aspect ratio, never upscaling; e.g. `2000` or `2400`) during `optimize-cbz`                                                                               | —                                                      |
| `--all-pages`                                | —     | Also re-encode already-lossy comic pages (e.g. `.jpg` → `.webp`/`.avif`) during `optimize-cbz` (default only converts lossless PNG/BMP/TIFF)                                                                          | `false`                                                |
| `--pdf-preset <preset>`                      | —     | Optimization preset for `optimize-pdf`: `screen`, `ebook` (150 DPI), `printer` (300 DPI), `prepress`, or `lossless` (`qpdf`)                                                                                          | `ebook`                                                |
| `--pdf-dpi <72-600>`                         | —     | Override embedded image target DPI during `optimize-pdf` (e.g. `200` for high-DPI tablets)                                                                                                                            | —                                                      |
| `--pdf-min-size <size>`                      | —     | Minimum `.pdf` file size to optimize in `optimize-pdf` (skips small text PDFs)                                                                                                                                        | `20MB`                                                 |
| `--pdf-min-savings <pct>`                    | —     | Minimum percentage size reduction required before replacing a `.pdf` in `optimize-pdf`                                                                                                                                | `15`                                                   |
| `--clean`                                    | —     | Remove orphaned files in destination directory no longer present in the source library (`mirror --clean`)                                                                                                             | `false`                                                |
| `--storage`                                  | —     | Show detailed storage footprint & duplicate overlap audit by bundle, publisher, and format (`stats --storage`)                                                                                                        | `false`                                                |
| `--older-than <dur>`                         | —     | Incremental bitrot scrubbing: skip files verified more recently than `<dur>` (e.g. `30d`, `12h`) during `verify`                                                                                                      | —                                                      |
| `--sample <pct>`                             | —     | Incremental bitrot scrubbing: verify `<pct>`% (1–100) of least-recently-verified files during `verify`                                                                                                                | —                                                      |
| `--overwrite`                                | —     | Force overwriting existing outputs (`sidecars`, `cbr2cbz`, `calibre-import`)                                                                                                                                          | `false`                                                |
| `--delete-original`                          | —     | Remove source `.cbr` file after successful verified conversion (`cbr2cbz`)                                                                                                                                            | `false`                                                |
| `--sort <order>`                             | —     | Sort order for downloads (`size`, `date`, `name`)                                                                                                                                                                     | `size`                                                 |
| `--config <path>`                            | `-c`  | Path to a JSON config file (overrides `.humblerc.json` / `HUMBLE_CONFIG`)                                                                                                                                             | —                                                      |
| `--profile <name>`                           | —     | Named configuration profile from `"profiles"` in `.humblerc.json` (e.g. `--profile comics`)                                                                                                                           | —                                                      |
| `--check-auth`                               | —     | Verify Humble Bundle session/cookie validity (with cookie expiry info) and exit (`0`=valid, `2`=auth invalid/expired)                                                                                                 | `false`                                                |
| `--update`                                   | `-u`  | Incrementally fetch new orders/bundles and update `library.db`                                                                                                                                                        | `false`                                                |
| `--force-update`                             | —     | Force full refresh of all bundle metadata from API                                                                                                                                                                    | `false`                                                |
| `--show-config`                              | —     | Print resolved effective configuration (with secrets redacted) and exit                                                                                                                                               | `false`                                                |
| `--version`                                  | `-V`  | Print application version and exit                                                                                                                                                                                    | `false`                                                |
| `--dry-run`                                  | `-n`  | Preview downloads and cleanups without modifying files on disk                                                                                                                                                        | `false`                                                |
| `--json`                                     | `-j`  | Output command results and run summary as machine-readable JSON                                                                                                                                                       | `false`                                                |
| `--verbose`                                  | `-v`  | Show detailed debug and diagnostic logs in the terminal                                                                                                                                                               | `false`                                                |
| `--log-file <path>`                          | —     | Custom file path for detailed logs                                                                                                                                                                                    | `<downloadFolder>/humblebundle.log`                    |
| `--help`                                     | `-h`  | Output usage information                                                                                                                                                                                              | —                                                      |

---

## Configuration & Environment Variables

In addition to CLI flags, default options can be configured via `.humblerc.json`
in your working directory or `HUMBLE_*` environment variables
(`HUMBLE_DOWNLOAD_FOLDER`, `HUMBLE_AUTH_TOKEN`, `HUMBLE_PARALLEL`,
`HUMBLE_FORMAT`, `HUMBLE_AUDIO_FORMAT`, `HUMBLE_PLATFORM`,
`HUMBLE_VIDEO_QUALITY`, `HUMBLE_OPF`, `HUMBLE_COVERS`, `HUMBLE_VERBOSE`, etc.).
Priority order is:

`CLI flags > HUMBLE_* environment variables > .humblerc.json > defaults`

### Per-Bundle Rules (`.humblerc.json`)

You can configure a `rules` array in `.humblerc.json` (or inside any named
profile) to override formats, deduplication, output templates, and sidecars per
bundle, publisher, or subproduct in a single sync pass (first matching rule
wins):

```json
{
  "downloadFolder": "/media/books",
  "rules": [
    {
      "match": "image comics|dark horse|idw",
      "format": ["cb?", "pdf_hd"],
      "comicInfo": true,
      "covers": true,
      "outputTemplate": "Comics/{bundle}/{product}.{ext}"
    },
    {
      "match": "o'reilly|no starch|pragmatic",
      "format": ["epub", "pdf"],
      "dedup": false,
      "opf": true
    }
  ]
}
```

---

## Authentication

Authentication is required to access your Humble Bundle library:

1. **Direct Browser Cookie Import (Zero-Export)**:
   - Pass `--cookies-from-browser firefox` (or `librewolf`, `waterfox`,
     `floorp`, `zen`, `chrome`, `chromium`, `brave`, `edge`, `vivaldi`, `opera`,
     optionally with `:profile` or `:/path/to/db`).
   - Copies the browser's cookie SQLite database to a temporary directory before
     reading so live browsers are never locked. Supports Linux Chromium `v10`
     (`peanuts`) and `v11` (GNOME Keyring via `secret-tool`), plus macOS
     Keychain (`security find-generic-password`), natively via Web Crypto. On
     Windows Chromium (DPAPI), use Firefox or `cookie.txt`.
2. **Cookie File Export**:
   - Log in to
     [humblebundle.com/home/library](https://www.humblebundle.com/home/library)
     in your browser.
   - Export your `humblebundle.com` cookies using an extension like _Get
     cookies.txt LOCALLY_ (or copy the `Cookie:` request header from DevTools →
     Network on `/home/library`).
   - Save the file as `cookie.txt` in the project directory (or pass
     `-t /path/to/cookie.txt`). All `.humblebundle.com` session cookies
     (`ory_session_*`, etc.) are parsed automatically.
3. **Inline Cookie / Token**:
   - Open Developer Tools (`F12` or `Ctrl+Shift+I`) on
     `https://www.humblebundle.com/home/library`.
   - Under Application / Storage → Cookies, copy `ory_session_<id>=<value>` (or
     the full `Cookie` header) and pass it via `-t` / `--auth-token`.

---

## Storage Architecture (v5 SQLite-First)

The downloader stores its primary state inside `<downloadFolder>/library.db`
(SQLite WAL mode + external-content FTS5):

- **`bundles` & `items` + `items_fts`**: Cached Humble Bundle metadata (`RSC: 1`
  Flight streams + `filterUserLibrary`), updated incrementally per bundle in WAL
  mode, preserving unmigrated legacy orders (`is_legacy = 1`).
- **`checksums`**: Row-level SHA-1/MD5/size/mtime/embedded-CBZ state flushed in
  tiny WAL transactions (zero multi-MB JSON rewrites).
- **`troves`**: Active and retired (`retired = 1`) Humble Vault catalog items.
- **`failed_downloads`**: Failure history with permanent vs transient cooldown
  tracking for `--retry-failed` and `--watch-retry-failed`.
- **Automatic v4 → v5 Migration**: Existing v4 JSON caches (`bundles.json`,
  `bundles.legacy.json`, `checksums.json`, `troves.json`, `troves.archive.json`,
  `failed.json`) are imported automatically on first run without data loss.
- **`.humble-dl.mount-id`**: Volume mount sentinel written on successful syncs
  to guard against unmounted USB/NAS drives under `--require-existing-cache`.

---

## Roadmap

- **Web / Desktop GUI (`gui` command)**:
  - Decouple options validation ([utils/options.ts](utils/options.ts)),
    progress/log streaming
    ([utils/progressWrapper.ts](utils/progressWrapper.ts)), and core run
    orchestration ([index.ts](index.ts)) from terminal-only APIs (`Deno.exit`,
    ANSI bars).
  - Add a lightweight local web UI (`Deno.serve` + WebSocket/SSE progress
    stream) with interactive bundle/item browsing, cover previews, cookie
    import, and one-click `verify`/`clean`/`dry-run` controls—preserving
    single-binary `deno compile` support with an optional native webview wrapper
    later.

---

## Development & Testing

Run formatting, type checks, lints, tests, or compile a standalone binary with
Deno tasks:

```shell
# Run full CI check (fmt, check, lint, test)
deno task ci

# Run all unit tests
deno task test

# Run TypeScript type check
deno task check

# Build standalone binary
deno task build
```

---

## License

See [LICENSE.md](LICENSE.md).
