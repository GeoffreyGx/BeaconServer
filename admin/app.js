// Beacon admin dashboard. Plain ES module, no build step. Talks to /admin/api.
const $ = (sel) => document.querySelector(sel);
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const fmt = new Intl.NumberFormat();
const fmtPct = (p) => `${p >= 10 || p === 0 ? p.toFixed(0) : p.toFixed(1)}%`;
const fmtDay = (day, opts = { day: 'numeric', month: 'short' }) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString(undefined, { timeZone: 'UTC', ...opts });
const fmtBytes = (n) =>
  n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`;

// ---- API ----------------------------------------------------------------------------------
async function api(path, { method = 'GET', body, raw } = {}) {
  const headers = { 'X-Beacon-Admin': '1' };
  if (body !== undefined && !raw) headers['Content-Type'] = 'application/json';
  const res = await fetch(`/admin/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    credentials: 'same-origin',
  });
  if (res.status === 401 && path !== '/login') {
    showLogin();
    throw new Error('Session expired');
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return res;
}
const getJson = async (path) => (await api(path)).json();
const getJsonPost = async (path, body) => (await api(path, { method: 'POST', body })).json();

// ---- Session ------------------------------------------------------------------------------
function showLogin() {
  $('#app-view').hidden = true;
  $('#login-view').hidden = false;
  $('#password').focus();
}
function showApp() {
  $('#login-view').hidden = true;
  $('#app-view').hidden = false;
  loadOverview();
  // The address the server reads for this browser (to check the TRUST_PROXY setting), and the
  // version and commit the server was built from.
  getJson('/session')
    .then((s) => {
      $('#client-ip').textContent = s.ip ? `Seen as ${s.ip}` : '';
      const v = $('#server-version');
      v.textContent = [s.version && `v${s.version}`, s.commit && s.commit.slice(0, 7)].filter(Boolean).join(' · ');
      if (s.commit) v.title = `Server v${s.version}, built from commit ${s.commit}`;
    })
    .catch(() => {});
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#login-error').textContent = '';
  try {
    await api('/login', { method: 'POST', body: { password: $('#password').value } });
    $('#password').value = '';
    showApp();
  } catch (err) {
    $('#login-error').textContent = err.message;
  }
});
$('#logout').addEventListener('click', async () => {
  await api('/logout', { method: 'POST' }).catch(() => {});
  showLogin();
});

// ---- Tabs ---------------------------------------------------------------------------------
document.querySelectorAll('[data-tab]').forEach((btn) =>
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b === btn)));
    $('#tab-overview').hidden = btn.dataset.tab !== 'overview';
    $('#tab-content').hidden = btn.dataset.tab !== 'content';
    $('#tab-legal').hidden = btn.dataset.tab !== 'legal';
    $('#tab-notify').hidden = btn.dataset.tab !== 'notify';
    if (btn.dataset.tab === 'content') loadFiles();
    else if (btn.dataset.tab === 'legal') loadLegal();
    else if (btn.dataset.tab === 'notify') loadNotify();
    else loadOverview();
  }),
);

