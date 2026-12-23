// Demo page for the Follow-up integration. Every value from the API is shown with textContent,
// never as HTML (names and subject titles are data).
'use strict';

const API = '/api/v1/integration';
const $ = (id) => document.getElementById(id);

let token = sessionStorage.getItem('fu-key') || '';
let nextCursor = null;
let apiUrl = 'http://localhost:4000';
let lastShown = null; // { method, path, res, json, ms, sentBody, view } to redraw when the switch changes

// ---------- names on screen ----------
const masked = () => $('mask-names').checked;

/** "Sok Dara" → "S… D…" when names are hidden. Works for Khmer too (first character per word). */
function nameOf(v) {
  if (v === null || v === undefined) return v;
  if (!masked()) return v;
  return String(v)
    .trim()
    .split(/\s+/)
    .map((w) => Array.from(w)[0] + '…')
    .join(' ');
}

/** Copy of a JSON value with every fullName hidden (for the raw views). */
function maskJson(v) {
  if (!masked() || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(maskJson);
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = k === 'fullName' ? nameOf(x) : maskJson(x);
  return out;
}

// ---------- small DOM helpers ----------
function el(tag, text, cls) {
  const n = document.createElement(tag);
  if (text !== undefined && text !== null) n.textContent = String(text);
  if (cls) n.className = cls;
  return n;
}

function table(columns, rows) {
  const t = el('table');
  const head = el('tr');
  for (const c of columns) head.append(el('th', c.label));
  t.append(head);
  for (const r of rows) {
    const tr = el('tr');
    for (const c of columns) {
      const v = c.get(r);
      const td = el('td');
      if (v instanceof Node) td.append(v);
      else td.textContent = v === null || v === undefined ? '—' : String(v);
      tr.append(td);
    }
    t.append(tr);
  }
  return t;
}

const studentColumns = [
  { label: 'ID', get: (s) => s.studentId },
  { label: 'Full name', get: (s) => nameOf(s.fullName) },
  { label: 'Gender', get: (s) => s.gender },
  { label: 'Term', get: (s) => s.currentTerm?.number },
  { label: 'Class', get: (s) => s.class },
  { label: 'Program', get: (s) => s.program?.code },
];

const shortToken = (t) => (t ? t.slice(0, 10) + '…' + t.slice(-4) : '');

// ---------- API key ----------
function showToken() {
  const info = $('token-info');
  info.replaceChildren();
  if (!token) {
    info.textContent = 'No key yet.';
    return;
  }
  info.append(el('span', 'Key in use (kept in this tab only): '));
  info.append(el('span', shortToken(token), 'token'));
}

function setToken(t) {
  token = t;
  if (t) sessionStorage.setItem('fu-key', t);
  else sessionStorage.removeItem('fu-key');
  showToken();
}

// ---------- calling the API ----------
async function call(method, path, body, view) {
  const headers = { Accept: 'application/json' };
  const sendsToken = Boolean(token);
  if (sendsToken) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Content-Type'] = 'application/json';
  const started = performance.now();
  let res;
  try {
    res = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  } catch {
    $('res-line').className = 'status bad';
    $('res-line').textContent = 'The demo server on port 4100 is not reachable.';
    return { res: { ok: false, status: 0 }, json: null };
  }
  const ms = Math.round(performance.now() - started);
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* empty body */
  }
  const sentBody = body ? { ...body, ...(body.password !== undefined ? { password: '••••••••' } : {}) } : null;
  lastShown = { method, path, status: res.status, statusText: res.statusText, retry: res.headers.get('retry-after'), json, ms, sentBody, sendsToken, view };
  redraw();
  return { res, json };
}

/** Draws the last call: status line, request, response JSON and its table view. */
function redraw() {
  if (!lastShown) return;
  const { method, path, status, statusText, retry, json, ms, sentBody, sendsToken, view } = lastShown;
  const ok = status >= 200 && status < 300;
  const line = $('res-line');
  line.className = 'status ' + (ok ? 'ok' : [429, 503, 410].includes(status) ? 'warn' : 'bad');
  line.textContent =
    `${method} ${shownPath(path)} → ${status} ${statusText} (${ms} ms)` +
    (retry ? ` · Retry-After: ${retry}s` : '') +
    (json?.error?.code ? ` · ${json.error.code}` : '');

  const lines = [`${method} ${apiUrl}${API}${shownPath(path)}`, 'Accept: application/json'];
  if (sendsToken) lines.push(`Authorization: Bearer ${shortToken(token)}`);
  if (sentBody) lines.push('Content-Type: application/json', '', JSON.stringify(sentBody, null, 2));
  $('req-raw').textContent = lines.join('\n');

  let shownJson = maskJson(json);
  if (shownJson?.token) shownJson = { ...shownJson, token: shortToken(shownJson.token) };
  $('res-raw').textContent = json ? JSON.stringify(shownJson, null, 2) : '(no body)';

  $('res-table').replaceChildren();
  if (ok && view) $('res-table').append(view(json));
}

