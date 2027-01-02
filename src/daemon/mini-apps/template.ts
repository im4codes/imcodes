/**
 * Built-in zero-dependency Node ESM starter template for IM.codes Mini-Apps.
 * Uses native `node:sqlite` (WAL) with safe atomic JSON fallback on Node <22.5,
 * enforces strict 127.0.0.1 binding and loopback-only CORS, exposes standard
 * health/schema/CRUD/SSE/version endpoints, and ships a clean responsive UI.
 */
import { MINI_APP_AI_INTEGRATION_HINT, MINI_APPS_LIMITS } from '../../../shared/mini-apps.js';

export interface MiniAppTemplateOptions {
  appId: string;
  name: string;
  description?: string;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildStarterServerMjs(options: MiniAppTemplateOptions): string {
  const safeAppId = JSON.stringify(options.appId);
  const safeName = JSON.stringify(options.name);
  const safeDescription = JSON.stringify(options.description ?? '');
  const safeAiIntegration = JSON.stringify(MINI_APP_AI_INTEGRATION_HINT);
  const keepaliveMs = MINI_APPS_LIMITS.SSE_KEEPALIVE_INTERVAL_MS;

  return `// ${MINI_APP_AI_INTEGRATION_HINT}
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_ID = process.env.IMCODES_APP_ID || ${safeAppId};
const APP_NAME = ${safeName};
const APP_DESCRIPTION = ${safeDescription};
const APP_VERSION = '1.0.0';
const HOST = '127.0.0.1';
const PORT = Math.max(1, Math.min(65535, Number.parseInt(process.env.PORT || '18400', 10) || 18400));
const APP_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR_REAL = realpathSync(APP_DIR);
const SSE_KEEPALIVE_MS = ${keepaliveMs};
const MAX_BODY_BYTES = 256 * 1024;
const ALLOWED_STATUSES = new Set(['open', 'in_progress', 'done']);
const STARTED_AT = Date.now();

function assertContained(baseReal, targetPath, allowEqual = false) {
  const resolvedBase = realpathSync(baseReal);
  const resolvedTarget = resolve(resolvedBase, targetPath);
  const rel = relative(resolvedBase, resolvedTarget);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Path escapes mini-app directory: ' + targetPath);
  }
  if (!rel) {
    if (allowEqual) return resolvedBase;
    throw new Error('Path must point inside mini-app directory');
  }
  let current = resolvedBase;
  for (const segment of rel.split(/[\\\\/]+/).filter(Boolean)) {
    current = join(current, segment);
    let st;
    try { st = lstatSync(current); } catch (err) {
      if (err && err.code === 'ENOENT') break;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error('Symlink is not allowed inside mini-app directory: ' + rel);
    }
    const currentReal = realpathSync(current);
    const curRel = relative(resolvedBase, currentReal);
    if (curRel.startsWith('..') || isAbsolute(curRel)) {
      throw new Error('Resolved path escapes mini-app directory: ' + rel);
    }
  }
  return resolvedTarget;
}

const STATIC_DIR = assertContained(APP_DIR_REAL, join(APP_DIR_REAL, 'static'));
const DATA_DIR = assertContained(
  APP_DIR_REAL,
  process.env.IMCODES_APP_DATA_DIR || join(APP_DIR_REAL, 'data'),
);
mkdirSync(DATA_DIR, { recursive: true });
assertContained(APP_DIR_REAL, DATA_DIR);

function isNodeWithoutBuiltinSqlite() {
  const parts = String(process.versions.node || '0.0').split('.');
  const major = Number.parseInt(parts[0] || '0', 10);
  const minor = Number.parseInt(parts[1] || '0', 10);
  return major < 22 || (major === 22 && minor < 5);
}

function isSafeLoopbackOrigin(origin) {
  if (typeof origin !== 'string' || !origin || origin === '*' || origin === 'null') return false;
  let parsed;
  try { parsed = new URL(origin); } catch { return false; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.origin !== origin) return false;
  const host = parsed.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
}

function createStorage() {
  return (async () => {
    let sqlite = null;
    try {
      sqlite = await import('node:sqlite');
    } catch (err) {
      const code = err && err.code;
      const missingBuiltin =
        code === 'ERR_UNKNOWN_BUILTIN_MODULE'
        || code === 'ERR_MODULE_NOT_FOUND'
        || code === 'MODULE_NOT_FOUND';
      if (!missingBuiltin || !isNodeWithoutBuiltinSqlite()) {
        throw err;
      }
      process.stderr.write('[mini-app] node:sqlite unavailable on Node ' + process.versions.node + ', falling back to atomic JSON storage\\n');
    }

    if (sqlite && typeof sqlite.DatabaseSync !== 'function') {
      if (!isNodeWithoutBuiltinSqlite()) {
        throw new Error('node:sqlite loaded without DatabaseSync on Node ' + process.versions.node);
      }
      sqlite = null;
    }

    if (sqlite) {
      const dbPath = assertContained(APP_DIR_REAL, join(DATA_DIR, 'app.sqlite'));
      assertContained(APP_DIR_REAL, dbPath + '-wal');
      assertContained(APP_DIR_REAL, dbPath + '-shm');
      assertContained(APP_DIR_REAL, dbPath + '-journal');
      const db = new sqlite.DatabaseSync(dbPath);
      try {
        db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
        db.exec(\`
          CREATE TABLE IF NOT EXISTS items (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            note TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'open',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          )
        \`);
      } catch (err) {
        try { db.close(); } catch { /* ignore */ }
        throw err;
      }
      const toItem = (row) => ({
        id: String(row.id),
        title: String(row.title),
        note: String(row.note),
        status: String(row.status),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      });
      return {
        kind: 'sqlite',
        listItems() {
          return db.prepare('SELECT id, title, note, status, created_at, updated_at FROM items ORDER BY updated_at DESC, id DESC').all().map(toItem);
        },
        createItem(input) {
          const now = Date.now();
          const item = {
            id: 'item_' + randomBytes(6).toString('hex'),
            title: input.title,
            note: input.note,
            status: input.status,
            createdAt: now,
            updatedAt: now,
          };
          db.prepare('INSERT INTO items (id, title, note, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
            item.id, item.title, item.note, item.status, item.createdAt, item.updatedAt,
          );
          return item;
        },
        updateItem(id, patch) {
          const row = db.prepare('SELECT id, title, note, status, created_at, updated_at FROM items WHERE id = ?').get(id);
          if (!row) return null;
          const current = toItem(row);
          const next = {
            ...current,
            title: patch.title !== undefined ? patch.title : current.title,
            note: patch.note !== undefined ? patch.note : current.note,
            status: patch.status !== undefined ? patch.status : current.status,
            updatedAt: Date.now(),
          };
          db.prepare('UPDATE items SET title = ?, note = ?, status = ?, updated_at = ? WHERE id = ?').run(
            next.title, next.note, next.status, next.updatedAt, id,
          );
          return next;
        },
        deleteItem(id) {
          const result = db.prepare('DELETE FROM items WHERE id = ?').run(id);
          return Number(result.changes || 0) > 0;
        },
        close() {
          try { db.close(); } catch { /* ignore */ }
        },
      };
    }

    const jsonPath = assertContained(APP_DIR_REAL, join(DATA_DIR, 'items.json'));
    let seq = 0;
    const readAll = () => {
      assertContained(APP_DIR_REAL, jsonPath);
      if (!existsSync(jsonPath)) return [];
      const parsed = JSON.parse(readFileSync(jsonPath, 'utf8'));
      if (!Array.isArray(parsed)) {
        throw new Error('Corrupt items.json: expected JSON array');
      }
      return parsed;
    };
    const writeAll = (items) => {
      assertContained(APP_DIR_REAL, jsonPath);
      seq += 1;
      const tmp = assertContained(APP_DIR_REAL, join(DATA_DIR, '.items.tmp-' + process.pid + '-' + seq));
      try {
        writeFileSync(tmp, JSON.stringify(items, null, 2) + '\\n');
        renameSync(tmp, jsonPath);
      } catch (err) {
        try { unlinkSync(tmp); } catch { /* ignore */ }
        throw err;
      }
    };
    return {
      kind: 'json',
      listItems() {
        return readAll().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      },
      createItem(input) {
        const items = readAll();
        const now = Date.now();
        const item = {
          id: 'item_' + randomBytes(6).toString('hex'),
          title: input.title,
          note: input.note,
          status: input.status,
          createdAt: now,
          updatedAt: now,
        };
        items.push(item);
        writeAll(items);
        return item;
      },
      updateItem(id, patch) {
        const items = readAll();
        const idx = items.findIndex((item) => item.id === id);
        if (idx < 0) return null;
        const current = items[idx];
        const next = {
          ...current,
          title: patch.title !== undefined ? patch.title : current.title,
          note: patch.note !== undefined ? patch.note : current.note,
          status: patch.status !== undefined ? patch.status : current.status,
          updatedAt: Date.now(),
        };
        items[idx] = next;
        writeAll(items);
        return next;
      },
      deleteItem(id) {
        const items = readAll();
        const next = items.filter((item) => item.id !== id);
        if (next.length === items.length) return false;
        writeAll(next);
        return true;
      },
      close() {},
    };
  })();
}

function sendJson(res, status, data, corsHeaders = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...corsHeaders,
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        rejectBody(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolveBody({});
      try { resolveBody(JSON.parse(raw)); } catch { rejectBody(Object.assign(new Error('Invalid JSON body'), { status: 400 })); }
    });
    req.on('error', rejectBody);
  });
}

function validateItemInput(body, partial = false) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Payload must be a JSON object' };
  }
  const out = {};
  if (!partial || body.title !== undefined) {
    if (typeof body.title !== 'string' || !body.title.trim() || body.title.trim().length > 160) {
      return { ok: false, error: 'title is required (1-160 chars)' };
    }
    out.title = body.title.trim();
  }
  if (body.note !== undefined) {
    if (typeof body.note !== 'string' || body.note.length > 2000) {
      return { ok: false, error: 'note must be a string (max 2000 chars)' };
    }
    out.note = body.note;
  } else if (!partial) {
    out.note = '';
  }
  if (body.status !== undefined) {
    if (typeof body.status !== 'string' || !ALLOWED_STATUSES.has(body.status)) {
      return { ok: false, error: 'status must be open, in_progress, or done' };
    }
    out.status = body.status;
  } else if (!partial) {
    out.status = 'open';
  }
  return { ok: true, value: out };
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const storage = await createStorage();
const sseClients = new Set();

function broadcast(eventName, payload) {
  const frame = 'event: ' + eventName + '\\ndata: ' + JSON.stringify(payload) + '\\n\\n';
  for (const client of sseClients) {
    try { client.write(frame); } catch { sseClients.delete(client); }
  }
}

const keepaliveTimer = setInterval(() => {
  for (const client of sseClients) {
    try { client.write(': ping\\n\\n'); } catch { sseClients.delete(client); }
  }
}, SSE_KEEPALIVE_MS);
keepaliveTimer.unref?.();

const schemaDoc = {
  appId: APP_ID,
  name: APP_NAME,
  version: APP_VERSION,
  description: APP_DESCRIPTION,
  storage: storage.kind,
  aiIntegration: ${safeAiIntegration},
  resources: {
    items: {
      fields: {
        id: 'string',
        title: 'string (1-160)',
        note: 'string (0-2000)',
        status: 'open | in_progress | done',
        createdAt: 'number (epoch ms)',
        updatedAt: 'number (epoch ms)',
      },
      endpoints: [
        'GET /api/items',
        'POST /api/items',
        'PUT /api/items/:id',
        'DELETE /api/items/:id',
      ],
    },
  },
  endpoints: {
    health: 'GET /api/health',
    version: 'GET /api/version',
    schema: 'GET /api/schema',
    events: 'GET /api/events',
  },
  events: ['items.changed'],
};

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', 'http://' + HOST + ':' + PORT);
  const pathname = reqUrl.pathname;
  const method = (req.method || 'GET').toUpperCase();
  const origin = req.headers.origin;
  const corsHeaders = {};

  if (origin !== undefined) {
    if (!isSafeLoopbackOrigin(origin)) {
      if (method === 'OPTIONS' || (method !== 'GET' && method !== 'HEAD')) {
        sendJson(res, 403, { error: 'Origin not allowed' });
        return;
      }
    } else {
      corsHeaders['Access-Control-Allow-Origin'] = origin;
      corsHeaders['Vary'] = 'Origin';
      corsHeaders['Access-Control-Allow-Methods'] = 'GET, POST, PUT, DELETE, OPTIONS';
      corsHeaders['Access-Control-Allow-Headers'] = 'Content-Type';
    }
  }

  if (method === 'OPTIONS') {
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }

  try {
    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        appId: APP_ID,
        name: APP_NAME,
        version: APP_VERSION,
        storage: storage.kind,
        uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
        port: PORT,
      }, corsHeaders);
      return;
    }

    if (method === 'GET' && pathname === '/api/version') {
      sendJson(res, 200, { appId: APP_ID, version: APP_VERSION, storage: storage.kind }, corsHeaders);
      return;
    }

    if (method === 'GET' && pathname === '/api/schema') {
      sendJson(res, 200, schemaDoc, corsHeaders);
      return;
    }

    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        ...corsHeaders,
      });
      res.write(': connected\\n\\n');
      sseClients.add(res);
      req.on('close', () => { sseClients.delete(res); });
      return;
    }

    if (method === 'GET' && pathname === '/api/items') {
      sendJson(res, 200, { items: storage.listItems() }, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === '/api/items') {
      const body = await readJsonBody(req);
      const checked = validateItemInput(body, false);
      if (!checked.ok) {
        sendJson(res, 400, { error: checked.error }, corsHeaders);
        return;
      }
      const item = storage.createItem(checked.value);
      broadcast('items.changed', { action: 'created', id: item.id, ts: Date.now() });
      sendJson(res, 201, { item }, corsHeaders);
      return;
    }

    const itemMatch = /^\\/api\\/items\\/([^/]+)$/.exec(pathname);
    if (itemMatch) {
      const id = decodeURIComponent(itemMatch[1]);
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const checked = validateItemInput(body, true);
        if (!checked.ok) {
          sendJson(res, 400, { error: checked.error }, corsHeaders);
          return;
        }
        const item = storage.updateItem(id, checked.value);
        if (!item) {
          sendJson(res, 404, { error: 'Item not found' }, corsHeaders);
          return;
        }
        broadcast('items.changed', { action: 'updated', id: item.id, ts: Date.now() });
        sendJson(res, 200, { item }, corsHeaders);
        return;
      }
      if (method === 'DELETE') {
        const deleted = storage.deleteItem(id);
        if (!deleted) {
          sendJson(res, 404, { error: 'Item not found' }, corsHeaders);
          return;
        }
        broadcast('items.changed', { action: 'deleted', id, ts: Date.now() });
        sendJson(res, 200, { deleted: true, id }, corsHeaders);
        return;
      }
    }

    if (method === 'GET' && (pathname === '/' || pathname.startsWith('/static/'))) {
      const rel = pathname === '/' ? 'index.html' : pathname.slice('/static/'.length);
      if (!rel || rel.includes('\\0') || rel.includes('\\\\')) {
        sendJson(res, 400, { error: 'Invalid path' }, corsHeaders);
        return;
      }
      assertContained(APP_DIR_REAL, STATIC_DIR);
      const staticReal = realpathSync(STATIC_DIR);
      const target = assertContained(staticReal, join(staticReal, rel));
      if (!existsSync(target)) {
        sendJson(res, 404, { error: 'Not found' }, corsHeaders);
        return;
      }
      const targetReal = realpathSync(target);
      const ext = extname(targetReal).toLowerCase();
      const body = readFileSync(targetReal);
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Content-Length': body.length,
        'Cache-Control': 'no-cache',
      });
      res.end(body);
      return;
    }

    sendJson(res, 404, { error: 'Not found' }, corsHeaders);
  } catch (err) {
    const status = typeof err?.status === 'number' ? err.status : 500;
    sendJson(res, status, { error: status >= 500 ? 'Internal server error' : String(err.message || err) }, corsHeaders);
  }
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(keepaliveTimer);
  for (const client of sseClients) {
    try { client.end(); } catch { /* ignore */ }
  }
  sseClients.clear();
  server.close(() => {
    storage.close();
    process.exit(0);
  });
  setTimeout(() => {
    storage.close();
    process.exit(0);
  }, 2000).unref?.();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(PORT, HOST, () => {
  process.stdout.write('[mini-app] ' + APP_ID + ' listening on http://' + HOST + ':' + PORT + ' (storage=' + storage.kind + ')\\n');
});
`;
}

export function buildStarterIndexHtml(options: MiniAppTemplateOptions): string {
  const escapedName = escapeHtml(options.name);
  const escapedDesc = escapeHtml(options.description || 'Local loopback workspace powered by IM.codes Mini-Apps Runtime.');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapedName}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --card: #ffffff;
      --border: #e2e6ed;
      --text: #161b22;
      --muted: #5c6675;
      --accent: #2563eb;
      --accent-hover: #1d4ed8;
      --ok-bg: #e7f6ec;
      --ok-fg: #166534;
      --warn-bg: #fef3c7;
      --warn-fg: #92400e;
      --danger: #dc2626;
      --pill-bg: #eef2ff;
      --pill-fg: #3730a3;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f1318;
        --card: #161c24;
        --border: #2a3340;
        --text: #eef2f7;
        --muted: #9aa5b5;
        --accent: #3b82f6;
        --accent-hover: #60a5fa;
        --ok-bg: #112c1d;
        --ok-fg: #86efac;
        --warn-bg: #362708;
        --warn-fg: #fcd34d;
        --danger: #f87171;
        --pill-bg: #1e2a47;
        --pill-fg: #93c5fd;
      }
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      overflow-x: hidden;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      line-height: 1.45;
    }
    .shell {
      max-width: 1080px;
      margin: 0 auto;
      padding: 24px 16px 40px;
    }
    header {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 20px;
    }
    .title-group h1 {
      margin: 0 0 4px;
      font-size: 1.45rem;
      font-weight: 700;
      overflow-wrap: anywhere;
    }
    .title-group p {
      margin: 0;
      color: var(--muted);
      font-size: 0.92rem;
      overflow-wrap: anywhere;
    }
    .badges {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 600;
      background: var(--pill-bg);
      color: var(--pill-fg);
      white-space: nowrap;
    }
    .badge.ok { background: var(--ok-bg); color: var(--ok-fg); }
    .badge.warn { background: var(--warn-bg); color: var(--warn-fg); }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: currentColor;
    }
    .stats {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
      min-width: 0;
    }
    .stat-label {
      font-size: 0.8rem;
      color: var(--muted);
      margin-bottom: 4px;
    }
    .stat-value {
      font-size: 1.55rem;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
    }
    .layout {
      display: grid;
      grid-template-columns: minmax(0, 340px) minmax(0, 1fr);
      gap: 16px;
      align-items: start;
    }
    .card h2 {
      margin: 0 0 12px;
      font-size: 1rem;
      font-weight: 600;
    }
    label {
      display: block;
      font-size: 0.82rem;
      color: var(--muted);
      margin-bottom: 4px;
    }
    input[type="text"], textarea, select {
      width: 100%;
      padding: 9px 11px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--bg);
      color: var(--text);
      font: inherit;
      font-size: 0.92rem;
      margin-bottom: 12px;
    }
    textarea { resize: vertical; min-height: 76px; }
    button {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 13px;
      font: inherit;
      font-size: 0.86rem;
      font-weight: 600;
      cursor: pointer;
      background: var(--card);
      color: var(--text);
      white-space: nowrap;
    }
    button.primary {
      width: 100%;
      background: var(--accent);
      border-color: var(--accent);
      color: #ffffff;
    }
    button.primary:hover { background: var(--accent-hover); }
    button.danger { color: var(--danger); }
    .form-error {
      margin: 8px 0 0;
      color: var(--danger);
      font-size: 0.82rem;
      min-height: 1.2em;
    }
    .list {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .item {
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
      background: var(--bg);
      min-width: 0;
    }
    .item-top {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 6px;
    }
    .item-title {
      font-weight: 600;
      overflow-wrap: anywhere;
      min-width: 0;
    }
    .item-note {
      color: var(--muted);
      font-size: 0.88rem;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      margin-bottom: 10px;
    }
    .item-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    .empty {
      color: var(--muted);
      font-size: 0.9rem;
      padding: 18px 0;
      text-align: center;
    }
    @media (max-width: 780px) {
      .layout { grid-template-columns: minmax(0, 1fr); }
      .stats { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
      .shell { padding: 16px 12px 32px; }
      .card { padding: 14px; }
      .stat-value { font-size: 1.25rem; }
    }
  </style>
</head>
<body>
  <div class="shell">
    <header>
      <div class="title-group">
        <h1>${escapedName}</h1>
        <p>${escapedDesc}</p>
      </div>
      <div class="badges">
        <span id="conn-badge" class="badge warn"><span class="dot"></span><span id="conn-text">Connecting</span></span>
        <span id="storage-badge" class="badge">Storage: -</span>
      </div>
    </header>

    <section class="stats" aria-label="Summary">
      <div class="card">
        <div class="stat-label">Total</div>
        <div id="stat-total" class="stat-value">0</div>
      </div>
      <div class="card">
        <div class="stat-label">Active</div>
        <div id="stat-active" class="stat-value">0</div>
      </div>
      <div class="card">
        <div class="stat-label">Done</div>
        <div id="stat-done" class="stat-value">0</div>
      </div>
    </section>

    <main class="layout">
      <section class="card" aria-label="Add item">
        <h2>New Item</h2>
        <form id="create-form">
          <label for="title-input">Title</label>
          <input id="title-input" name="title" type="text" maxlength="160" placeholder="Short item title" required />
          <label for="note-input">Notes</label>
          <textarea id="note-input" name="note" maxlength="2000" placeholder="Optional details"></textarea>
          <label for="status-select">Status</label>
          <select id="status-select" name="status">
            <option value="open">Open</option>
            <option value="in_progress">In Progress</option>
            <option value="done">Done</option>
          </select>
          <button type="submit" class="primary">Add Item</button>
          <p id="form-error" class="form-error" role="alert"></p>
        </form>
      </section>

      <section class="card" aria-label="Items">
        <h2>Items</h2>
        <div id="items-list" class="list">
          <div class="empty">Loading items...</div>
        </div>
      </section>
    </main>
  </div>

  <script>
    const connBadge = document.getElementById('conn-badge');
    const connText = document.getElementById('conn-text');
    const storageBadge = document.getElementById('storage-badge');
    const statTotal = document.getElementById('stat-total');
    const statActive = document.getElementById('stat-active');
    const statDone = document.getElementById('stat-done');
    const itemsList = document.getElementById('items-list');
    const createForm = document.getElementById('create-form');
    const formError = document.getElementById('form-error');

    const STATUS_LABEL = { open: 'Open', in_progress: 'In Progress', done: 'Done' };
    const NEXT_STATUS = { open: 'in_progress', in_progress: 'done', done: 'open' };

    function setConnection(ok, label) {
      connBadge.className = 'badge ' + (ok ? 'ok' : 'warn');
      connText.textContent = label;
    }

    function renderItems(items) {
      const total = items.length;
      const done = items.filter((item) => item.status === 'done').length;
      statTotal.textContent = String(total);
      statActive.textContent = String(total - done);
      statDone.textContent = String(done);

      itemsList.textContent = '';
      if (total === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = 'No items yet. Add your first item to get started.';
        itemsList.appendChild(empty);
        return;
      }

      for (const item of items) {
        const card = document.createElement('article');
        card.className = 'item';

        const top = document.createElement('div');
        top.className = 'item-top';

        const title = document.createElement('div');
        title.className = 'item-title';
        title.textContent = item.title;

        const statusBadge = document.createElement('span');
        statusBadge.className = 'badge ' + (item.status === 'done' ? 'ok' : '');
        statusBadge.textContent = STATUS_LABEL[item.status] || item.status;

        top.appendChild(title);
        top.appendChild(statusBadge);
        card.appendChild(top);

        if (item.note) {
          const note = document.createElement('div');
          note.className = 'item-note';
          note.textContent = item.note;
          card.appendChild(note);
        }

        const actions = document.createElement('div');
        actions.className = 'item-actions';

        const cycleBtn = document.createElement('button');
        cycleBtn.type = 'button';
        const nextStatus = NEXT_STATUS[item.status] || 'done';
        cycleBtn.textContent = 'Mark ' + STATUS_LABEL[nextStatus];
        cycleBtn.addEventListener('click', async () => {
          await fetch('/api/items/' + encodeURIComponent(item.id), {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: nextStatus }),
          });
          await loadItems();
        });

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'danger';
        delBtn.textContent = 'Delete';
        delBtn.addEventListener('click', async () => {
          await fetch('/api/items/' + encodeURIComponent(item.id), { method: 'DELETE' });
          await loadItems();
        });

        actions.appendChild(cycleBtn);
        actions.appendChild(delBtn);
        card.appendChild(actions);
        itemsList.appendChild(card);
      }
    }

    async function loadVersion() {
      try {
        const res = await fetch('/api/version', { cache: 'no-store' });
        if (!res.ok) return false;
        const data = await res.json();
        storageBadge.textContent = 'Storage: ' + (data.storage === 'sqlite' ? 'SQLite' : 'JSON');
        return true;
      } catch {
        return false;
      }
    }

    async function loadItems() {
      try {
        const res = await fetch('/api/items', { cache: 'no-store' });
        if (!res.ok) throw new Error('Failed to load items');
        const data = await res.json();
        renderItems(Array.isArray(data.items) ? data.items : []);
      } catch {
        setConnection(false, 'Offline');
      }
    }

    createForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      formError.textContent = '';
      const payload = {
        title: document.getElementById('title-input').value.trim(),
        note: document.getElementById('note-input').value,
        status: document.getElementById('status-select').value,
      };
      try {
        const res = await fetch('/api/items', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          formError.textContent = data.error || 'Failed to save item';
          return;
        }
        createForm.reset();
        await loadItems();
      } catch {
        formError.textContent = 'Network error while saving item';
      }
    });

    function connectEvents() {
      const es = new EventSource('/api/events');
      es.onopen = () => setConnection(true, 'Live');
      es.addEventListener('items.changed', () => { void loadItems(); });
      es.onerror = () => {
        setConnection(false, 'Reconnecting');
        void loadVersion();
      };
    }

    void loadVersion();
    void loadItems();
    connectEvents();
  </script>
</body>
</html>
`;
}

export function buildStarterTemplateFiles(options: MiniAppTemplateOptions): Record<string, string> {
  return {
    [MINI_APPS_LIMITS.DEFAULT_ENTRY]: buildStarterServerMjs(options),
    'static/index.html': buildStarterIndexHtml(options),
  };
}
