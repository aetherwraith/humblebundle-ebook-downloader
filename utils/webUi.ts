import { relative, resolve } from "@std/path";
import { computeStableItemId, encodePosixPath } from "./opdsFeed.ts";
import { DownloadInfo } from "../types/general.ts";

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Renders the built-in browsable HTML library view + optional `--ui` control plane
 * (strictly XSS-safe DOM updates via `textContent`, live SSE progress bar, cookie refresh,
 * run history, and OPDS 1.2 / 2.0 links).
 */
export function renderLibraryHtmlPage(opts: {
  url: URL;
  rootDir: string;
  matched: DownloadInfo[];
  localCovers: ReadonlyMap<DownloadInfo, string>;
  enableUi: boolean;
  sseEventsHref?: string;
}): string {
  const { url, rootDir, matched, localCovers, enableUi } = opts;
  const page = Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1);
  const pageSize = 100;
  const totalPages = Math.max(1, Math.ceil(matched.length / pageSize));
  const slice = matched.slice((page - 1) * pageSize, page * pageSize);

  const rowsHtml = slice
    .map((d) => {
      const relPath = relative(rootDir, resolve(d.filePath)).replaceAll(
        "\\",
        "/",
      );
      const href = `/files/${encodePosixPath(relPath)}`;
      const cover = localCovers.get(d);
      const lowerName = d.fileName.toLowerCase();
      const stableId = computeStableItemId(d);
      const coverSrc = cover
        ? `/files/${
          encodePosixPath(
            relative(rootDir, resolve(cover)).replaceAll("\\", "/"),
          )
        }`
        : (lowerName.endsWith(".cbz") || lowerName.endsWith(".epub"))
        ? `/covers/${stableId}`
        : undefined;
      const thumbHtml = coverSrc
        ? `<img src="${
          escapeHtml(coverSrc)
        }" alt="" loading="lazy" style="width:32px;height:44px;object-fit:cover;border-radius:3px;vertical-align:middle;margin-right:8px;" />`
        : "";
      return `<tr><td>${thumbHtml}<a href="${escapeHtml(href)}">${
        escapeHtml(d.name || d.fileName)
      }</a></td><td>${escapeHtml(d.bundle)}</td><td>${
        escapeHtml(d.publisher ?? "")
      }</td><td>${escapeHtml(d.structName)}</td></tr>`;
    })
    .join("\n");

  const pageHref = (p: number) => {
    const u = new URL(url.toString());
    u.searchParams.set("page", String(p));
    return `/${u.search}`;
  };
  const pagerHtml = totalPages > 1
    ? `<div class="pager">${
      page > 1
        ? `<a href="${escapeHtml(pageHref(page - 1))}">&laquo; Prev</a>`
        : ""
    } <span>Page ${page} of ${totalPages} (${matched.length} items)</span> ${
      page < totalPages
        ? `<a href="${escapeHtml(pageHref(page + 1))}">Next &raquo;</a>`
        : ""
    }</div>`
    : "";

  const eventsUrl = opts.sseEventsHref ?? "/api/events";
  const uiPanelHtml = enableUi
    ? `<section class="ui-panel">
  <div style="display:flex;flex-wrap:wrap;gap:.5rem;align-items:center;justify-content:space-between">
    <div><strong>Control Plane</strong> &middot; <span id="sse-status">Connecting live events...</span></div>
    <div style="display:flex;gap:.4rem;flex-wrap:wrap">
      <button type="button" data-job="verify">Verify</button>
      <button type="button" data-job="repair">Repair</button>
      <button type="button" data-job="sync">Sync</button>
      <button type="button" data-job="sidecars">Sidecars</button>
      <button type="button" id="cancel-job">Cancel</button>
    </div>
  </div>
  <div id="live-progress" style="display:none;margin-top:.5rem;font-size:.9rem;color:#333">
    <progress id="live-progress-bar" max="100" value="0" style="width:100%;height:10px"></progress>
    <div id="live-progress-text"></div>
  </div>
  <details style="margin-top:.5rem" id="history-details">
    <summary>Recent Runs</summary>
    <div id="history-list" style="margin-top:.4rem;font-size:.88rem">Loading...</div>
  </details>
  <details style="margin-top:.5rem">
    <summary>Refresh Humble Bundle Cookies (cookie.txt)</summary>
    <textarea id="cookie-box" rows="4" style="width:100%;margin:.4rem 0" placeholder="Paste Netscape cookies.txt or Cookie: header here..."></textarea>
    <button type="button" id="save-cookies">Save cookie.txt</button>
    <span id="cookie-msg" style="margin-left:.6rem"></span>
  </details>
</section>
<script>
(() => {
  const es = new EventSource(${JSON.stringify(eventsUrl)});
  const st = document.getElementById('sse-status');
  const lp = document.getElementById('live-progress');
  const lpb = document.getElementById('live-progress-bar');
  const lpt = document.getElementById('live-progress-text');
  const fmtMb = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : (b / 1024).toFixed(0) + ' KB');
  const loadHistory = async () => {
    try {
      const r = await fetch('/api/history');
      if (!r.ok) return;
      const rows = await r.json();
      const el = document.getElementById('history-list');
      if (!rows.length) { el.textContent = 'No runs recorded yet.'; return; }
      const tbl = document.createElement('table');
      const thead = document.createElement('thead');
      const htr = document.createElement('tr');
      for (const h of ['When', 'Command', 'Items', 'Failed', 'Exit']) {
        const th = document.createElement('th'); th.textContent = h; htr.appendChild(th);
      }
      thead.appendChild(htr); tbl.appendChild(thead);
      const tbody = document.createElement('tbody');
      for (const x of rows.slice(0, 10)) {
        const tr = document.createElement('tr');
        for (const val of [String(x.startedAt || '').replace('T',' ').slice(0,19), String(x.command ?? ''), String(x.downloaded ?? 0), String(x.failed ?? 0), String(x.exitCode ?? 0)]) {
          const td = document.createElement('td'); td.textContent = val; tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      tbl.appendChild(tbody);
      el.replaceChildren(tbl);
    } catch {}
  };
  document.getElementById('history-details')?.addEventListener('toggle', (e) => { if (e.target.open) loadHistory(); });
  es.addEventListener('ready', () => { st.textContent = 'Live event stream connected'; });
  es.addEventListener('log', (e) => { try { st.textContent = JSON.parse(e.data).message; } catch {} });
  es.addEventListener('cycle:start', (e) => { try { const d = JSON.parse(e.data); st.textContent = 'Running ' + d.command + '...'; lp.style.display = 'block'; } catch {} });
  es.addEventListener('transfer:progress', (e) => {
    try {
      const d = JSON.parse(e.data);
      lp.style.display = 'block';
      const pct = d.bytesTotal > 0 ? Math.min(100, Math.round((d.bytesDone / d.bytesTotal) * 100)) : 0;
      lpb.value = pct;
      lpt.textContent = (d.active ?? 0) + ' active | ' + fmtMb(d.bytesPerSec ?? 0) + '/s | ' + fmtMb(d.bytesDone ?? 0) + '/' + fmtMb(d.bytesTotal ?? 0) + ' | ' + (d.failed ?? 0) + ' failed';
    } catch {}
  });
  es.addEventListener('transfer:complete', (e) => { try { const d = JSON.parse(e.data); st.textContent = 'Completed ' + d.fileName; } catch {} });
  es.addEventListener('transfer:error', (e) => { try { const d = JSON.parse(e.data); st.textContent = 'Error ' + d.fileName + ': ' + d.error; } catch {} });
  es.addEventListener('cycle:complete', (e) => { try { const d = JSON.parse(e.data); st.textContent = 'Finished ' + d.command + ' (exit ' + d.exitCode + ')'; loadHistory(); } catch {} });
  for (const btn of document.querySelectorAll('button[data-job]')) {
    btn.addEventListener('click', async () => {
      const action = btn.getAttribute('data-job');
      const r = await fetch('/api/jobs', { method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({ action }) });
      const j = await r.json();
      st.textContent = j.message || (j.ok ? 'Started ' + action : 'Failed');
    });
  }
  document.getElementById('cancel-job')?.addEventListener('click', async () => {
    const r = await fetch('/api/jobs/cancel', { method: 'POST' });
    const j = await r.json();
    st.textContent = j.message || 'Cancelled';
  });
  document.getElementById('save-cookies')?.addEventListener('click', async () => {
    const val = document.getElementById('cookie-box').value;
    const msg = document.getElementById('cookie-msg');
    const r = await fetch('/api/cookies', { method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({ cookies: val }) });
    const j = await r.json();
    msg.textContent = j.ok ? 'Saved cookie.txt' + (j.expiresAt ? ' (expires ' + j.expiresAt + ')' : '') : ('Error: ' + j.error);
  });
})();
</script>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Humble Bundle Library (${matched.length} items)</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 1120px; margin: 2rem auto; padding: 0 1rem; color: #222; }
  header { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; justify-content: space-between; margin-bottom: 1rem; }
  input[type=search] { padding: .45rem .7rem; min-width: 260px; border: 1px solid #ccc; border-radius: 6px; }
  .ui-panel { background: #f8f9fb; border: 1px solid #e1e5eb; border-radius: 8px; padding: .8rem 1rem; margin-bottom: 1rem; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: .5rem .6rem; border-bottom: 1px solid #eee; }
  th { background: #f6f6f6; }
  a { color: #0b57d0; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .pager { display: flex; gap: 1rem; align-items: center; justify-content: center; margin: 1.2rem 0; }
</style>
</head>
<body>
<header>
  <div><strong>Humble Bundle Library</strong> (${matched.length} local items) &middot; <a href="/opds/nav.xml">OPDS 1.2</a> &middot; <a href="/opds/v2/catalog.json">OPDS 2.0</a> &middot; <a href="/opds.xml">Atom Feed</a></div>
  <form method="get" action="/"><input type="search" name="q" value="${
    escapeHtml(url.searchParams.get("q") ?? "")
  }" placeholder="Search titles, bundles, publishers..." /></form>
</header>
${uiPanelHtml}
<table>
  <thead><tr><th>Title</th><th>Bundle</th><th>Publisher</th><th>Format</th></tr></thead>
  <tbody>${rowsHtml}</tbody>
</table>
${pagerHtml}
</body>
</html>`;
}
