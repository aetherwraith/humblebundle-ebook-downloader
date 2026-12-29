import { dirname, extname, relative, resolve } from "@std/path";
import { COVER_EXTENSIONS } from "./checksums.ts";
import { writeFileAtomic, writeJsonFile } from "./fsStore.ts";
import { stripFileExtension } from "./generic.ts";
import { buildOpdsFeedXml, encodePosixPath } from "./opdsFeed.ts";
import { DownloadInfo } from "../types/general.ts";

const COVER_EXT_SET = new Set(COVER_EXTENSIONS);

export function escapeCsvCell(val: unknown): string {
  const s = String(val ?? "");
  return `"${s.replaceAll('"', '""')}"`;
}

/**
 * Discovers local cover art sidecars using one `Deno.readDir` per unique parent folder
 * (50-100x fewer syscalls on USB/NAS mounts than probing 6 extensions x N items).
 */
export async function discoverLocalCovers(
  items: DownloadInfo[],
): Promise<Map<DownloadInfo, string>> {
  const itemsByDir = new Map<string, DownloadInfo[]>();
  for (const d of items) {
    const dir = dirname(resolve(d.filePath));
    let list = itemsByDir.get(dir);
    if (!list) {
      list = [];
      itemsByDir.set(dir, list);
    }
    list.push(d);
  }

  const found = new Map<DownloadInfo, string>();
  const dirs = [...itemsByDir.keys()];
  const BATCH = 16;
  for (let i = 0; i < dirs.length; i += BATCH) {
    const batch = dirs.slice(i, i + BATCH);
    await Promise.all(
      batch.map(async (dir) => {
        const coversByStem = new Map<string, string>();
        try {
          for await (const entry of Deno.readDir(dir)) {
            if (!entry.isFile) continue;
            const ext = extname(entry.name).toLowerCase();
            if (!COVER_EXT_SET.has(ext)) continue;
            const stemLower = stripFileExtension(entry.name).toLowerCase();
            if (!coversByStem.has(stemLower)) {
              coversByStem.set(stemLower, resolve(dir, entry.name));
            }
          }
        } catch {
          return;
        }
        if (coversByStem.size === 0) return;
        for (const d of itemsByDir.get(dir) ?? []) {
          const itemStemLower = stripFileExtension(d.fileName).toLowerCase();
          const cover = coversByStem.get(itemStemLower);
          if (cover) found.set(d, cover);
        }
      }),
    );
  }
  return found;
}

/**
 * Generates a zero-server, self-contained offline HTML catalog (`catalog.html`)
 * that opens directly via `file://` with live client-side search, bundle/publisher/format
 * facet filters, relative links, cover thumbnails, and `localStorage` reading bookmarks.
 */
