import { afterEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { rm, writeFile } from 'node:fs/promises';
import {
  clearSessionIdentityProfile,
  getEffectiveSessionIdentityProfiles,
  getSessionIdentityProfile,
  listSessionIdentityProfiles,
  setSessionIdentityProfile,
} from '../../src/daemon/session-identity-mcp-client.js';
import {
  localSessionIdentityDbPath,
  resetIdentityStoreCacheForTests,
  setSessionIdentityReportSender,
} from '../../src/daemon/session-identity-local-store.js';
import { createHash } from 'node:crypto';
import { beforeEach } from 'vitest';
import { SESSION_IDENTITY_WS } from '../../shared/session-identity-ws.js';

beforeEach(() => {
  setSessionIdentityReportSender((report) => {
    if (report.type === SESSION_IDENTITY_WS.USER_REPORT && typeof report.content === 'string') {
      return {
        type: SESSION_IDENTITY_WS.REPORT_ACK,
        requestId: String(report.requestId ?? ''),
        ok: true,
        status: 'saved',
        profile: {
          scope: 'user',
          scopeKey: '',
          content: report.content,
          contentHash: createHash('sha256').update(report.content, 'utf8').digest('hex'),
          revision: 1,
          updatedAt: Date.now(),
          source: report.source === 'web' ? 'web' : 'mcp',
        },
      };
    }
    return undefined;
  });
});

const home = mkdtempSync(join(tmpdir(), 'imcodes-identity-client-'));
const endpoint = { workerUrl: 'https://im.example.test/', serverId: 'srv-1', token: 'secret-token' };

afterEach(async () => {
  setSessionIdentityReportSender(null);
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

/**
 * Owner rule (tsk_cd_identity_daemon_storage): the daemon must never call the
 * server over HTTP for identity -- get/set/clear/list/effective all read and
 * write session-identity-local-store.ts directly. Every test below passes a
 * `fetchImpl` spy and asserts it is NEVER called, which is the causal proof:
 * on the pre-fix code this same call would have made 1-3 real fetch() calls.
 */
describe('session identity local-first client (never HTTP)', () => {
  it('sets and reads back a profile purely from local disk, never calling fetch', async () => {
    vi.stubEnv('IMCODES_HOME', home);
    const fetchImpl = vi.fn();
    const written = await setSessionIdentityProfile({
      scope: 'project', scopeKey: 'repo-1', content: 'project identity',
    }, { endpoint, fetchImpl });
    expect(written).toMatchObject({ status: 'ok', profile: { content: 'project identity', revision: 1 } });
    const read = await getSessionIdentityProfile('project', 'repo-1', { endpoint, fetchImpl });
    expect(read).toMatchObject({ status: 'ok', profile: { content: 'project identity' } });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('lists every locally-stored profile across scopes, never calling fetch', async () => {
    vi.stubEnv('IMCODES_HOME', home);
    const fetchImpl = vi.fn();
    await setSessionIdentityProfile({ scope: 'user', scopeKey: '', content: 'global identity' }, { endpoint, fetchImpl });
    await setSessionIdentityProfile({ scope: 'session', scopeKey: 'srv-1:deck_proj_cc1', content: 'session identity' }, { endpoint, fetchImpl });
    const result = await listSessionIdentityProfiles({ endpoint, fetchImpl });
    expect(result).toMatchObject({
      status: 'ok', serverId: 'srv-1', truncated: false,
      profiles: expect.arrayContaining([
        expect.objectContaining({ scope: 'user', content: 'global identity' }),
        expect.objectContaining({ scope: 'session', content: 'session identity' }),
      ]),
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('clears a locally-stored profile, never calling fetch', async () => {
    vi.stubEnv('IMCODES_HOME', home);
    const fetchImpl = vi.fn();
    await setSessionIdentityProfile({ scope: 'project', scopeKey: 'repo-1', content: 'x' }, { endpoint, fetchImpl });
    await expect(clearSessionIdentityProfile('project', 'repo-1', 7, { endpoint, fetchImpl }))
      .resolves.toEqual({ status: 'ok', deleted: true });
    await expect(getSessionIdentityProfile('project', 'repo-1', { endpoint, fetchImpl }))
      .resolves.toEqual({ status: 'ok', profile: null });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refreshes one session from only its three local scope reads, never calling fetch', async () => {
    vi.stubEnv('IMCODES_HOME', home);
    const fetchImpl = vi.fn();
    await setSessionIdentityProfile({ scope: 'user', scopeKey: '', content: 'global' }, { endpoint, fetchImpl });
    await setSessionIdentityProfile({ scope: 'session', scopeKey: 'srv-1:deck_proj_brain', content: 'session' }, { endpoint, fetchImpl });
    const result = await getEffectiveSessionIdentityProfiles({
      projectKey: 'repo-1', sessionName: 'deck_proj_brain',
    }, { endpoint, fetchImpl });
    expect(result).toMatchObject({
      status: 'ok', serverId: 'srv-1',
      profiles: expect.arrayContaining([
        expect.objectContaining({ scope: 'user', content: 'global' }),
        expect.objectContaining({ scope: 'session', content: 'session' }),
      ]),
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('a missing local profile reads back null instead of erroring, never calling fetch', async () => {
    vi.stubEnv('IMCODES_HOME', home);
    const fetchImpl = vi.fn();
    await expect(getSessionIdentityProfile('project', 'never-written', { endpoint, fetchImpl }))
      .resolves.toEqual({ status: 'ok', profile: null });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('propagates DB read errors as internal_error and maps CAS mismatches to revision_conflict', async () => {
    vi.stubEnv('IMCODES_HOME', home);
    const fetchImpl = vi.fn();
    const initial = await setSessionIdentityProfile({
      scope: 'project',
      scopeKey: 'repo-client-cas',
      content: 'seed-rules',
      expectedRevision: null,
      expectedContentHash: null,
    }, { endpoint, fetchImpl });
    expect(initial).toMatchObject({ status: 'ok', profile: { revision: 1 } });
    if (initial.status !== 'ok') throw new Error('expected ok');

    const conflict = await setSessionIdentityProfile({
      scope: 'project',
      scopeKey: 'repo-client-cas',
      content: 'clobber',
      expectedRevision: null,
      expectedContentHash: null,
    }, { endpoint, fetchImpl });
    expect(conflict).toMatchObject({ status: 'error', reason: 'revision_conflict' });
    expect(await getSessionIdentityProfile('project', 'repo-client-cas', { endpoint, fetchImpl }))
      .toMatchObject({ status: 'ok', profile: { content: 'seed-rules', revision: 1 } });

    resetIdentityStoreCacheForTests();
    await writeFile(localSessionIdentityDbPath(), 'not-sqlite');
    try {
      const readErr = await getSessionIdentityProfile('project', 'repo-client-cas', { endpoint, fetchImpl });
      expect(readErr).toMatchObject({ status: 'error', reason: 'internal_error' });
    } finally {
      resetIdentityStoreCacheForTests();
      await rm(home, { recursive: true, force: true });
    }
  });
});
