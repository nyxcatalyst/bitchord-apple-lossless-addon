export function renderStatusPage({ manifestUrl, stats, catalogMode, storefront, rejectedPreview }) {
  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const apiLabel =
    catalogMode === 'apple-music-api'
      ? 'Apple Music API (ISRC + audioVariants)'
      : 'iTunes Search API (zero-auth)';

  const rejectedRows = rejectedPreview.length
    ? rejectedPreview
        .slice(0, 12)
        .map(
          (r) =>
            `<tr><td class="mono">${esc(r.relPath)}</td><td class="muted">${esc(r.reason)}</td></tr>`
        )
        .join('')
    : `<tr><td colspan="2" class="muted">No lossy files skipped.</td></tr>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Apple Catalog Lossless Addon — BitChord</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0c0c0f;
      --card: #16161b;
      --border: #272730;
      --text: #f5f5f7;
      --muted: #9898a6;
      --accent: #fa2d55;
      --green: #30d158;
      --blue: #0a84ff;
      --amber: #ff9f0a;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 28px 18px 60px;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, system-ui, sans-serif;
      background: radial-gradient(circle at top, #1b1116 0%, var(--bg) 42%);
      color: var(--text);
      line-height: 1.5;
    }
    .wrap { max-width: 860px; margin: 0 auto; }
    header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 22px; }
    h1 { font-size: 1.45rem; margin: 0; letter-spacing: -0.02em; }
    .sub { color: var(--muted); font-size: 0.9rem; margin: 4px 0 0; }
    .badge {
      display: inline-flex; align-items: center; gap: 6px;
      font-size: 0.78rem; padding: 5px 10px; border-radius: 999px;
      border: 1px solid var(--border); background: var(--card); color: var(--text);
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--green); }
    .card {
      background: var(--card); border: 1px solid var(--border);
      border-radius: 14px; padding: 18px; margin-bottom: 16px;
    }
    .card h2 { font-size: 0.95rem; margin: 0 0 12px; color: var(--text); }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
    .stat { background: #101014; border: 1px solid var(--border); border-radius: 10px; padding: 12px; }
    .stat .num { font-size: 1.65rem; font-weight: 700; letter-spacing: -0.02em; }
    .stat .lbl { font-size: 0.78rem; color: var(--muted); margin-top: 2px; }
    .atmos { color: var(--blue); }
    .hires { color: var(--amber); }
    .lossless { color: var(--green); }
    .rejected { color: #ff6961; }
    .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    input[type="text"] {
      flex: 1; min-width: 220px; padding: 10px 12px; border-radius: 10px;
      border: 1px solid var(--border); background: #0d0d11; color: var(--text);
      font-size: 0.9rem;
    }
    button {
      padding: 10px 14px; border-radius: 10px; border: 1px solid transparent;
      background: var(--accent); color: #fff; font-weight: 600; cursor: pointer;
      font-size: 0.88rem;
    }
    button.secondary { background: #23232c; border-color: var(--border); color: var(--text); }
    button:hover { opacity: 0.92; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.82rem; word-break: break-all; }
    .muted { color: var(--muted); font-size: 0.85rem; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 0.85rem; }
    th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 500; font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; }
    .pill { display: inline-block; font-size: 0.72rem; padding: 2px 8px; border-radius: 999px; font-weight: 600; }
    .pill.ok { background: rgba(48,209,88,0.16); color: #4de072; }
    .pill.miss { background: rgba(255,69,58,0.14); color: #ff7c73; }
    .notice {
      font-size: 0.83rem; color: var(--muted); border-left: 3px solid var(--accent);
      padding-left: 12px; margin-top: 10px;
    }
    #results { margin-top: 12px; }
    .art { width: 40px; height: 40px; border-radius: 6px; object-fit: cover; background: #222; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>Apple Catalog Lossless Addon</h1>
        <p class="sub">Personal BitChord source — Dolby Atmos, Hi-Res &amp; Lossless FLAC/ALAC only</p>
      </div>
      <span class="badge"><span class="dot"></span>${esc(apiLabel)} · ${esc(storefront.toUpperCase())}</span>
    </header>

    <section class="card">
      <h2>BitChord Manifest URL</h2>
      <div class="row">
        <input type="text" id="manifestUrl" readonly value="${esc(manifestUrl)}" class="mono" />
        <button id="copyBtn" type="button">Copy URL</button>
        <button id="rescanBtn" type="button" class="secondary">Rescan Library</button>
      </div>
      <p class="notice">
        In BitChord: <strong>Settings → Sources → Add an addon</strong> and paste the URL above.
        Audio is served exclusively from your verified local Lossless / Hi-Res / Dolby Atmos files matched against the Apple Music / iTunes catalog — no FairPlay DRM bypass and no lossy fallbacks.
      </p>
      <p class="muted" id="scanStatus" style="margin:8px 0 0;">
        Library: <span class="mono">${esc(stats.libraryDir)}</span> ·
        ffprobe: <strong>${stats.ffprobeAvailable ? 'detected' : 'not installed (using music-metadata)'}</strong> ·
        Last scan: ${esc(stats.lastScanAt || 'never')}
      </p>
    </section>

    <section class="card">
      <h2>Verified Library Index</h2>
      <div class="grid">
        <div class="stat"><div class="num atmos">${stats.tiers.dolbyAtmos}</div><div class="lbl">Dolby Atmos</div></div>
        <div class="stat"><div class="num hires">${stats.tiers.hiResLossless}</div><div class="lbl">Hi-Res Lossless</div></div>
        <div class="stat"><div class="num lossless">${stats.tiers.lossless}</div><div class="lbl">Lossless (16-bit)</div></div>
        <div class="stat"><div class="num rejected">${stats.rejectedLossyCount}</div><div class="lbl">Lossy Rejected</div></div>
      </div>
    </section>

    <section class="card">
      <h2>Catalog Match Tester</h2>
      <form id="searchForm" class="row">
        <input type="text" id="queryInput" placeholder="Search Apple Music / iTunes catalog (e.g. Daft Punk Get Lucky)..." />
        <button type="submit">Test Match</button>
      </form>
      <div id="results" class="muted">Enter a song or artist to see Apple / iTunes catalog results matched against your local library.</div>
    </section>

    <section class="card">
      <h2>Skipped / Rejected Non-Lossless Files</h2>
      <table>
        <thead><tr><th>File</th><th>Reason</th></tr></thead>
        <tbody>${rejectedRows}</tbody>
      </table>
    </section>
  </div>

  <script>
    const copyBtn = document.getElementById('copyBtn');
    const manifestInput = document.getElementById('manifestUrl');
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(manifestInput.value);
        copyBtn.textContent = 'Copied';
        setTimeout(() => (copyBtn.textContent = 'Copy URL'), 1600);
      } catch {
        manifestInput.select();
        document.execCommand('copy');
      }
    });

    const rescanBtn = document.getElementById('rescanBtn');
    const scanStatus = document.getElementById('scanStatus');
    rescanBtn.addEventListener('click', async () => {
      rescanBtn.disabled = true;
      rescanBtn.textContent = 'Scanning…';
      try {
        const res = await fetch('rescan', { method: 'POST' });
        const data = await res.json();
        scanStatus.textContent = 'Rescan complete: ' + data.totalPlayable + ' playable, ' + data.rejectedLossyCount + ' lossy rejected. Reloading…';
        setTimeout(() => location.reload(), 600);
      } catch (err) {
        scanStatus.textContent = 'Rescan failed: ' + err.message;
        rescanBtn.disabled = false;
        rescanBtn.textContent = 'Rescan Library';
      }
    });

    const form = document.getElementById('searchForm');
    const results = document.getElementById('results');
    const queryInput = document.getElementById('queryInput');
    const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = queryInput.value.trim();
      if (!q) return;
      results.textContent = 'Searching catalog & matching local library…';
      try {
        const res = await fetch('catalog/search?q=' + encodeURIComponent(q) + '&limit=10');
        const data = await res.json();
        if (!data.results || !data.results.length) {
          results.textContent = 'No catalog results found.';
          return;
        }
        const rows = data.results.map((item) => {
          const status = item.matched
            ? '<span class="pill ok">' + escHtml(item.match.tierLabel) + '</span>'
            : '<span class="pill miss">Not in library</span>';
          const art = item.artworkURL ? '<img class="art" src="' + escHtml(item.artworkURL) + '" alt="" />' : '';
          return '<tr>' +
            '<td>' + art + '</td>' +
            '<td><strong>' + escHtml(item.title) + '</strong><br/><span class="muted">' + escHtml(item.artist) + ' — ' + escHtml(item.album) + '</span></td>' +
            '<td>' + status + '</td>' +
            '</tr>';
        }).join('');
        results.innerHTML = '<table><thead><tr><th></th><th>Catalog Track</th><th>Local Match</th></tr></thead><tbody>' + rows + '</tbody></table>';
      } catch (err) {
        results.textContent = 'Search error: ' + err.message;
      }
    });
  </script>
</body>
</html>`;
}