export async function exportHtmlCatalog(
  items: DownloadInfo[],
  downloadFolder: string,
  opts: {
    title?: string;
    localCovers?: ReadonlyMap<DownloadInfo, string>;
  } = {},
): Promise<string> {
  const rootDir = resolve(downloadFolder);
  const title = opts.title ?? "Humble Bundle Offline Library";
  const localCovers = opts.localCovers ?? (await discoverLocalCovers(items));

  const payload = items.map((d) => {
    const relPath = relative(rootDir, resolve(d.filePath)).replaceAll(
      "\\",
      "/",
    );
    const coverPath = localCovers.get(d);
    const coverRel = coverPath
      ? relative(rootDir, resolve(coverPath)).replaceAll("\\", "/")
      : "";
    return {
      id: `${d.gameKey || ""}:${d.machineName || d.fileName}`,
      n: d.name || d.fileName,
      b: d.bundle || "Humble Bundle",
      p: d.publisher || "",
      f: d.structName || extname(d.fileName).replace(/^\./, "").toUpperCase(),
      s: d.file_size ?? 0,
      d: d.date && !isNaN(d.date.getTime())
        ? d.date.toISOString().slice(0, 10)
        : "",
      h: encodePosixPath(relPath),
      c: coverRel ? encodePosixPath(coverRel) : "",
    };
  });

  // Escape `</script>` and HTML-unsafe chars in embedded JSON
  const safeJson = JSON.stringify(payload)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const safeTitle = title
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${safeTitle}</title>
<style>
  :root { color-scheme: light dark; --bg: #fafafa; --card: #fff; --fg: #1f2328; --muted: #59636e; --border: #d0d7de; --accent: #0969da; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #0d1117; --card: #161b22; --fg: #e6edf3; --muted: #8b949e; --border: #30363d; --accent: #58a6ff; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); }
  header { position: sticky; top: 0; z-index: 10; background: var(--card); border-bottom: 1px solid var(--border); padding: .85rem 1.25rem; display: flex; flex-wrap: wrap; gap: .6rem; align-items: center; }
  header h1 { font-size: 1.05rem; margin: 0 .6rem 0 0; }
  input, select, button { font: inherit; padding: .4rem .6rem; border: 1px solid var(--border); border-radius: 6px; background: var(--bg); color: var(--fg); }
  input[type=search] { min-width: 240px; flex: 1 1 240px; }
  main { max-width: 1400px; margin: 0 auto; padding: 1rem 1.25rem; }
  .meta { font-size: .88rem; color: var(--muted); margin-bottom: .75rem; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: .5rem; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: .85rem; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 8px; overflow: hidden; display: flex; flex-direction: column; }
  .cover { width: 100%; aspect-ratio: 3/4; object-fit: cover; background: var(--border); display: block; }
  .cover-ph { width: 100%; aspect-ratio: 3/4; display: flex; align-items: center; justify-content: center; background: var(--border); color: var(--muted); font-size: .85rem; padding: .75rem; text-align: center; }
  .info { padding: .65rem .75rem; display: flex; flex-direction: column; gap: .25rem; flex: 1; }
  .title { font-weight: 600; font-size: .92rem; line-height: 1.3; color: var(--accent); text-decoration: none; word-break: break-word; }
  .title:hover { text-decoration: underline; }
  .sub { font-size: .78rem; color: var(--muted); }
  .row { display: flex; justify-content: space-between; align-items: center; margin-top: auto; padding-top: .4rem; font-size: .78rem; gap: .4rem; }
  .badge { border: 1px solid var(--border); border-radius: 4px; padding: .1rem .35rem; font-size: .72rem; }
  .bm { cursor: pointer; background: transparent; border: 1px solid var(--border); border-radius: 4px; padding: .15rem .45rem; font-size: .74rem; }
  .bm.read { background: var(--accent); color: #fff; border-color: var(--accent); }
  .pager { display: flex; gap: .75rem; justify-content: center; align-items: center; margin: 1.25rem 0; }
</style>
</head>
<body>
<header>
  <h1>${safeTitle}</h1>
  <input id="q" type="search" placeholder="Search title, bundle, publisher..." />
  <select id="bundle"><option value="">All Bundles</option></select>
  <select id="pub"><option value="">All Publishers</option></select>
  <select id="fmt"><option value="">All Formats</option></select>
  <select id="status"><option value="">All Items</option><option value="unread">Unread</option><option value="read">Read / Bookmarked</option></select>
</header>
<main>
  <div class="meta"><span id="summary"></span><span id="page-info"></span></div>
  <div id="grid" class="grid"></div>
  <div class="pager">
    <button id="prev" type="button">&laquo; Prev</button>
    <button id="next" type="button">Next &raquo;</button>
  </div>
</main>
<script>
(() => {
  const ITEMS = ${safeJson};
  const LS_KEY = 'humble_offline_read_v1';
  let readSet = new Set();
  try { readSet = new Set(JSON.parse(localStorage.getItem(LS_KEY) || '[]')); } catch {}
  const saveRead = () => { try { localStorage.setItem(LS_KEY, JSON.stringify([...readSet])); } catch {} };
  const fmtBytes = (b) => b >= 1073741824 ? (b/1073741824).toFixed(2)+' GB' : b >= 1048576 ? (b/1048576).toFixed(1)+' MB' : b >= 1024 ? (b/1024).toFixed(0)+' KB' : b+' B';

  const qEl = document.getElementById('q');
  const bEl = document.getElementById('bundle');
  const pEl = document.getElementById('pub');
  const fEl = document.getElementById('fmt');
  const sEl = document.getElementById('status');
  const grid = document.getElementById('grid');
  const summary = document.getElementById('summary');
  const pageInfo = document.getElementById('page-info');
  const prevBtn = document.getElementById('prev');
  const nextBtn = document.getElementById('next');

  const fillSelect = (sel, vals) => {
    for (const v of [...new Set(vals.filter(Boolean))].sort((a,b) => a.localeCompare(b))) {
      const opt = document.createElement('option');
      opt.value = v; opt.textContent = v;
      sel.appendChild(opt);
    }
  };
  fillSelect(bEl, ITEMS.map(x => x.b));
  fillSelect(pEl, ITEMS.map(x => x.p));
  fillSelect(fEl, ITEMS.map(x => x.f));

  const PAGE_SIZE = 120;
  let page = 1;
  let filtered = ITEMS;

  const render = () => {
    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    if (page > totalPages) page = totalPages;
    const slice = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    summary.textContent = filtered.length + ' of ' + ITEMS.length + ' items (' + readSet.size + ' marked read)';
    pageInfo.textContent = 'Page ' + page + ' / ' + totalPages;
    prevBtn.disabled = page <= 1;
    nextBtn.disabled = page >= totalPages;

    const frag = document.createDocumentFragment();
    for (const item of slice) {
      const card = document.createElement('article');
      card.className = 'card';
      if (item.c) {
        const img = document.createElement('img');
        img.className = 'cover'; img.loading = 'lazy'; img.src = item.c; img.alt = '';
        card.appendChild(img);
      } else {
        const ph = document.createElement('div');
        ph.className = 'cover-ph'; ph.textContent = item.f || 'FILE';
        card.appendChild(ph);
      }
      const info = document.createElement('div');
      info.className = 'info';
      const a = document.createElement('a');
      a.className = 'title'; a.href = item.h; a.textContent = item.n;
      info.appendChild(a);
      const sub = document.createElement('div');
      sub.className = 'sub'; sub.textContent = [item.b, item.p].filter(Boolean).join(' · ');
      info.appendChild(sub);
      const row = document.createElement('div');
      row.className = 'row';
      const badge = document.createElement('span');
      badge.className = 'badge'; badge.textContent = (item.f || 'FILE') + (item.s ? ' · ' + fmtBytes(item.s) : '');
      row.appendChild(badge);
      const bm = document.createElement('button');
      bm.type = 'button';
      const isRead = readSet.has(item.id);
      bm.className = 'bm' + (isRead ? ' read' : '');
      bm.textContent = isRead ? 'Read' : 'Mark Read';
      bm.addEventListener('click', () => {
        if (readSet.has(item.id)) readSet.delete(item.id); else readSet.add(item.id);
        saveRead();
        applyFilter(false);
      });
      row.appendChild(bm);
      info.appendChild(row);
      card.appendChild(info);
      frag.appendChild(card);
    }
    grid.replaceChildren(frag);
  };

  const applyFilter = (resetPage = true) => {
    const q = qEl.value.trim().toLowerCase();
    const b = bEl.value;
    const p = pEl.value;
    const f = fEl.value;
    const st = sEl.value;
    filtered = ITEMS.filter(x => {
      if (b && x.b !== b) return false;
      if (p && x.p !== p) return false;
      if (f && x.f !== f) return false;
      if (st === 'read' && !readSet.has(x.id)) return false;
      if (st === 'unread' && readSet.has(x.id)) return false;
      if (q && !(x.n + ' ' + x.b + ' ' + x.p + ' ' + x.f).toLowerCase().includes(q)) return false;
      return true;
    });
    if (resetPage) page = 1;
    render();
  };

  qEl.addEventListener('input', () => applyFilter(true));
  bEl.addEventListener('change', () => applyFilter(true));
  pEl.addEventListener('change', () => applyFilter(true));
  fEl.addEventListener('change', () => applyFilter(true));
  sEl.addEventListener('change', () => applyFilter(true));
  prevBtn.addEventListener('click', () => { if (page > 1) { page--; render(); window.scrollTo(0, 0); } });
  nextBtn.addEventListener('click', () => { page++; render(); window.scrollTo(0, 0); });
  render();
})();
</script>
</body>
</html>
`;

  const outPath = resolve(rootDir, "catalog.html");
  await writeFileAtomic(outPath, html);
  return outPath;
}

/**
 * Exports the resolved library catalog as `catalog.json`, `catalog.csv`,
 * and optionally `opds.xml` and/or a self-contained offline `catalog.html`.
 */
export async function exportCatalog(
  filteredBundles: DownloadInfo[],
  downloadFolder: string,
  opts: { opds?: boolean; html?: boolean; title?: string } = {},
): Promise<void> {
  const catalogEntries = filteredBundles.map((d) => ({
    name: d.name,
    bundle: d.bundle,
    publisher: d.publisher ?? "",
    gameKey: d.gameKey,
    machineName: d.machineName,
    format: d.structName,
    fileName: d.fileName,
    filePath: d.filePath,
    fileSize: d.file_size ?? 0,
    date: isNaN(d.date.getTime()) ? "" : d.date.toISOString(),
    sha1: d.sha1 ?? "",
    md5: d.md5 ?? "",
  }));

  await writeJsonFile(downloadFolder, "catalog.json", catalogEntries);

  const header = [
    "name",
    "bundle",
    "publisher",
    "gameKey",
    "machineName",
    "format",
    "fileName",
    "filePath",
    "fileSize",
    "date",
    "sha1",
    "md5",
  ].join(",");
  const rows = catalogEntries.map((e) =>
    [
      e.name,
      e.bundle,
      e.publisher,
      e.gameKey,
      e.machineName,
      e.format,
      e.fileName,
      e.filePath,
      e.fileSize,
      e.date,
      e.sha1,
      e.md5,
    ]
      .map(escapeCsvCell)
      .join(",")
  );
  await writeFileAtomic(
    resolve(downloadFolder, "catalog.csv"),
    `${[header, ...rows].join("\n")}\n`,
  );

  let localCovers: Map<DownloadInfo, string> | undefined;
  if (opts.opds || opts.html) {
    localCovers = await discoverLocalCovers(filteredBundles);
  }

  if (opts.opds) {
    const opdsXml = buildOpdsFeedXml(
      filteredBundles,
      downloadFolder,
      opts.title ?? "Humble Bundle Library",
      { localCoversByItem: localCovers },
    );
    await writeFileAtomic(resolve(downloadFolder, "opds.xml"), opdsXml);
  }

  if (opts.html) {
    await exportHtmlCatalog(filteredBundles, downloadFolder, {
      title: opts.title ?? "Humble Bundle Offline Library",
      localCovers,
    });
  }
}