/** Hides the search text in what is shown when names are hidden (it may be part of a name). */
function shownPath(path) {
  if (!masked()) return path;
  return path.replace(/([?&]q=)[^&]*/, '$1…');
}

// ---------- 1. API key ----------
// "Use this key" checks it with a harmless call: an unknown generation answers 404
// GENERATION_NOT_FOUND when the key is right, 401 when it is wrong.
$('f-login').addEventListener('submit', async (e) => {
  e.preventDefault();
  setToken($('api-key').value.trim());
  $('api-key').value = '';
  await call('GET', '/generations/KEY-CHECK/students/sync?limit=1', null, null);
  const code = lastShown?.json?.error?.code;
  const line = $('res-line');
  if (code === 'GENERATION_NOT_FOUND') {
    line.className = 'status ok';
    line.textContent += ' · key accepted (404 for the made-up generation is expected)';
  } else if (code === 'NOT_FOUND') {
    line.textContent += ' · the integration is off: INTEGRATION_API_KEY_HASHES is blank';
  }
});
$('btn-forget').addEventListener('click', () => setToken(''));

// ---------- 2. search ----------
function searchView(json) {
  const wrap = el('div');
  wrap.append(el('p', `${json.students.length} student(s), ACTIVE only`, 'muted'));
  wrap.append(
    table(
      [
        ...studentColumns,
        {
          label: '',
          get: (s) => {
            const b = el('button', 'Open', 'secondary');
            b.type = 'button';
            b.style.marginTop = '0';
            b.addEventListener('click', () => {
              $('one-id').value = s.studentId;
              $('f-one').requestSubmit();
            });
            return b;
          },
        },
      ],
      json.students,
    ),
  );
  return wrap;
}

$('f-search').addEventListener('submit', async (e) => {
  e.preventDefault();
  const gen = encodeURIComponent($('search-gen').value.trim());
  const q = encodeURIComponent($('search-q').value);
  const limit = encodeURIComponent($('search-limit').value || '20');
  await call('GET', `/generations/${gen}/students?q=${q}&limit=${limit}`, null, searchView);
});

// ---------- 3. get one / sync one ----------
function oneView(json) {
  const wrap = el('div');
  wrap.append(
    el(
      'p',
      `${json.studentId} · ${nameOf(json.fullName)} · Term ${json.currentTerm?.number ?? '—'} · Class ${json.class ?? '—'} · ${json.program?.code ?? '—'}`,
    ),
  );
  if (!json.terms?.length) wrap.append(el('p', 'No released marks yet.', 'muted'));
  for (const term of json.terms ?? []) {
    wrap.append(el('h3', `Term ${term.termNumber}`));
    wrap.append(
      table(
        [
          { label: 'Code', get: (s) => s.subjectCode },
          { label: 'Subject', get: (s) => s.subjectName },
          { label: 'Status', get: (s) => s.status },
          { label: 'Final', get: (s) => s.finalScore },
          { label: 'Grade', get: (s) => (s.grade === 'E' ? el('span', 'E (fail)', 'pill fail') : s.grade) },
        ],
        term.subjects,
      ),
    );
  }
  return wrap;
}

$('f-one').addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = encodeURIComponent($('one-id').value.trim());
  await call('GET', `/students/${id}`, null, oneView);
});

$('btn-sync-one').addEventListener('click', async () => {
  const id = encodeURIComponent($('one-id').value.trim());
  if (!id) return;
  await call('GET', `/students/${id}/sync`, null, (json) =>
    table(
      [...studentColumns, { label: 'Status', get: (s) => s.studyStatus }],
      [json],
    ),
  );
});

// ---------- 4. sync generation ----------
function syncPath(cursor) {
  const gen = encodeURIComponent($('sync-gen').value.trim());
  const params = new URLSearchParams();
  params.set('limit', $('sync-limit').value || '200');
  if (cursor) params.set('cursor', cursor);
  return `/generations/${gen}/students/sync?${params}`;
}

function syncView(label) {
  return (json) => {
    const wrap = el('div');
    wrap.append(
      el(
        'p',
        `${label}: ${json.students.length} student(s) · nextCursor: ${json.nextCursor ? 'yes' : 'null (last page)'}`,
        'muted',
      ),
    );
    wrap.append(
      table(
        [...studentColumns, { label: 'Status', get: (s) => s.studyStatus }],
        json.students,
      ),
    );
    return wrap;
  };
}

function afterSync(json) {
  nextCursor = json.nextCursor;
  $('btn-next').disabled = !nextCursor;
}

$('f-sync').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('sync-info').textContent = '';
  const { res, json } = await call('GET', syncPath(null), null, syncView('First page'));
  if (res.ok) afterSync(json);
});

$('btn-next').addEventListener('click', async () => {
  if (!nextCursor) return;
  const { res, json } = await call('GET', syncPath(nextCursor), null, syncView('Next page'));
  if (res.ok) afterSync(json);
});

