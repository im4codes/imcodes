import { describe, expect, it, vi } from 'vitest';
import {
  listVerificationMachineProfiles,
  removeVerificationMachineProfile,
  setVerificationMachineProfile,
} from '../../src/daemon/verification-machine-mcp-client.js';

const endpoint = { workerUrl: 'https://im.example.test/', serverId: 'srv-1', token: 'secret-token' };
const profile = {
  id: 'a'.repeat(32), scope: 'project', scopeKey: 'repo-1', alias: '211 rig', kind: 'ssh', target: 'b'.repeat(32),
  enabled: true, revision: 1, createdAt: 1, updatedAt: 1, lastVerificationStatus: 'unverified', source: 'mcp',
};

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});

describe('verification machine online client', () => {
  it('lists the effective user/project registry through the daemon credential', async () => {
    const fetchImpl = vi.fn(async () => response({ profiles: [profile] }));
    await expect(listVerificationMachineProfiles('repo-1', { endpoint, fetchImpl }))
      .resolves.toMatchObject({ status: 'ok', profiles: [{ id: profile.id }] });
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://im.example.test/api/verification-machines?projectKey=repo-1&serverId=srv-1',
      expect.objectContaining({ headers: { Authorization: 'Bearer secret-token', 'X-Server-Id': 'srv-1' } }),
    );
  });

  it('updates and removes by stable id without exposing credentials in errors', async () => {
    const conflict = vi.fn(async () => response({ error: 'revision_conflict' }, 409));
    const result = await setVerificationMachineProfile({ ...profile, expectedRevision: 1 }, { endpoint, fetchImpl: conflict });
    expect(result).toMatchObject({ status: 'error', reason: 'revision_conflict' });
    expect(JSON.stringify(result)).not.toContain('secret-token');

    const removeFetch = vi.fn(async () => response({ deleted: true }));
    await expect(removeVerificationMachineProfile(profile.id, 2, { endpoint, fetchImpl: removeFetch }))
      .resolves.toEqual({ status: 'ok', deleted: true });
    expect(String(removeFetch.mock.calls[0]![0])).toContain(`/${profile.id}?expectedRevision=2`);
  });

  it('refreshes stale owner authority once and retries verification machine requests on 403 invalidation', async () => {
    const seen: Array<string | undefined> = [];
    const refreshSharedMachineAuthority = vi.fn(async (used: string | null) => {
      expect(used).toBe('trg_stale_vm');
      return { retry: true as const, authority: 'trg_fresh_vm' };
    });
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      const tok = hdrs['x-imcodes-shared-machine-authority'];
      seen.push(tok);
      if (tok === 'trg_stale_vm') {
        return new Response(JSON.stringify({ error: 'forbidden', reason: 'shared_machine_authority_invalid' }), {
          status: 403,
          headers: { 'content-type': 'application/json', 'x-imcodes-authority-denial': 'turn_authority_invalidated' },
        });
      }
      return response({ profiles: [profile] });
    }) as unknown as typeof fetch;

    const listed = await listVerificationMachineProfiles('repo-1', {
      endpoint,
      fetchImpl,
      loadSharedMachineAuthority: async () => 'trg_stale_vm',
      refreshSharedMachineAuthority,
    });
    expect(listed).toMatchObject({ status: 'ok', profiles: [{ id: profile.id }] });
    expect(refreshSharedMachineAuthority).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(['trg_stale_vm', 'trg_fresh_vm']);
  });
});
