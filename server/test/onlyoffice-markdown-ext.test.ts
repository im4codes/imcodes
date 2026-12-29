import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/index.js';
import { WsBridge } from '../src/ws/bridge.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { signJwt } from '../src/security/crypto.js';
import { getOnlyOfficeDocumentMeta } from '../src/routes/onlyoffice.js';
import { LocalCloudDocStorage } from '../src/storage/cloud-doc-storage.js';
import type { RecentDocumentRow } from '../src/db/cloud-docs.js';

const JWT_KEY = 'md-ext-test-signing-key-32chars-minimum!';
const OO_SECRET = 'md-ext-onlyoffice-jwt-secret-32chars!';

function bearerHeader(userId: string): Record<string, string> {
  return { Authorization: `Bearer ${signJwt({ sub: userId, role: 'user' }, JWT_KEY)}` };
}

function createMarkdownTestDb() {
  const recentRows: RecentDocumentRow[] = [];
  const db: Database = {
    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM recent_documents')) {
        const userId = String(params[0] ?? '');
        return recentRows
          .filter((r) => r.user_id === userId)
          .map((r) => ({ ...r })) as unknown as T[];
      }
      return [];
    },
    async queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM users WHERE id = $1')) {
        if (params[0] !== 'owner-1') return null;
        return {
          id: 'owner-1',
          username: 'alice',
          display_name: 'Alice',
          status: 'active',
          password_must_change: false,
          sessions_valid_after: 0,
          is_admin: false,
        } as unknown as T;
      }
      if (s.includes('FROM servers') && (s.includes('id = $1') || s.includes('s.id = $1'))) {
        if (params[0] !== 'srv-1') return null;
        return {
          id: 'srv-1',
          user_id: 'owner-1',
          team_id: null,
          name: 'Dev Box',
          status: 'online',
          owner_status: 'active',
          actor_status: 'active',
          team_role: null,
        } as unknown as T;
      }
      if (s.includes('FROM recent_documents') && s.includes('source_key = $2')) {
        return (recentRows.find((r) => r.user_id === params[0] && r.source_key === params[1]) ?? null) as unknown as T | null;
      }
      return null;
    },
    async execute(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('INSERT INTO recent_documents')) {
        const row: RecentDocumentRow = {
          id: String(params[0]),
          user_id: String(params[1]),
          source_kind: params[2] as RecentDocumentRow['source_kind'],
          source_key: String(params[3]),
          server_id: (params[4] as string | null) ?? null,
          server_name: (params[5] as string | null) ?? null,
          session_name: (params[6] as string | null) ?? null,
          file_path: (params[7] as string | null) ?? null,
          cloud_doc_id: (params[8] as string | null) ?? null,
          title: String(params[9] ?? ''),
          mime_type: (params[10] as string | null) ?? null,
          open_mode: (params[11] as 'view' | 'edit') ?? 'view',
          open_count: 1,
          last_opened_at: Number(params[12] ?? Date.now()),
          created_at: Number(params[13] ?? Date.now()),
          opened_with_onlyoffice: Boolean(params[14] ?? false),
        };
        const idx = recentRows.findIndex((r) => r.user_id === row.user_id && r.source_key === row.source_key);
        if (idx >= 0) recentRows[idx] = row;
        else recentRows.push(row);
        return { changes: 1 };
      }
      return { changes: 0 };
    },
    async close(): Promise<void> {},
    async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
      return fn(db);
    },
  };
  return { db, recentRows };
}

class FakeDaemonWs extends EventEmitter {
  sent: Array<Record<string, unknown>> = [];
  readyState = 1;
  send(raw: string, _opts?: unknown, cb?: () => void): void {
    cb?.();
    const msg = JSON.parse(raw) as Record<string, unknown>;
    this.sent.push(msg);
    const reqId = typeof msg.requestId === 'string' ? msg.requestId : '';
    const filePath = typeof msg.path === 'string' ? msg.path : '';
    if (msg.type === 'fs.read') {
      queueMicrotask(() => {
        this.emit('message', Buffer.from(JSON.stringify({
          type: 'fs.read_response',
          requestId: reqId,
          path: filePath,
          status: 'ok',
          content: `# Content of ${path.posix.basename(filePath)}`,
          mtime: 123456,
          size: 32,
          encoding: 'utf8',
        })), false);
      });
    }
  }
  close(): void {}
  ping(): void {}
}