$('btn-all').addEventListener('click', async () => {
  const all = [];
  let cursor = null;
  let pages = 0;
  do {
    const { res, json } = await call('GET', syncPath(cursor), null, syncView(`Page ${pages + 1}`));
    if (!res.ok) return;
    pages++;
    all.push(...json.students);
    cursor = json.nextCursor;
    afterSync(json);
  } while (cursor && pages < 100);
  const counts = {};
  for (const s of all) counts[s.studyStatus] = (counts[s.studyStatus] ?? 0) + 1;
  $('sync-info').textContent =
    `${pages} page(s), ${all.length} students: ` +
    Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ');
  const merged = { students: all, nextCursor: null };
  $('res-table').replaceChildren(syncView('All pages')(merged));
  lastShown.view = () => syncView('All pages')(merged);
});

// ---------- 5. Part B receiver ----------
async function mockPost(path, body) {
  await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  refreshMock();
}

$('mock-mode').addEventListener('change', (e) => mockPost('/mock/mode', { mode: e.target.value }));
$('mock-login').addEventListener('change', (e) => mockPost('/mock/mode', { loginMode: e.target.value }));
$('btn-forget-mock').addEventListener('click', () => mockPost('/mock/mode', { forgetTokens: true }));
$('btn-clear').addEventListener('click', () => mockPost('/mock/clear'));

let mockState = null;

async function refreshMock() {
  try {
    mockState = await (await fetch('/mock/state')).json();
  } catch {
    $('mock-config').textContent = 'The demo server on port 4100 is not reachable.';
    return;
  }
  apiUrl = mockState.apiUrl || apiUrl;
  drawMock();
}

function drawMock() {
  const state = mockState;
  if (!state) return;
  $('mock-config').textContent = state.configured
    ? `SSRS posts here because FOLLOWUP_BASE_URL=http://localhost:4100 and FOLLOWUP_USERNAME=${state.username} (from .env). Valid SSRS tokens here: ${state.validTokens}.`
    : 'FOLLOWUP_USERNAME / FOLLOWUP_PASSWORD are not set in .env, so SSRS cannot sign in here.';
  if (document.activeElement !== $('mock-mode')) $('mock-mode').value = state.mode;
  if (document.activeElement !== $('mock-login')) $('mock-login').value = state.loginMode;
  $('posts-count').textContent = `(${state.posts.length})`;

  const box = $('posts');
  // Keep open "details" open across refreshes.
  const open = new Set([...box.querySelectorAll('details[open]')].map((d) => d.dataset.key));
  box.replaceChildren();
  if (state.posts.length === 0) box.append(el('p', 'No post yet. Release a term in the admin site.', 'muted'));
  for (const p of state.posts) {
    const b = p.body ?? {};
    const card = el('div', undefined, 'post');
    const head = el('div');
    head.append(el('span', p.answered === 200 ? '200 received' : '409 already received', 'pill ' + (p.answered === 200 ? 'ok' : 'warn')));
    head.append(
      el(
        'span',
        `  ${new Date(p.receivedAt).toLocaleTimeString()} · ${b.generationCode ?? '?'} Term ${b.termNumber ?? '?'} · ${b.student?.studentId ?? '?'} ${nameOf(b.student?.fullName) ?? ''}` +
          (p.duplicate ? ' · same Idempotency-Key as an earlier post' : ''),
      ),
    );
    card.append(head);
    card.append(
      el(
        'div',
        `Idempotency-Key ${p.headers?.['Idempotency-Key'] ?? '—'}${p.headerMatchesBody ? '' : ' (header ≠ body!)'} · released ${b.releasedAt ?? '?'}`,
        'muted',
      ),
    );
    if (Array.isArray(b.failedSubjects)) {
      card.append(
        table(
          [
            { label: 'Code', get: (s) => s.subjectCode },
            { label: 'Subject', get: (s) => s.subjectName },
            { label: 'Final', get: (s) => s.finalScore },
            { label: 'Grade', get: (s) => s.grade },
          ],
          b.failedSubjects,
        ),
      );
    }
    const det = el('details');
    det.dataset.key = p.receivedAt + (p.headers?.['Idempotency-Key'] ?? '');
    if (open.has(det.dataset.key)) det.open = true;
    det.append(el('summary', 'Full request as received'));
    const reqLines = [
      'POST /api/ssrs/failing-students',
      ...Object.entries(p.headers ?? {}).map(([k, v]) => `${k}: ${v ?? '—'}`),
      '',
      JSON.stringify(maskJson(b), null, 2),
    ];
    det.append(el('pre', reqLines.join('\n')));
    card.append(det);
    box.append(card);
  }

  const ev = $('events');
  ev.replaceChildren();
  if (state.events.length === 0) ev.append(el('div', 'Nothing yet.'));
  for (const e of state.events.slice(0, 25)) {
    ev.append(
      el(
        'div',
        `${new Date(e.at).toLocaleTimeString()} · ${e.kind}${e.status ? ' · ' + e.status : ''}${e.reason ? ' (' + e.reason + ')' : ''}`,
      ),
    );
  }
}

$('mask-names').addEventListener('change', () => {
  redraw();
  drawMock();
});

showToken();
refreshMock();
setInterval(refreshMock, 2000);