// ---- Tooltip ------------------------------------------------------------------------------
const tooltip = $('#tooltip');
function showTip(html, x, y) {
  tooltip.innerHTML = html;
  tooltip.hidden = false;
  const r = tooltip.getBoundingClientRect();
  const left = Math.min(window.innerWidth - r.width - 8, Math.max(8, x + 14));
  const top = y - r.height - 12 < 8 ? y + 16 : y - r.height - 12;
  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${top}px`;
}
const hideTip = () => (tooltip.hidden = true);

// ---- Overview -----------------------------------------------------------------------------
let days = 30;
let summaryData = null;

document.querySelectorAll('#range button').forEach((b) =>
  b.addEventListener('click', () => {
    days = Number(b.dataset.days);
    document.querySelectorAll('#range button').forEach((x) => x.classList.toggle('on', x === b));
    loadOverview();
  }),
);

$('#toggle-table').addEventListener('click', () => {
  const t = $('#dau-table');
  t.hidden = !t.hidden;
  $('#toggle-table').textContent = t.hidden ? 'Show table' : 'Hide table';
});

// CSV exports are plain GET downloads (the session cookie is enough), for the selected range.
const updateCsvLinks = () =>
  document
    .querySelectorAll('[data-csv]')
    .forEach((a) => (a.href = `/admin/api/analytics/export.csv?kind=${a.dataset.csv}&days=${days}`));

async function loadOverview() {
  updateCsvLinks();
  try {
    summaryData = await getJson(`/analytics/summary?days=${days}`);
    renderOverview();
  } catch (err) {
    $('#tiles').innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

function renderOverview() {
  const s = summaryData;
  const rangeLabel = days === 365 ? 'last year' : `last ${days} days`;
  const tiles = [
    ['Total users', s.totalUsers, 'All installs ever seen'],
    ['Active today', s.active.day, fmtDay(s.today, { weekday: 'short', day: 'numeric', month: 'short' })],
    ['Active · 7 days', s.active.week, 'Distinct installs'],
    ['Active · 30 days', s.active.month, 'Distinct installs'],
    [`New · ${rangeLabel}`, s.newUsers, 'First seen in range'],
  ];
  $('#tiles').innerHTML = tiles
    .map(
      ([label, value, sub]) =>
        `<div class="card tile"><div class="label">${esc(label)}</div><div class="value">${fmt.format(value)}</div><div class="sub">${esc(sub)}</div></div>`,
    )
    .join('');

  lineChart($('#dau-chart'), s.daily);
  $('#dau-table').innerHTML =
    `<table><thead><tr><th>Day</th><th class="num">Active</th><th class="num">New</th></tr></thead><tbody>${s.daily
      .slice()
      .reverse()
      .map(
        (d) =>
          `<tr><td>${esc(fmtDay(d.day, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }))}</td><td class="num">${fmt.format(d.active)}</td><td class="num">${fmt.format(d.new)}</td></tr>`,
      )
      .join('')}</tbody></table>`;

  const activeInRange = s.versions.reduce((n, v) => n + v.count, 0);
  $('#versions-note').textContent = `${fmt.format(activeInRange)} users active in the ${rangeLabel}`;
  $('#platforms-note').textContent = $('#versions-note').textContent;
  barList($('#versions-chart'), s.versions, (k) => `v${k}`);
  barList(
    $('#platforms-chart'),
    s.platforms,
    (k) =>
      ({ ios: 'iOS', android: 'Android', watchos: 'watchOS', wearos: 'Wear OS', web: 'Web', other: 'Other' })[k] ?? k,
  );
}

/** Horizontal bars: one per category, share of the total; label + percentage always visible. */
function barList(el, rows, label) {
  if (!rows.length) {
    el.innerHTML = '<p class="empty">No data in this range yet.</p>';
    return;
  }
  const max = Math.max(...rows.map((r) => r.pct));
  el.innerHTML = `<div class="bars">${rows
    .map(
      (r, i) => `<div class="bar-row" data-i="${i}">
        <span class="name">${esc(label(r.key))}</span>
        <div class="bar-track"><div class="bar-fill" data-w="${(100 * r.pct) / max}"></div></div>
        <span class="pct">${fmtPct(r.pct)}<small>${fmt.format(r.count)}</small></span>
      </div>`,
    )
    .join('')}</div>`;
  el.querySelectorAll('.bar-fill').forEach((b) => (b.style.width = `${b.dataset.w}%`));
  el.querySelectorAll('.bar-row').forEach((row) => {
    const r = rows[Number(row.dataset.i)];
    row.addEventListener('mousemove', (e) =>
      showTip(
        `<div class="t-head">${esc(label(r.key))}</div><b>${fmt.format(r.count)}</b> users · ${fmtPct(r.pct)}`,
        e.clientX,
        e.clientY,
      ),
    );
    row.addEventListener('mouseleave', hideTip);
  });
}

/** Nice round axis maximum and step for 0..max. */
function niceScale(max, ticks = 4) {
  if (max <= 0) return { top: 4, step: 1 };
  const raw = max / ticks;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw && (s >= 1 || mag < 1)) ?? 10 * mag;
  const s = Math.max(1, step);
  return { top: Math.ceil(max / s) * s, step: s };
}

/** Single-series line + light area, crosshair tooltip. Rendered at the container's pixel width. */
function lineChart(el, data) {
  const width = Math.max(280, el.clientWidth);
  const height = 240;
  const m = { top: 12, right: 12, bottom: 26, left: 40 };
  const w = width - m.left - m.right;
  const h = height - m.top - m.bottom;
  const { top, step } = niceScale(Math.max(...data.map((d) => d.active)));
  const x = (i) => m.left + (data.length === 1 ? w / 2 : (i * w) / (data.length - 1));
  const y = (v) => m.top + h - (v / top) * h;

  let grid = '';
  for (let v = 0; v <= top + 1e-9; v += step) {
    grid += `<line class="${v === 0 ? 'baseline' : 'gridline'}" x1="${m.left}" x2="${m.left + w}" y1="${y(v)}" y2="${y(v)}"/>`;
    grid += `<text x="${m.left - 8}" y="${y(v) + 4}" text-anchor="end">${fmt.format(v)}</text>`;
  }
  const labelEvery = Math.ceil(data.length / Math.max(2, Math.floor(w / 80)));
  let xLabels = '';
  data.forEach((d, i) => {
    if ((data.length - 1 - i) % labelEvery !== 0) return;
    xLabels += `<text x="${x(i)}" y="${height - 6}" text-anchor="middle">${esc(fmtDay(d.day))}</text>`;
  });
  const pts = data.map((d, i) => `${x(i).toFixed(1)},${y(d.active).toFixed(1)}`);
  const area = `M${x(0)},${y(0)} L${pts.join(' L')} L${x(data.length - 1)},${y(0)} Z`;

  el.innerHTML = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Daily active users, ${data.length} days">
    ${grid}${xLabels}
    <path class="area" d="${area}"/>
    <polyline class="line" points="${pts.join(' ')}"/>
    <line class="crosshair" y1="${m.top}" y2="${m.top + h}" visibility="hidden"/>
    <circle class="dot" r="4.5" visibility="hidden"/>
    <rect x="${m.left}" y="0" width="${w}" height="${height}" fill="transparent"/>
  </svg>`;

  const svg = el.querySelector('svg');
  const cross = svg.querySelector('.crosshair');
  const dot = svg.querySelector('.dot');
  const hit = svg.querySelector('rect');
  hit.addEventListener('mousemove', (e) => {
    const px = e.clientX - svg.getBoundingClientRect().left;
    const i = Math.max(0, Math.min(data.length - 1, Math.round(((px - m.left) / w) * (data.length - 1))));
    const d = data[i];
    cross.setAttribute('x1', x(i));
    cross.setAttribute('x2', x(i));
    dot.setAttribute('cx', x(i));
    dot.setAttribute('cy', y(d.active));
    cross.setAttribute('visibility', 'visible');
    dot.setAttribute('visibility', 'visible');
    showTip(
      `<div class="t-head">${esc(fmtDay(d.day, { weekday: 'short', day: 'numeric', month: 'short' }))}</div><b>${fmt.format(d.active)}</b> active · ${fmt.format(d.new)} new`,
      e.clientX,
      e.clientY,
    );
  });
  hit.addEventListener('mouseleave', () => {
    cross.setAttribute('visibility', 'hidden');
    dot.setAttribute('visibility', 'hidden');
    hideTip();
  });
}

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(
    () => summaryData && !$('#tab-overview').hidden && lineChart($('#dau-chart'), summaryData.daily),
    150,
  );
});