describe('ONLYOFFICE .markdown / .Markdown support', () => {
  let tmpDir: string;
  let daemonWs: FakeDaemonWs;
  let app: ReturnType<typeof buildApp>;
  let recentRows: RecentDocumentRow[];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imcodes-oo-md-ext-'));
    const store = createMarkdownTestDb();
    recentRows = store.recentRows;
    const env: Env = {
      DATABASE_URL: 'postgres://test',
      DB: store.db,
      JWT_SIGNING_KEY: JWT_KEY,
      BOT_ENCRYPTION_KEY: 'test-bot-key',
      SERVER_URL: 'https://app.im.codes',
      ONLYOFFICE_ENABLED: 'true',
      ONLYOFFICE_JWT_SECRET: OO_SECRET,
      ONLYOFFICE_PUBLIC_URL: 'https://app.im.codes/onlyoffice',
      ONLYOFFICE_INTERNAL_URL: 'http://onlyoffice:80',
      IMCODES_CLOUD_DOCS_DIR: tmpDir,
      NODE_ENV: 'test',
    };
    app = buildApp(env, { cloudDocStorage: new LocalCloudDocStorage(tmpDir) });
    daemonWs = new FakeDaemonWs();
    const bridge = WsBridge.get('srv-1') as unknown as { daemonWs: FakeDaemonWs | null; authenticated: boolean };
    bridge.daemonWs = daemonWs;
    bridge.authenticated = true;
  });

  afterEach(() => {
    const bridge = WsBridge.get('srv-1') as unknown as { daemonWs: FakeDaemonWs | null; authenticated: boolean };
    bridge.daemonWs = null;
    bridge.authenticated = false;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reuses .md metadata for .markdown/.Markdown while preserving original ext', () => {
    for (const filePath of ['/repo/a.md', '/repo/A.MD', '/repo/notes.markdown', '/repo/Notes.Markdown']) {
      const meta = getOnlyOfficeDocumentMeta(filePath);
      expect(meta).toEqual({
        ext: path.posix.extname(filePath).toLowerCase(),
        fileType: 'md',
        documentType: 'word',
        mimeType: 'text/markdown; charset=utf-8',
        isEditable: true,
        isBinary: false,
      });
    }
  });

  it('serves /api/server/:id/onlyoffice/config and file download for .markdown/.Markdown without auto-recording recent docs', async () => {
    for (const filePath of ['/repo/notes.markdown', '/repo/Notes.Markdown']) {
      const res = await app.request(
        `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent(filePath)}`,
        { headers: bearerHeader('owner-1') },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        enabled: boolean;
        docToken: string;
        fileUrl: string;
        config: { documentType: string; document: { fileType: string; title: string } };
      };
      expect(body.enabled).toBe(true);
      expect(body.config.documentType).toBe('word');
      expect(body.config.document.fileType).toBe('md');
      expect(body.config.document.title).toBe(path.posix.basename(filePath));

      const ooJwt = signJwt({ operation: 'download', url: body.fileUrl }, OO_SECRET);
      const fileRes = await app.request(
        `/api/server/srv-1/onlyoffice/file/${encodeURIComponent(body.docToken)}`,
        { headers: { Authorization: `Bearer ${ooJwt}` } },
      );
      expect(fileRes.status).toBe(200);
      expect(fileRes.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
      expect(fileRes.headers.get('content-disposition')).toContain(path.posix.basename(filePath));
      expect(await fileRes.text()).toBe(`# Content of ${path.posix.basename(filePath)}`);
    }

    // Config fetch alone must NOT auto-record Markdown files
    expect(recentRows).toHaveLength(0);

    // Direct recent-documents/record without openedWithOnlyOffice must reject .markdown/.Markdown
    for (const filePath of ['/repo/notes.markdown', '/repo/Notes.Markdown']) {
      const bad = await app.request('/api/recent-documents/record', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceKind: 'server_file',
          serverId: 'srv-1',
          filePath,
          title: path.posix.basename(filePath),
        }),
      });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toMatchObject({ error: 'markdown_requires_onlyoffice' });

      const ok = await app.request('/api/recent-documents/record', {
        method: 'POST',
        headers: { ...bearerHeader('owner-1'), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceKind: 'server_file',
          serverId: 'srv-1',
          filePath,
          title: path.posix.basename(filePath),
          openedWithOnlyOffice: true,
        }),
      });
      expect(ok.status).toBe(200);
    }

    expect(recentRows.map((r) => r.title).sort()).toEqual(['Notes.Markdown', 'notes.markdown']);

    // Non-Markdown file still auto-records via /onlyoffice/config
    const docxRes = await app.request(
      `/api/server/srv-1/onlyoffice/config?path=${encodeURIComponent('/repo/spec.docx')}`,
      { headers: bearerHeader('owner-1') },
    );
    expect(docxRes.status).toBe(200);
    expect(recentRows.some((r) => r.file_path === '/repo/spec.docx')).toBe(true);
  });
});
