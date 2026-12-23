#!/usr/bin/env node
/**
 * Local demo page for the Follow-up integration (docs/integration/follow-up-api.md).
 * Development only. Never run it on the beta or production server.
 *
 *   node scripts/integration-playground/server.mjs        → http://localhost:4100
 *
 * It does three things on one port:
 *   1. Serves the demo page (index.html, app.js).
 *   2. Forwards /api/v1/integration/* to the SSRS API (API_URL, default http://localhost:4000), so
 *      the page calls the integration routes from its own origin (no CORS needed). Never forwards cookies.
 *   3. Plays the Follow-up system for Part B: POST /api/ssrs/auth/login and
 *      POST /api/ssrs/failing-students. Point SSRS at it with FOLLOWUP_BASE_URL=http://localhost:4100
 *      FOLLOWUP_POSTS_ENABLED=true and the same FOLLOWUP_USERNAME / FOLLOWUP_PASSWORD (read from the repo's .env).
 *      Received posts are kept in memory only.
 *
 * Both features are off by default: set FOLLOWUP_POSTS_ENABLED=true for the posts, and
 * INTEGRATION_STUDENT_RESULTS_ENABLED=true for "get one student with marks" (else 404).
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');

/** Reads only the keys we need from the repo's .env (no other value is kept). */
function readEnv(keys) {
  const out = {};
  try {
    for (const line of readFileSync(join(repoRoot, '.env'), 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (!m || !keys.includes(m[1])) continue;
      out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch {
    /* no .env: defaults below */
  }
  return out;
}

const env = { ...readEnv(['FOLLOWUP_USERNAME', 'FOLLOWUP_PASSWORD', 'API_PORT']), ...process.env };
const PORT = Number(process.env.PLAYGROUND_PORT ?? 4100);
const API_URL = process.env.API_URL ?? `http://localhost:${env.API_PORT || 4000}`;
const MOCK_USER = env.FOLLOWUP_USERNAME ?? '';
const MOCK_PASS = env.FOLLOWUP_PASSWORD ?? '';
const MAX_BODY = 1024 * 1024;
const MODES = ['ok', 'fail500', 'fail401', 'fail409', 'fail422', 'slow'];

// ---- Mock Follow-up state (memory only) ------------------------------------------------------
let mode = 'ok'; // how posts are answered
let loginMode = 'ok'; // ok | reject
const tokens = new Map(); // token → expiresAt ms
const posts = []; // newest first, at most 200
const seenKeys = new Set();
const events = []; // sign-ins, refusals, accepted posts; newest first, at most 200

function note(kind, detail = {}) {
  events.unshift({ at: new Date().toISOString(), kind, ...detail });
  events.length = Math.min(events.length, 200);
}

function sameText(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

// ---- Helpers --------------------------------------------------------------------------------
function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseJson(buf) {
  try {
    return JSON.parse(buf.toString('utf8') || '{}');
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
};

/**
 * Only this computer's own page may talk to us. Checking the Host header stops a web page that
 * points its own name at 127.0.0.1 (DNS rebinding) from reading the posts, which carry names.
 */
const HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
function isLocal(req) {
  const origin = req.headers.origin;
  return (
    HOSTS.has(req.headers.host ?? '') &&
    (origin === undefined || HOSTS.has(origin.replace(/^http:\/\//, '')))
  );
}

// ---- Server ---------------------------------------------------------------------------------
const server = createServer(async (req, res) => {
  if (!isLocal(req)) {
    send(res, 403, { error: 'only from this computer' });
    return;
  }
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const path = url.pathname;

  try {
    // 1. Static page
    if (req.method === 'GET' && STATIC[path]) {
      const [file, type] = STATIC[path];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(readFileSync(join(here, file)));
      return;
    }

    // 2. Forward the SSRS integration routes (only these; never cookies)
    if (path.startsWith('/api/v1/integration/')) {
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
      const headers = { Accept: 'application/json' };
      if (req.headers.authorization) headers.Authorization = req.headers.authorization;
      if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
      let upstream;
      try {
        upstream = await fetch(API_URL + path + url.search, {
          method: req.method,
          headers,
          body,
          redirect: 'manual',
        });
      } catch {
        send(res, 502, {
          error: { code: 'PLAYGROUND_API_DOWN', message: `SSRS API not reachable at ${API_URL}` },
        });
        return;
      }
      const out = Buffer.from(await upstream.arrayBuffer());
      const pass = { 'Cache-Control': 'no-store' };
      for (const h of ['content-type', 'retry-after', 'x-request-id']) {
        const v = upstream.headers.get(h);
        if (v) pass[h] = v;
      }
      res.writeHead(upstream.status, pass);
      res.end(out);
      return;
    }

    // 3a. Mock Follow-up: their sign-in (B1)
    if (req.method === 'POST' && path === '/api/ssrs/auth/login') {
      const body = parseJson(await readBody(req));
      const ok =
        loginMode === 'ok' &&
        MOCK_USER !== '' &&
        body &&
        sameText(body.username ?? '', MOCK_USER) &&
        sameText(body.password ?? '', MOCK_PASS);
      if (!ok) {
        note('SSRS sign-in refused', {
          status: 401,
          reason: loginMode === 'reject' ? 'forced' : 'wrong credentials',
        });
        send(res, 401, { error: 'invalid credentials' });
        return;
      }
      const token = 'mock_' + randomBytes(24).toString('base64url');
      const expiresAt = Date.now() + 60 * 60_000;
      tokens.set(token, expiresAt);
      note('SSRS signed in', { status: 200 });
      send(res, 200, { token, expiresAt: new Date(expiresAt).toISOString() });
      return;
    }

    // 3b. Mock Follow-up: their post endpoint (B2)
    if (req.method === 'POST' && path === '/api/ssrs/failing-students') {
      const raw = await readBody(req);
      const auth = req.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      const exp = tokens.get(token);
      if (mode === 'fail401' || !exp || exp < Date.now()) {
        tokens.delete(token);
        note('Post refused', {
          status: 401,
          reason: mode === 'fail401' ? 'forced' : 'token not valid',
        });
        send(res, 401, { error: 'token not valid' });
        return;
      }
      if (mode === 'slow') await sleep(12_000);
      if (mode === 'fail500') {
        note('Post refused', { status: 500, reason: 'simulated outage' });
        send(res, 500, { error: 'simulated outage' });
        return;
      }
      if (mode === 'fail422') {
        note('Post refused', { status: 422, reason: 'simulated permanent rejection' });
        send(res, 422, { error: 'simulated permanent rejection' });
        return;
      }
      const body = parseJson(raw);
      const key = String(req.headers['idempotency-key'] ?? body?.idempotencyKey ?? '');
      const duplicate = seenKeys.has(key);
      seenKeys.add(key);
      const status = mode === 'fail409' || duplicate ? 409 : 200;
      posts.unshift({
        receivedAt: new Date().toISOString(),
        answered: status,
        duplicate,
        headers: {
          'Content-Type': req.headers['content-type'] ?? null,
          Authorization: 'Bearer mock_…',
          'Idempotency-Key': req.headers['idempotency-key'] ?? null,
        },
        headerMatchesBody: key === body?.idempotencyKey,
        body,
      });
      posts.length = Math.min(posts.length, 200);
      note(status === 200 ? 'Post received' : 'Post answered 409', {
        status,
        reason: duplicate ? 'same Idempotency-Key seen before' : undefined,
      });
      send(res, status, { status: status === 200 ? 'received' : 'already received' });
      return;
    }

    // 4. Page controls for the mock
    if (req.method === 'GET' && path === '/mock/state') {
      send(res, 200, {
        mode,
        loginMode,
        apiUrl: API_URL,
        configured: MOCK_USER !== '' && MOCK_PASS !== '',
        username: MOCK_USER || null,
        validTokens: [...tokens.values()].filter((t) => t > Date.now()).length,
        posts,
        events,
      });
      return;
    }
    if (req.method === 'POST' && path === '/mock/mode') {
      const body = parseJson(await readBody(req)) ?? {};
      if (MODES.includes(body.mode)) mode = body.mode;
      if (['ok', 'reject'].includes(body.loginMode)) loginMode = body.loginMode;
      if (body.forgetTokens) {
        tokens.clear();
        note('Demo: SSRS token expired by hand');
      }
      send(res, 200, { mode, loginMode });
      return;
    }
    if (req.method === 'POST' && path === '/mock/clear') {
      posts.length = 0;
      events.length = 0;
      seenKeys.clear();
      send(res, 200, { cleared: true });
      return;
    }

    send(res, 404, { error: 'not found' });
  } catch (err) {
    send(res, 502, {
      error: 'playground error',
      detail: err instanceof Error ? err.message : String(err),
    });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  process.stdout.write(
    `Integration playground on http://localhost:${PORT} → API ${API_URL}\n` +
      (MOCK_USER
        ? `Mock Follow-up accepts FOLLOWUP_USERNAME from .env (password not shown).\n`
        : `Mock Follow-up has no credentials: set FOLLOWUP_USERNAME / FOLLOWUP_PASSWORD in .env.\n`),
  );
});