// ---- Content ------------------------------------------------------------------------------
const META = '__meta__';
let files = [];
let current = null; // { name, text, dirty }

const editor = $('#editor');
const status = (msg, kind = '') => {
  $('#editor-status').textContent = msg;
  $('#editor-status').className = `status ${kind}`;
};

async function loadFiles() {
  try {
    files = (await getJson('/content/files')).files;
    renderFiles();
  } catch (err) {
    $('#files').innerHTML = `<li class="error">${esc(err.message)}</li>`;
  }
}

function renderFiles() {
  const item = (name, title, meta) =>
    `<li><button data-name="${esc(name)}" aria-current="${current?.name === name}"><span class="fname">${esc(title)}</span><span class="fmeta">${esc(meta)}</span></button></li>`;
  $('#files').innerHTML =
    item(META, 'Manifest metadata', 'meta field of manifest.json') +
    '<li class="sep" aria-hidden="true"></li>' +
    (files.length
      ? files
          .map((f) => item(f.name, f.name, `${fmtBytes(f.size)} · ${new Date(f.updatedAt).toLocaleString()}`))
          .join('')
      : '<li class="muted none">No files yet.</li>');
  $('#files')
    .querySelectorAll('button')
    .forEach((b) => b.addEventListener('click', () => openFile(b.dataset.name)));
}

