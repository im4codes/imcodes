/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('session identity API routing', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => vi.unstubAllGlobals());

  it('uses the covered-session owner route when editing a live session', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ profile: null }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        profile: {
          scope: 'project', scopeKey: 'repo/stable', content: 'Participant overwrite',
          contentHash: 'hash', revision: 2, updatedAt: 2, source: 'web',
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ deleted: true }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      }));
    const {
      clearSessionIdentityProfile,
      fetchSessionIdentityProfile,
      saveSessionIdentityProfile,
    } = await import('../src/api.js');
    const context = { serverId: 'srv/one', sessionName: 'deck_proj_brain' };

    await fetchSessionIdentityProfile('project', 'repo/stable', context);
    await saveSessionIdentityProfile({
      scope: 'project', scopeKey: 'repo/stable', content: 'Participant overwrite',
    }, context);
    await clearSessionIdentityProfile('project', 'repo/stable', context);

    const path = '/api/server/srv%2Fone/sessions/deck_proj_brain/identity';
    expect(fetchMock).toHaveBeenNthCalledWith(1, `${path}?scope=project&scopeKey=repo%2Fstable`, expect.objectContaining({ cache: 'no-store' }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, path, expect.objectContaining({ method: 'PUT' }));
    expect(fetchMock).toHaveBeenNthCalledWith(3, `${path}?scope=project&scopeKey=repo%2Fstable`, expect.objectContaining({ method: 'DELETE' }));
  });

  it('uses the machine-owner server route before a session exists', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ profile: null }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }));
    const { fetchSessionIdentityProfile } = await import('../src/api.js');

    await fetchSessionIdentityProfile('project', 'proj', { serverId: 'srv-1' });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/server/srv-1/identity?scope=project&scopeKey=proj',
      expect.objectContaining({ cache: 'no-store' }),
    );
  });

  it('forwards explicit accountUserId on fetch, save, and clear requests', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ profile: null }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        profile: {
          scope: 'session', scopeKey: 'srv-2:deck_sub_a', content: 'Companion identity',
          contentHash: 'h1', revision: 1, updatedAt: 1, source: 'web',
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ deleted: true }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      }));
    const {
      clearSessionIdentityProfile,
      fetchSessionIdentityProfile,
      saveSessionIdentityProfile,
      setCompanionTokenEntries,
    } = await import('../src/api.js');
    setCompanionTokenEntries([{
      userId: 'user-companion',
      token: 'tok-companion',
      expiresAt: Date.now() + 60 * 60 * 1000,
    }], { replace: true });
    const context = { serverId: 'srv-2', sessionName: 'deck_sub_a', accountUserId: 'user-companion' };

    await fetchSessionIdentityProfile('session', 'srv-2:deck_sub_a', context);
    await saveSessionIdentityProfile({
      scope: 'session', scopeKey: 'srv-2:deck_sub_a', content: 'Companion identity',
    }, context);
    await clearSessionIdentityProfile('session', 'srv-2:deck_sub_a', context);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (let i = 0; i < 3; i += 1) {
      const [, init] = fetchMock.mock.calls[i]!;
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer tok-companion');
    }
  });
});
