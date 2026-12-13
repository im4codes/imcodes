/**
 * Download token tests — verifies native token auth for file downloads.
 * Uses in-memory mocks (no DB/daemon needed).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { FILE_TRANSFER_DOWNLOAD_RESUME } from '../../shared/transport/file-transfer.js';

// Mock dependencies before importing the routes
vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: any, next: any) => {
    // Simulate: if no Authorization header and no cookie, return 401
    const auth = c.req.header('Authorization');
    if (!auth) return c.json({ error: 'unauthorized' }, 401);
    c.set('userId', 'test-user');
    return next();
  },
  resolveAuthOutcomeFresh: vi.fn().mockResolvedValue({ auth: { userId: 'test-user', role: 'owner' } }),
  resolveServerRole: vi.fn().mockResolvedValue('owner'),
}));

vi.mock('../src/ws/bridge.js', () => ({
  WsBridge: {
    get: () => ({
      isDaemonConnected: () => true,
      sendFileTransferRequest: vi.fn().mockResolvedValue({
        type: 'file.download_result',
        content: Buffer.from('hello world').toString('base64'),
        mime: 'text/plain',
        filename: 'test.txt',
      }),
    }),
  },
}));

vi.mock('../src/util/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { fileTransferRoutes } from '../src/routes/file-transfer.js';

// Mount exactly like the real server does, with env bindings
let accountStatus = 'active';
const app = new Hono();
// Inject fake env.DB so resolveServerRole doesn't crash
app.use('/*', async (c, next) => {
  (c as any).env = {
    DB: {
      queryOne: async () => ({ user_id: 'test-user', node_role: 'full', exec_enabled: true, revoked_at: null, owner_status: 'active', status: accountStatus }),
    },
  };
  return next();
});
app.route('/api/server', fileTransferRoutes);

describe('download-token', () => {
  it('POST download-token returns a token (with auth)', async () => {
    const res = await app.request(
      '/api/server/srv1/uploads/abc123/download-token',
      { method: 'POST', headers: { Authorization: 'Bearer test' } },
    );
    expect(res.status).toBe(200);
    const body = await res.json() as { token: string; expiresIn: number };
    expect(body.token).toBeDefined();
    expect(body.token.length).toBe(64); // 32 bytes hex
    expect(body.expiresIn).toBe(900);
  });

  it('POST download-token rejects without auth', async () => {
    const res = await app.request(
      '/api/server/srv1/uploads/abc123/download-token',
      { method: 'POST' },
    );
    expect(res.status).toBe(401);
  });

  it('GET download with valid token succeeds without auth cookies', async () => {
    // Step 1: get token (with auth)
    const tokenRes = await app.request(
      '/api/server/srv1/uploads/abc123/download-token',
      { method: 'POST', headers: { Authorization: 'Bearer test' } },
    );
    const { token } = await tokenRes.json() as { token: string };

    // Step 2: download with token (no auth header)
    const dlRes = await app.request(
      `/api/server/srv1/uploads/abc123/download?token=${token}`,
    );
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('Content-Disposition')).toContain('test.txt');
    const body = await dlRes.text();
    expect(body).toBe('hello world');
  });

  it('a token issued to a user who was disabled afterwards downloads nothing (the token stands in for its issuer)', async () => {
    const tokenRes = await app.request(
      '/api/server/srv1/uploads/abc123/download-token',
      { method: 'POST', headers: { Authorization: 'Bearer test' } },
    );
    const { token } = await tokenRes.json() as { token: string };
    accountStatus = 'disabled';
    try {
      const dlRes = await app.request(`/api/server/srv1/uploads/abc123/download?token=${token}`);
      expect(dlRes.status).toBe(403);
      expect(await dlRes.json()).toEqual({ error: 'account_disabled' });
      accountStatus = 'active';
      // the refused token is gone for good: enabling the account does not resurrect it
      expect((await app.request(`/api/server/srv1/uploads/abc123/download?token=${token}`)).status).toBe(401);
    } finally {
      accountStatus = 'active';
    }
  });

  it('token allows repeated same-resource requests for native download handoff', async () => {
    const tokenRes = await app.request(
      '/api/server/srv1/uploads/abc123/download-token',
      { method: 'POST', headers: { Authorization: 'Bearer test' } },
    );
    const { token } = await tokenRes.json() as { token: string };

    // First use — success
    const res1 = await app.request(`/api/server/srv1/uploads/abc123/download?token=${token}`);
    expect(res1.status).toBe(200);

    // Android download managers can re-request the same URL during handoff.
    const res2 = await app.request(`/api/server/srv1/uploads/abc123/download?token=${token}`);
    expect(res2.status).toBe(200);
  });

  it('token expires after its small same-resource use budget', async () => {
    const tokenRes = await app.request(
      '/api/server/srv1/uploads/abc123/download-token',
      { method: 'POST', headers: { Authorization: 'Bearer test' } },
    );
    const { token } = await tokenRes.json() as { token: string };

    for (let i = 0; i < FILE_TRANSFER_DOWNLOAD_RESUME.TOKEN_MAX_USES; i++) {
      const res = await app.request(`/api/server/srv1/uploads/abc123/download?token=${token}`);
      expect(res.status).toBe(200);
    }

    const exhausted = await app.request(`/api/server/srv1/uploads/abc123/download?token=${token}`);
    expect(exhausted.status).toBe(401);
  });

  it('expired token is rejected', async () => {
    const tokenRes = await app.request(
      '/api/server/srv1/uploads/abc123/download-token',
      { method: 'POST', headers: { Authorization: 'Bearer test' } },
    );
    const { token } = await tokenRes.json() as { token: string };

    // Fast-forward time past expiry
    vi.useFakeTimers();
    vi.advanceTimersByTime(901_000);

    const res = await app.request(`/api/server/srv1/uploads/abc123/download?token=${token}`);
    expect(res.status).toBe(401);

    vi.useRealTimers();
  });

  it('GET download without token falls back to auth (rejects without cookie)', async () => {
    const res = await app.request('/api/server/srv1/uploads/abc123/download');
    expect(res.status).toBe(401);
  });

  it('invalid token is rejected', async () => {
    const res = await app.request('/api/server/srv1/uploads/abc123/download?token=bogus');
    expect(res.status).toBe(401);
  });

  it('token for file-X rejects when used on file-Y (binding mismatch)', async () => {
    const tokenRes = await app.request(
      '/api/server/srv1/uploads/abc123/download-token',
      { method: 'POST', headers: { Authorization: 'Bearer test' } },
    );
    const { token } = await tokenRes.json() as { token: string };

    // Use token on different attachment
    const res = await app.request(`/api/server/srv1/uploads/def456/download?token=${token}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'token_resource_mismatch' });
  });

  it('token for server-A rejects when used on server-B (binding mismatch)', async () => {
    const tokenRes = await app.request(
      '/api/server/srv1/uploads/abc123/download-token',
      { method: 'POST', headers: { Authorization: 'Bearer test' } },
    );
    const { token } = await tokenRes.json() as { token: string };

    // Use token on different server
    const res = await app.request(`/api/server/srv2/uploads/abc123/download?token=${token}`);
    expect(res.status).toBe(403);
  });

  it('supports Rust edge pth_/upl_/dir_ prefixed handles and rejects malformed IDs with 400', async () => {
    for (const id of [
      'pth_0123456789abcdef01234567',
      'upl_0123456789abcdef01234567',
      'dir_0123456789abcdef01234567',
      'pth_0123456789abcdef01234567.txt',
    ]) {
      const tokenRes = await app.request(`/api/server/srv1/uploads/${id}/download-token`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test' },
      });
      expect(tokenRes.status, id).toBe(200);
      const { token } = await tokenRes.json() as { token: string };
      const dlRes = await app.request(`/api/server/srv1/uploads/${id}/download?token=${token}`);
      expect(dlRes.status, id).toBe(200);
      expect(await dlRes.text()).toBe('hello world');

      // Token still enforces exact attachment binding
      const mismatchRes = await app.request(`/api/server/srv1/uploads/def456/download?token=${token}`);
      expect(mismatchRes.status).toBe(403);
      expect(await mismatchRes.json()).toEqual({ error: 'token_resource_mismatch' });
    }

    for (const badId of ['foo_abc123', 'pth_', 'invalid', 'bad!id']) {
      const res = await app.request(`/api/server/srv1/uploads/${badId}/download-token`, {
        method: 'POST',
        headers: { Authorization: 'Bearer test' },
      });
      expect(res.status, badId).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_attachment_id' });
    }
  });
});