function confirmDiscard() {
  return !current?.dirty || confirm('Discard unsaved changes?');
}

async function openFile(name) {
  if (!confirmDiscard()) return;
  status('');
  const f = files.find((x) => x.name === name);
  const isMeta = name === META;
  $('#editor-title').textContent = isMeta ? 'Manifest metadata' : name;
  $('#preview').hidden = true;
  editor.hidden = true;
  try {
    if (isMeta || f?.text) {
      const res = await api(isMeta ? '/content/meta' : `/content/files/${encodeURIComponent(name)}`);
      const text = isMeta ? JSON.stringify(await res.json(), null, 2) : await res.text();
      current = { name, text, dirty: false };
      editor.value = text;
      editor.hidden = false;
      $('#editor-hint').textContent = isMeta
        ? 'A JSON object served as "meta" in the manifest (e.g. minAppVersion, announcement, feature flags).'
        : `${f.contentType} · sha256 ${f.sha256.slice(0, 12)}…`;
    } else {
      current = { name, text: null, dirty: false };
      $('#editor-hint').textContent =
        `${f.contentType} · ${fmtBytes(f.size)} — binary file, replace it with Upload (same name).`;
      if (f.contentType.startsWith('image/') && f.contentType !== 'image/svg+xml') {
        const blob = await (await api(`/content/files/${encodeURIComponent(name)}`)).blob();
        $('#preview').src = URL.createObjectURL(blob);
        $('#preview').hidden = false;
      }
    }
  } catch (err) {
    status(err.message, 'err');
  }
  const jsonLike = isMeta || name.toLowerCase().endsWith('.json');
  $('#format').hidden = !jsonLike || editor.hidden;
  $('#save').hidden = editor.hidden;
  $('#delete').hidden = isMeta;
  renderFiles();
}

editor.addEventListener('input', () => {
  if (!current) return;
  current.dirty = editor.value !== current.text;
  status(current.dirty ? 'Unsaved changes' : '');
});
editor.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 's') {
    e.preventDefault();
    save();
  } else if (e.key === 'Tab' && !e.shiftKey) {
    e.preventDefault();
    editor.setRangeText('  ', editor.selectionStart, editor.selectionEnd, 'end');
    editor.dispatchEvent(new Event('input'));
  }
});

$('#format').addEventListener('click', () => {
  try {
    editor.value = JSON.stringify(JSON.parse(editor.value), null, 2);
    editor.dispatchEvent(new Event('input'));
  } catch (err) {
    status(`Invalid JSON: ${err.message}`, 'err');
  }
});

async function save() {
  if (!current || editor.hidden) return;
  const { name } = current;
  const isJson = name === META || name.toLowerCase().endsWith('.json');
  if (isJson) {
    try {
      JSON.parse(editor.value);
    } catch (err) {
      status(`Invalid JSON: ${err.message}`, 'err');
      return;
    }
  }
  try {
    if (name === META) await api('/content/meta', { method: 'PUT', body: JSON.parse(editor.value) });
    else await api(`/content/files/${encodeURIComponent(name)}`, { method: 'PUT', body: editor.value, raw: true });
    current.text = editor.value;
    current.dirty = false;
    status(`Saved at ${new Date().toLocaleTimeString()}`, 'ok');
    await loadFiles();
  } catch (err) {
    status(err.message, 'err');
  }
}
$('#save').addEventListener('click', save);

$('#delete').addEventListener('click', async () => {
  if (!current || current.name === META || !confirm(`Delete ${current.name}? The app will stop receiving it.`)) return;
  try {
    await api(`/content/files/${encodeURIComponent(current.name)}`, { method: 'DELETE' });
    current = null;
    editor.hidden = true;
    $('#preview').hidden = true;
    ['#format', '#save', '#delete'].forEach((s) => ($(s).hidden = true));
    $('#editor-title').textContent = 'Select a file';
    $('#editor-hint').textContent = '';
    status('Deleted', 'ok');
    await loadFiles();
  } catch (err) {
    status(err.message, 'err');
  }
});

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

$('#new-file').addEventListener('click', async () => {
  if (!confirmDiscard()) return;
  const name = prompt('File name (e.g. announcements.json):');
  if (!name) return;
  if (!NAME_RE.test(name)) return alert('Use letters, digits, ".", "_" and "-" only (max 100 characters).');
  if (files.some((f) => f.name === name)) return openFile(name);
  try {
    await api(`/content/files/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: name.endsWith('.json') ? '{}\n' : '',
      raw: true,
    });
    current = null;
    await loadFiles();
    await openFile(name);
  } catch (err) {
    alert(err.message);
  }
});

$('#upload').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  if (!NAME_RE.test(file.name)) return alert('Rename the file first: letters, digits, ".", "_" and "-" only.');
  if (files.some((f) => f.name === file.name) && !confirm(`Replace ${file.name}?`)) return;
  try {
    await api(`/content/files/${encodeURIComponent(file.name)}`, { method: 'PUT', body: file, raw: true });
    current = null;
    await loadFiles();
    await openFile(file.name);
    status('Uploaded', 'ok');
  } catch (err) {
    alert(err.message);
  }
});

window.addEventListener('beforeunload', (e) => {
  if (current?.dirty) e.preventDefault();
});

// ---- Legal --------------------------------------------------------------------------------
const LEGAL = { privacy: 'Privacy policy', terms: 'Terms of use' };
// The file input's type can be empty (e.g. .md on some systems): fall back to the extension.
const LEGAL_EXT = {
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  html: 'text/html',
  htm: 'text/html',
  pdf: 'application/pdf',
};
const fmtType = (t) =>
  ({ 'text/markdown': 'Markdown', 'text/plain': 'Text', 'text/html': 'HTML', 'application/pdf': 'PDF' })[
    t.split(';')[0]
  ] ?? t;

async function loadLegal() {
  const el = $('#legal-docs');
  try {
    const { documents } = await getJson('/legal');
    el.innerHTML = Object.entries(LEGAL)
      .map(([doc, title]) => {
        const versions = documents[doc] ?? [];
        const cur = versions[0];
        const rows = versions
          .map(
            (
              v,
              i,
            ) => `<tr><td>v${v.version}${i === 0 ? ' <span class="muted">current</span>' : ''}</td><td>${esc(fmtType(v.contentType))}</td>
              <td class="num">${esc(fmtBytes(v.size))}</td><td>${esc(new Date(v.updatedAt).toLocaleString())}</td>
              <td class="num"><a class="ghost button small" href="/v1/legal/${doc}/versions/${v.version}?format=html" target="_blank" rel="noopener">Open</a>
              <button class="ghost small danger" data-del="${doc}" data-v="${v.version}">Delete</button></td></tr>`,
          )
          .join('');
        return `<section class="card">
          <div class="card-head"><h3>${esc(title)}</h3>
            <div class="actions">
              ${
                cur
                  ? `<a class="ghost button small" href="/v1/legal/${doc}?format=html" target="_blank" rel="noopener">Web page</a>
                <a class="ghost button small" href="/v1/legal/${doc}" target="_blank" rel="noopener">Raw file</a>`
                  : ''
              }
              <label class="primary button small">Upload new version<input type="file" data-upload="${doc}" accept=".md,.markdown,.txt,.html,.htm,.pdf" hidden></label>
            </div>
          </div>
          <p class="muted">${cur ? `Current: v${cur.version}, ${esc(new Date(cur.updatedAt).toLocaleDateString())} · <code>/v1/legal/${doc}</code>` : 'Not published yet: the API returns 404.'}</p>
          <p class="status" data-status="${doc}" role="status"></p>
          ${rows ? `<div class="table-wrap"><table><thead><tr><th>Version</th><th>Type</th><th class="num">Size</th><th>Uploaded</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : ''}
        </section>`;
      })
      .join('');
    el.querySelectorAll('[data-upload]').forEach((input) => input.addEventListener('change', uploadLegal));
    el.querySelectorAll('[data-del]').forEach((b) =>
      b.addEventListener('click', () => deleteLegal(b.dataset.del, b.dataset.v)),
    );
  } catch (err) {
    el.innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

async function uploadLegal(e) {
  const doc = e.target.dataset.upload;
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  const type = LEGAL_EXT[file.name.split('.').pop().toLowerCase()];
  if (!type) return alert('Upload a .md, .txt, .html or .pdf file.');
  if (!confirm(`Publish ${file.name} as the new ${LEGAL[doc].toLowerCase()}? The app will see it right away.`)) return;
  try {
    const res = await fetch(`/admin/api/legal/${doc}`, {
      method: 'POST',
      headers: { 'X-Beacon-Admin': '1', 'Content-Type': type },
      body: file,
      credentials: 'same-origin',
    });
    if (res.status === 401) return showLogin();
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
    await loadLegal();
    const s = document.querySelector(`[data-status="${doc}"]`);
    s.textContent = `Published v${out.version}`;
    s.className = 'status ok';
  } catch (err) {
    alert(err.message);
  }
}

async function deleteLegal(doc, version) {
  if (!confirm(`Delete ${LEGAL[doc].toLowerCase()} v${version}? Its URL will stop working.`)) return;
  try {
    await api(`/legal/${doc}/versions/${version}`, { method: 'DELETE' });
    await loadLegal();
  } catch (err) {
    alert(err.message);
  }
}

// ---- Notifications ------------------------------------------------------------------------
let notifyPaused = false;
const fmtWhen = (ms) => (ms ? new Date(ms).toLocaleString() : 'never');

async function loadNotify() {
  try {
    const s = await getJson('/notify/summary');
    fillTestForm(s);
    notifyPaused = s.pause.admin;
    $('#notify-pause').textContent = s.pause.admin ? 'Resume polling' : 'Pause polling';
    $('#notify-pause').disabled = !s.enabled;
    const banner = $('#notify-banner');
    if (!s.enabled) {
      banner.textContent = 'Disabled (NOTIFY_ENABLED=0): the API answers 503 and nothing is polled.';
      banner.className = 'status';
    } else if (s.pause.paused) {
      banner.textContent = `Polling paused: ${s.pause.reason ?? ''}${s.pause.autoUntil ? ` (until ${new Date(s.pause.autoUntil).toLocaleTimeString()})` : ''}`;
      banner.className = 'status err';
    } else {
      banner.textContent = 'Polling on.';
      banner.className = 'status ok';
    }
    const sub = s.subscriptions;
    const platforms = `iOS ${fmt.format(sub.ios.active + sub.ios.refresh)}${s.configured.ios ? '' : ' (APNs off)'} · Android ${fmt.format(sub.android.active + sub.android.refresh)}${s.configured.android ? '' : ' (FCM off)'}`;
    const tiles = [
      ['Subscriptions', sub.total, platforms],
      [
        'Active',
        sub.ios.active + sub.android.active,
        `iOS ${fmt.format(sub.ios.active)} · Android ${fmt.format(sub.android.active)}`,
      ],
      ['Waiting for a new link', sub.ios.refresh + sub.android.refresh, 'Status "refresh"'],
      ['Timetables polled', s.feeds.ok, `${fmt.format(s.feeds.dead)} without a working link`],
      [
        'Requests · 24 h',
        s.requests24h.total,
        `${fmtPct(100 * s.requests24h.errorRate)} errors (${fmt.format(s.requests24h.failed)})`,
      ],
      ['Pushes · 24 h', s.pushes24h.sent, `${fmt.format(s.pushes24h.failed)} failed`],
    ];
    $('#notify-tiles').innerHTML =
      tiles
        .map(
          ([label, value, sub]) =>
            `<div class="card tile"><div class="label">${esc(label)}</div><div class="value">${fmt.format(value)}</div><div class="sub">${esc(sub)}</div></div>`,
        )
        .join('') +
      `<div class="card tile"><div class="label">Last successful poll</div><div class="sub">${esc(fmtWhen(s.lastOkPollAt))}</div></div>`;
  } catch (err) {
    $('#notify-tiles').innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

$('#notify-refresh').addEventListener('click', loadNotify);
$('#notify-pause').addEventListener('click', async () => {
  const pause = !notifyPaused;
  if (pause && !confirm('Pause all requests to the university? Notifications stop until you resume.')) return;
  try {
    await api('/notify/pause', { method: 'PUT', body: { paused: pause } });
  } catch (err) {
    alert(err.message);
  }
  loadNotify();
});

// ---- Test notification -------------------------------------------------------------------
const TEST_TEXTS = {
  'edt-change': ['Emploi du temps modifié', 'Notification de test : un cours a changé.'],
  'edt-refresh': ['Reconnecte-toi à Beacon', 'Notification de test : le lien de ton emploi du temps a expiré.'],
};
const RESULTS = {
  ok: ['Delivered to Apple / Google: it should show on the device.', 'ok'],
  dead: ['This token is invalid or no longer registered (or not for this app / environment).', 'err'],
  retry: ['No answer, or a temporary error: try again in a moment.', 'err'],
  error: ['Refused.', 'err'],
};
const testForm = $('#test-push-form');
// Through `elements`: a form's own properties (title…) could shadow its fields.
const field = (name) => testForm.elements.namedItem(name);

function syncTestForm() {
  const ios = field('platform').value === 'ios';
  for (const el of testForm.querySelectorAll('[data-ios]')) el.hidden = !ios;
  const [title, body] = TEST_TEXTS[field('type').value];
  field('title').value = title;
  field('body').value = body;
}
field('platform').addEventListener('change', syncTestForm);
field('type').addEventListener('change', syncTestForm);
syncTestForm();

/** Called by loadNotify with the summary: which apps and platforms can be tested. */
function fillTestForm(s) {
  const current = field('bundleId').value;
  field('bundleId').innerHTML = s.iosBundleIds.map((id) => `<option>${esc(id)}</option>`).join('');
  if (s.iosBundleIds.includes(current)) field('bundleId').value = current;
  for (const opt of field('platform').options) {
    const on = s.configured[opt.value];
    opt.textContent = `${opt.value === 'ios' ? 'iOS' : 'Android'}${on ? '' : ' (not configured)'}`;
  }
}

testForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const status = $('#test-push-status');
  const button = testForm.querySelector('button[type="submit"]');
  const f = Object.fromEntries(new FormData(testForm));
  const ios = f.platform === 'ios';
  const body = {
    platform: f.platform,
    pushToken: f.pushToken,
    type: f.type,
    title: f.title,
    body: f.body,
    ...(ios ? { bundleId: f.bundleId, apnsEnv: f.apnsEnv } : {}),
  };
  button.disabled = true;
  status.className = 'status';
  status.textContent = 'Sending…';
  try {
    const r = await getJsonPost('/notify/test-push', body);
    const [text, cls] = RESULTS[r.result] ?? [r.result, 'err'];
    status.textContent = `${text}${r.detail ? ` (${r.detail})` : ''}`;
    status.className = `status ${cls}`;
  } catch (err) {
    status.textContent = err.message;
    status.className = 'status err';
  } finally {
    button.disabled = false;
  }
});

// ---- Boot ---------------------------------------------------------------------------------
fetch('/admin/api/session', { credentials: 'same-origin' })
  .then((r) => r.json())
  .then((s) => (s.loggedIn ? showApp() : showLogin()))
  .catch(showLogin);
