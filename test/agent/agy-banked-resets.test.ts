import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGY_BANKED_RESETS_ERROR,
  AGY_BANKED_RESETS_INELIGIBLE_REASON,
  agyBankedResetToCreditItem,
  normalizeAgyBankedResets,
} from '../../shared/agy-banked-resets.js';
import { parseAgyBankedResetsFromPayload, parseAgyUsageBankedResetsJson } from '../../shared/agy-usage.js';
import {
  __resetAgyBankedResetsState,
  AGY_CLAIM_BANKED_RESET_URL,
  AGY_CLOUD_CODE_USER_AGENT,
  AGY_RETRIEVE_QUOTA_SUMMARY_URL,
  claimAgyBankedReset,
  isAgyBankedResetsOptedIn,
  listAgyBankedResets,
  parseAgyCredentialBlob,
  readAgyAccessToken,
  setAgyBankedResetsOptIn,
  type AgyBankedResetsDeps,
} from '../../src/agent/agy-banked-resets.js';
import logger from '../../src/util/logger.js';

const FAKE_ACCESS_CRED = 'ya29.fake_secret_token_never_leak';
const FAKE_FRESH_CRED = 'ya29.fake_fresh_token_after_probe';
const ENCODED_B64_JSON = `go-keyring-base64:${Buffer.from(
  JSON.stringify({ access_token: FAKE_ACCESS_CRED, expiry: new Date(Date.now() + 3600_000).toISOString() }),
  'utf8',
).toString('base64')}`;

describe('shared banked_resets parsers', () => {
  it('parses both snake_case and camelCase RetrieveUserQuotaSummary / /usage banked_resets', () => {
    const rawSnake = JSON.stringify({
      command: {
        name: 'usage',
        data: {
          banked_resets: [
            {
              reset_id: 'rst_1',
              display_label: 'Gemini Weekly Reset',
              expire_time: '2026-12-15T00:00:00Z',
              claimable: true,
              ineligible_reason: 'BANKED_QUOTA_RESET_INELIGIBLE_REASON_UNSPECIFIED',
              remaining_count: 2,
              bucket_ids: ['gemini-weekly', 'gemini-weekly', 'gemini-5h'],
            },
            {
              reset_id: 'rst_2',
              display_label: 'Below Threshold Card',
              expire_time: '2026-12-20T00:00:00Z',
              claimable: false,
              ineligible_reason: 'USAGE_BELOW_THRESHOLD',
              remaining_count: 1,
              bucket_ids: ['3p-weekly'],
            },
          ],
        },
      },
    });

    const parsedSnake = parseAgyUsageBankedResetsJson(`noisy debug line\n${rawSnake}`);
    expect(parsedSnake).toEqual([
      {
        resetId: 'rst_1',
        displayLabel: 'Gemini Weekly Reset',
        expireTime: '2026-12-15T00:00:00Z',
        claimable: true,
        remainingCount: 2,
        bucketIds: ['gemini-weekly', 'gemini-5h'],
      },
      {
        resetId: 'rst_2',
        displayLabel: 'Below Threshold Card',
        expireTime: '2026-12-20T00:00:00Z',
        claimable: false,
        ineligibleReason: AGY_BANKED_RESETS_INELIGIBLE_REASON.USAGE_BELOW_THRESHOLD,
        remainingCount: 1,
        bucketIds: ['3p-weekly'],
      },
    ]);

    const camel = parseAgyBankedResetsFromPayload({
      bankedResets: [
        {
          resetId: 'rst_camel',
          displayLabel: 'Camel Case Card',
          expireTime: { seconds: '1798000000' },
          claimable: false,
          ineligibleReason: 'FUTURE_UNKNOWN_REASON',
          remainingCount: 3,
          bucketIds: [],
        },
      ],
    });
    expect(camel).toEqual([
      {
        resetId: 'rst_camel',
        displayLabel: 'Camel Case Card',
        expireTime: '1798000000',
        claimable: false,
        ineligibleReason: 'FUTURE_UNKNOWN_REASON',
        remainingCount: 3,
        bucketIds: [],
      },
    ]);

    expect(parseAgyUsageBankedResetsJson(JSON.stringify({ command: { data: { groups: [] } } }))).toBeUndefined();
    expect(parseAgyUsageBankedResetsJson(JSON.stringify({ command: { data: { banked_resets: [] } } }))).toEqual([]);
    expect(normalizeAgyBankedResets([{ display_label: 'Missing ID' }])).toEqual([]);
    expect(agyBankedResetToCreditItem(camel![0]!)).toMatchObject({
      id: 'rst_camel',
      status: 'ineligible',
      remainingCount: 3,
      claimable: false,
      ineligibleReason: 'FUTURE_UNKNOWN_REASON',
    });
  });
});

describe('parseAgyCredentialBlob', () => {
  it('decodes go-keyring-base64 JSON, plain JSON, raw tokens, and Go zero-expiry timestamps', () => {
    expect(parseAgyCredentialBlob(ENCODED_B64_JSON)).toEqual({ accessToken: FAKE_ACCESS_CRED, expired: false });
    expect(parseAgyCredentialBlob(JSON.stringify({ accessToken: FAKE_ACCESS_CRED, expiresAt: '0001-01-01T00:00:00Z' }))).toEqual({
      accessToken: FAKE_ACCESS_CRED,
      expired: false,
    });
    expect(parseAgyCredentialBlob(JSON.stringify({ access_token: FAKE_ACCESS_CRED, expiry: new Date(Date.now() - 60_000).toISOString() }))).toEqual({
      accessToken: FAKE_ACCESS_CRED,
      expired: true,
    });
    expect(parseAgyCredentialBlob(FAKE_ACCESS_CRED)).toEqual({ accessToken: FAKE_ACCESS_CRED, expired: false });
    expect(parseAgyCredentialBlob('short')).toBeNull();

    // macOS `security find-generic-password -w` hex-encoded strings decode when UTF-8 starts with `go-keyring-base64:` or `{`
    const hexKeyring = Buffer.from(ENCODED_B64_JSON, 'utf8').toString('hex');
    expect(parseAgyCredentialBlob(`${hexKeyring}\n`)).toEqual({ accessToken: FAKE_ACCESS_CRED, expired: false });

    const hexJsonUpper = Buffer.from(`${JSON.stringify({ access_token: FAKE_ACCESS_CRED })}\0`, 'utf8')
      .toString('hex')
      .toUpperCase();
    expect(parseAgyCredentialBlob(hexJsonUpper)).toEqual({ accessToken: FAKE_ACCESS_CRED, expired: false });

    // Genuine even-length hex bearer tokens are NOT hex-decoded into garbage and stay intact,
    // even when raw bytes begin with 0x7b ('{')
    const rawHexBearer = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    expect(parseAgyCredentialBlob(rawHexBearer)).toEqual({ accessToken: rawHexBearer, expired: false });
    const hexInvalidBracedToken = Buffer.from('{not-json', 'utf8').toString('hex');
    expect(parseAgyCredentialBlob(hexInvalidBracedToken)).toEqual({ accessToken: hexInvalidBracedToken, expired: false });
  });
});

describe('agy banked resets daemon keyring opt-in, cross-platform reads, list & claim', () => {
  beforeEach(() => {
    __resetAgyBankedResetsState();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    __resetAgyBankedResetsState();
  });

  it('never touches OS keyring or credential files when optedIn !== true (darwin/linux/win32)', async () => {
    const execFile = vi.fn();
    const readTextFile = vi.fn();
    const fetchFn = vi.fn();

    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const token = await readAgyAccessToken({ platform, execFile, readTextFile, appDataDir: '/home/dev/.gemini/antigravity-cli' });
      expect(token).toBeUndefined();
      const claimRes = await claimAgyBankedReset(
        { creditId: 'rst_1', idempotencyKey: 'idem-1' },
        { platform, execFile, readTextFile, fetchFn: fetchFn as unknown as typeof fetch },
      );
      expect(claimRes).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED });
    }
    expect(execFile).not.toHaveBeenCalled();
    expect(readTextFile).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('returns /usage banked_resets with authRequired=true while opted out without hitting Keychain', async () => {
    const execFile = vi.fn();
    const list = await listAgyBankedResets({
      execFile,
      peekCachedUsage: () => ({
        quotaMeta: { groups: [] },
        bankedResets: [{
          resetId: 'rst_cached',
          displayLabel: 'Cached Reset',
          claimable: true,
          remainingCount: 2,
          bucketIds: ['gemini-weekly'],
        }],
      }),
    });
    expect(execFile).not.toHaveBeenCalled();
    expect(list).toEqual({
      ok: true,
      list: {
        optedIn: false,
        authRequired: true,
        availableCount: 2,
        resets: [{
          resetId: 'rst_cached',
          displayLabel: 'Cached Reset',
          claimable: true,
          remainingCount: 2,
          bucketIds: ['gemini-weekly'],
        }],
      },
    });
  });

  it('reads OS keyring across darwin, linux (+ file fallback), and win32 when opted in', async () => {
    setAgyBankedResetsOptIn(true);

    const darwinExec = vi.fn(async () => ({ stdout: `${ENCODED_B64_JSON}\n`, stderr: '' }));
    expect(await readAgyAccessToken({ platform: 'darwin', execFile: darwinExec })).toEqual({
      accessToken: FAKE_ACCESS_CRED,
      expired: false,
    });
    expect(darwinExec).toHaveBeenCalledWith(
      'security',
      ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w'],
      expect.objectContaining({ timeout: 3000 }),
    );

    const linuxExecMissing = vi.fn(async () => { throw new Error('secret-tool not found'); });
    const readTextFile = vi.fn(async (p: string) => {
      if (p === '/home/dev/.gemini/antigravity-cli/oauth_creds.json') {
        return JSON.stringify({ access_token: FAKE_ACCESS_CRED });
      }
      throw new Error('ENOENT');
    });
    expect(await readAgyAccessToken({
      platform: 'linux',
      execFile: linuxExecMissing,
      readTextFile,
      appDataDir: '/home/dev/.gemini/antigravity-cli',
    })).toEqual({ accessToken: FAKE_ACCESS_CRED, expired: false });
    expect(linuxExecMissing).toHaveBeenCalledWith(
      'secret-tool',
      ['lookup', 'service', 'gemini', 'account', 'antigravity'],
      expect.objectContaining({ timeout: 3000 }),
    );

    const winExec = vi.fn(async () => ({ stdout: `${ENCODED_B64_JSON}\r\n`, stderr: '' }));
    expect(await readAgyAccessToken({ platform: 'win32', execFile: winExec })).toEqual({
      accessToken: FAKE_ACCESS_CRED,
      expired: false,
    });
    expect(winExec).toHaveBeenCalledWith(
      'powershell.exe',
      expect.arrayContaining(['-NoProfile', '-NonInteractive', '-EncodedCommand']),
      expect.objectContaining({ timeout: 4000, windowsHide: true }),
    );

    setAgyBankedResetsOptIn(false);
    expect(isAgyBankedResetsOptedIn()).toBe(false);
  });

  it('retries retrieveUserQuotaSummary & claimBankedQuotaReset once via /usage probe on 401 keeping request_id and never leaks secrets', async () => {
    setAgyBankedResetsOptIn(true);
    let currentToken = FAKE_ACCESS_CRED;
    const execFile = vi.fn(async () => ({
      stdout: JSON.stringify({ access_token: currentToken, expiry: new Date(Date.now() + 3600_000).toISOString() }),
      stderr: '',
    }));
    const readTextFile = vi.fn(async (p: string) => {
      if (p.endsWith('default_project_id.txt')) return 'proj-test-123\n';
      throw new Error('ENOENT');
    });
    const probeUsage = vi.fn(async () => {
      currentToken = FAKE_FRESH_CRED;
      return null;
    });
    const refreshQuota = vi.fn(async () => null);
    const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers['User-Agent']).toBe(AGY_CLOUD_CODE_USER_AGENT);
      if (String(url) === AGY_CLAIM_BANKED_RESET_URL) {
        if (headers.Authorization === `Bearer ${FAKE_ACCESS_CRED}`) {
          return { ok: false, status: 401, text: async () => 'unauthorized' } as Response;
        }
        return { ok: true, status: 200, json: async () => ({}) } as Response;
      }
      if (String(url) === AGY_RETRIEVE_QUOTA_SUMMARY_URL) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            banked_resets: [{ reset_id: 'rst_live', display_label: 'Live Reset', claimable: true, remaining_count: 1, bucket_ids: ['gemini-weekly'] }],
          }),
        } as Response;
      }
      throw new Error(`unexpected url ${String(url)}`);
    });

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);
    const deps: AgyBankedResetsDeps = {
      platform: 'darwin',
      execFile,
      readTextFile,
      probeUsage,
      refreshQuota,
      fetchFn: fetchFn as unknown as typeof fetch,
      appDataDir: '/Users/dev/.gemini/antigravity-cli',
      env: {},
    };

    const listRes = await listAgyBankedResets(deps);
    expect(listRes).toEqual({
      ok: true,
      list: {
        optedIn: true,
        authRequired: false,
        availableCount: 1,
        resets: [{
          resetId: 'rst_live',
          displayLabel: 'Live Reset',
          claimable: true,
          remainingCount: 1,
          bucketIds: ['gemini-weekly'],
        }],
      },
    });
    expect(JSON.stringify(listRes)).not.toContain(FAKE_ACCESS_CRED);

    const claimRes = await claimAgyBankedReset({ creditId: 'rst_live', idempotencyKey: 'idem-keep-same' }, deps);
    expect(claimRes).toEqual({ ok: true, outcome: 'reset' });
    expect(probeUsage).toHaveBeenCalledTimes(1);
    expect(refreshQuota).toHaveBeenCalledTimes(1);

    const claimCalls = fetchFn.mock.calls.filter(([u]) => String(u) === AGY_CLAIM_BANKED_RESET_URL);
    expect(claimCalls).toHaveLength(2);
    expect(JSON.parse(claimCalls[0]![1]!.body as string)).toEqual({
      project: 'proj-test-123',
      reset_id: 'rst_live',
      request_id: 'idem-keep-same',
    });
    expect(JSON.parse(claimCalls[1]![1]!.body as string)).toEqual({
      project: 'proj-test-123',
      reset_id: 'rst_live',
      request_id: 'idem-keep-same',
    });
    expect((claimCalls[1]![1]!.headers as Record<string, string>).Authorization).toBe(`Bearer ${FAKE_FRESH_CRED}`);

    for (const call of warnSpy.mock.calls) {
      expect(JSON.stringify(call)).not.toContain(FAKE_ACCESS_CRED);
      expect(JSON.stringify(call)).not.toContain(FAKE_FRESH_CRED);
    }
  });

  it('maps claim outcomes (already_redeemed, ineligible, timeout) and sanitizes errors', async () => {
    setAgyBankedResetsOptIn(true);
    const depsBase: AgyBankedResetsDeps = {
      platform: 'darwin',
      execFile: vi.fn(async () => ({ stdout: FAKE_ACCESS_CRED, stderr: '' })),
      readTextFile: vi.fn(async () => 'proj-1'),
      probeUsage: vi.fn(async () => null),
      refreshQuota: vi.fn(async () => null),
      appDataDir: '/Users/dev/.gemini/antigravity-cli',
      env: {},
    };

    expect(await claimAgyBankedReset({ creditId: '', idempotencyKey: 'x' }, depsBase)).toEqual({
      ok: false,
      error: AGY_BANKED_RESETS_ERROR.INVALID_PARAMS,
    });

    const res409 = await claimAgyBankedReset(
      { creditId: 'rst_1', idempotencyKey: 'idem-1' },
      { ...depsBase, fetchFn: vi.fn(async () => ({ ok: false, status: 409, text: async () => 'ALREADY_EXISTS' })) as unknown as typeof fetch },
    );
    expect(res409).toEqual({ ok: true, outcome: 'already_redeemed' });

    const resIneligible = await claimAgyBankedReset(
      { creditId: 'rst_1', idempotencyKey: 'idem-2' },
      { ...depsBase, fetchFn: vi.fn(async () => ({ ok: false, status: 400, text: async () => 'USAGE_BELOW_THRESHOLD' })) as unknown as typeof fetch },
    );
    expect(resIneligible).toEqual({ ok: true, outcome: 'ineligible' });

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);
    const resTimeout = await claimAgyBankedReset(
      { creditId: 'rst_1', idempotencyKey: 'idem-3' },
      {
        ...depsBase,
        fetchFn: vi.fn(async () => {
          const e = new Error(`Bearer ${FAKE_ACCESS_CRED} timed out`);
          e.name = 'TimeoutError';
          throw e;
        }) as unknown as typeof fetch,
      },
    );
    expect(resTimeout).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.TIMEOUT });
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(FAKE_ACCESS_CRED);
  });

  it('never runs /usage CLI probe while opted out even with cold cache', async () => {
    const execFile = vi.fn();
    const readTextFile = vi.fn();
    const probeUsage = vi.fn(async () => null);
    const list = await listAgyBankedResets({
      execFile,
      readTextFile,
      probeUsage,
      peekCachedUsage: () => null,
    });
    expect(list).toEqual({
      ok: true,
      list: {
        optedIn: false,
        authRequired: true,
        availableCount: 0,
        resets: [],
      },
    });
    expect(probeUsage).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
    expect(readTextFile).not.toHaveBeenCalled();
  });

  it('stops mid-flight probe/retry/cache-backfill on revocation and preserves newer inflightList slot', async () => {
    setAgyBankedResetsOptIn(true);

    // 1. Revocation while HTTP returns 401: MUST NOT trigger probeUsage(true) or second fetch.
    let resolveHttp!: (r: Response) => void;
    const probeUsageOnRevoke = vi.fn(async () => null);
    const fetchOnRevoke = vi.fn(
      () => new Promise<Response>((resolve) => { resolveHttp = resolve; }),
    );
    const claimPromise = claimAgyBankedReset(
      { creditId: 'rst_1', idempotencyKey: 'idem-rev' },
      {
        platform: 'darwin',
        execFile: vi.fn(async () => ({ stdout: FAKE_ACCESS_CRED, stderr: '' })),
        readTextFile: vi.fn(async () => 'proj-1'),
        probeUsage: probeUsageOnRevoke,
        refreshQuota: vi.fn(async () => null),
        fetchFn: fetchOnRevoke as unknown as typeof fetch,
      },
    );
    await vi.waitFor(() => expect(fetchOnRevoke).toHaveBeenCalledTimes(1));
    setAgyBankedResetsOptIn(false);
    resolveHttp({ ok: false, status: 401, text: async () => 'unauthorized' } as Response);
    expect(await claimPromise).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED });
    expect(probeUsageOnRevoke).not.toHaveBeenCalled();

    // 2. Interleaved revoke + re-authorize: old inflight list must not clear new slot.
    // Verify via public listAgyBankedResets() after re-enabling.
    setAgyBankedResetsOptIn(true);
    let resolveProject!: (v: string) => void;
    const projectPending = new Promise<string>((resolve) => { resolveProject = resolve; });
    const oldClaim = listAgyBankedResets({
      platform: 'darwin',
      execFile: vi.fn(async () => ({ stdout: FAKE_ACCESS_CRED, stderr: '' })),
      readTextFile: vi.fn(async () => projectPending),
      probeUsage: vi.fn(async () => null),
      fetchFn: vi.fn() as unknown as typeof fetch,
      env: {},
    });
    await new Promise((r) => setTimeout(r, 10));
    setAgyBankedResetsOptIn(false);
    setAgyBankedResetsOptIn(true);
    resolveProject('proj-stale-should-discard');
    expect(await oldClaim).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED });
    // Still missing projectId when stale cache is discarded:
    expect(await listAgyBankedResets({
      platform: 'darwin',
      execFile: vi.fn(async () => ({ stdout: FAKE_ACCESS_CRED, stderr: '' })),
      readTextFile: vi.fn(async () => { throw new Error('ENOENT'); }),
      probeUsage: vi.fn(async () => null),
      fetchFn: vi.fn() as unknown as typeof fetch,
      env: {},
    })).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.PROJECT_MISSING });
  });

  it('supports AGY antigravity-oauth-token fallback on linux & win32 while rejecting generic creds files', async () => {
    setAgyBankedResetsOptIn(true);

    const linuxExecMissing = vi.fn(async () => { throw new Error('secret-tool absent'); });
    const linuxToken = await readAgyAccessToken({
      platform: 'linux',
      execFile: linuxExecMissing,
      appDataDir: '/home/dev/.gemini/antigravity-cli',
      readTextFile: vi.fn(async (p: string) => {
        if (p === '/home/dev/.gemini/antigravity-cli/antigravity-oauth-token') return FAKE_ACCESS_CRED;
        throw new Error('ENOENT');
      }),
    });
    expect(linuxToken).toEqual({ accessToken: FAKE_ACCESS_CRED, expired: false });

    const winExecMissing = vi.fn(async () => { throw new Error('pwsh missing'); });
    const winToken = await readAgyAccessToken({
      platform: 'win32',
      execFile: winExecMissing,
      appDataDir: 'C:\\Users\\dev\\.gemini\\antigravity-cli',
      readTextFile: vi.fn(async (p: string) => {
        if (p.endsWith('antigravity-oauth-token')) return FAKE_ACCESS_CRED;
        throw new Error('ENOENT');
      }),
    });
    expect(winToken).toEqual({ accessToken: FAKE_ACCESS_CRED, expired: false });

    const unifiedLinuxToken = await readAgyAccessToken({
      platform: 'linux',
      execFile: linuxExecMissing,
      appDataDir: '/home/dev/.gemini/antigravity-cli',
      readTextFile: vi.fn(async (p: string) => {
        if (p === '/home/dev/.gemini/antigravity-cli/antigravity-oauth-token-unified') return FAKE_ACCESS_CRED;
        throw new Error('ENOENT');
      }),
    });
    expect(unifiedLinuxToken).toEqual({ accessToken: FAKE_ACCESS_CRED, expired: false });

    // Unverified generic files (credentials.json / creds.json) MUST NOT be read.
    const genericRead = vi.fn(async (p: string) => {
      if (p.endsWith('/credentials.json') || p.endsWith('/creds.json')) {
        return JSON.stringify({ access_token: FAKE_ACCESS_CRED });
      }
      throw new Error('ENOENT');
    });
    expect(await readAgyAccessToken({
      platform: 'linux',
      execFile: linuxExecMissing,
      appDataDir: '/home/dev/.gemini/antigravity-cli',
      readTextFile: genericRead,
    })).toBeUndefined();
  });

  it('enforces single refresh budget, authorized /usage fallback, project requirement, and strict body classification', async () => {
    setAgyBankedResetsOptIn(true);

    // 1. Missing token -> 1 probeUsage -> still no token, but probeUsage returned /usage bankedResets -> authorized fallback!
    const probeWithResets = vi.fn(async () => ({
      quotaMeta: { groups: [] },
      bankedResets: [{
        resetId: 'rst_fallback',
        displayLabel: 'Fallback Reset',
        claimable: true,
        remainingCount: 1,
        bucketIds: ['gemini-weekly'],
      }],
    }));
    const fallbackRes = await listAgyBankedResets({
      platform: 'darwin',
      execFile: vi.fn(async () => { throw new Error('locked'); }),
      readTextFile: vi.fn(async () => { throw new Error('ENOENT'); }),
      probeUsage: probeWithResets,
      fetchFn: vi.fn() as unknown as typeof fetch,
    });
    expect(fallbackRes).toEqual({
      ok: true,
      list: {
        optedIn: true,
        authRequired: false,
        availableCount: 1,
        resets: [{
          resetId: 'rst_fallback',
          displayLabel: 'Fallback Reset',
          claimable: true,
          remainingCount: 1,
          bucketIds: ['gemini-weekly'],
        }],
      },
    });
    expect(probeWithResets).toHaveBeenCalledTimes(1);

    // 2. Single refresh budget across initial missing/expired token + 401 HTTP response (probeUsage called ONCE, not twice).
    let attempt = 0;
    const probeBudget = vi.fn(async () => {
      attempt += 1;
      return null;
    });
    const fetch401 = vi.fn(async () => ({ ok: false, status: 401, text: async () => 'unauthorized' } as Response));
    const singleBudgetClaim = await claimAgyBankedReset(
      { creditId: 'rst_1', idempotencyKey: 'idem-budget' },
      {
        platform: 'darwin',
        execFile: vi.fn(async () => {
          if (attempt === 0) return { stdout: '', stderr: '' };
          return { stdout: FAKE_ACCESS_CRED, stderr: '' };
        }),
        readTextFile: vi.fn(async (p: string) => {
          if (p.endsWith('default_project_id.txt')) return 'proj-1';
          throw new Error('ENOENT');
        }),
        probeUsage: probeBudget,
        refreshQuota: vi.fn(async () => null),
        fetchFn: fetch401 as unknown as typeof fetch,
      },
    );
    expect(probeBudget).toHaveBeenCalledTimes(1);
    expect(fetch401).toHaveBeenCalledTimes(1);
    expect(singleBudgetClaim).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.NO_AUTH });

    // 3. Missing projectId fails with PROJECT_MISSING without sending request missing `project`.
    const fetchNoProject = vi.fn();
    expect(await claimAgyBankedReset(
      { creditId: 'rst_1', idempotencyKey: 'idem-noproj' },
      {
        platform: 'darwin',
        execFile: vi.fn(async () => ({ stdout: FAKE_ACCESS_CRED, stderr: '' })),
        readTextFile: vi.fn(async () => { throw new Error('ENOENT'); }),
        probeUsage: vi.fn(async () => null),
        fetchFn: fetchNoProject as unknown as typeof fetch,
        env: {},
      },
    )).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.PROJECT_MISSING });
    expect(fetchNoProject).not.toHaveBeenCalled();

    // 4. List response body failure must NOT return empty list [].
    const listBodyErr = await listAgyBankedResets({
      platform: 'darwin',
      execFile: vi.fn(async () => ({ stdout: FAKE_ACCESS_CRED, stderr: '' })),
      readTextFile: vi.fn(async () => 'proj-1'),
      probeUsage: vi.fn(async () => null),
      fetchFn: vi.fn(async () => ({
        ok: true,
        status: 200,
        text: async () => {
          const e = new Error('body read timed out');
          e.name = 'TimeoutError';
          throw e;
        },
      })) as unknown as typeof fetch,
    });
    expect(listBodyErr).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.TIMEOUT });

    // 5. Claim HTTP 200 body timeout must NOT return 'reset' or call refreshQuota().
    const refreshNever = vi.fn(async () => null);
    const claimBodyTimeout = await claimAgyBankedReset(
      { creditId: 'rst_1', idempotencyKey: 'idem-body-to' },
      {
        platform: 'darwin',
        execFile: vi.fn(async () => ({ stdout: FAKE_ACCESS_CRED, stderr: '' })),
        readTextFile: vi.fn(async () => 'proj-1'),
        probeUsage: vi.fn(async () => null),
        refreshQuota: refreshNever,
        fetchFn: vi.fn(async () => ({
          ok: true,
          status: 200,
          text: async () => {
            const e = new Error('body stream timeout');
            e.name = 'TimeoutError';
            throw e;
          },
        })) as unknown as typeof fetch,
      },
    );
    expect(claimBodyTimeout).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.TIMEOUT });
    expect(refreshNever).not.toHaveBeenCalled();
  });

  it('rejects newline/control characters in credential tokens and keeps arbitrary unprefixed secrets and home paths out of logs', async () => {
    expect(parseAgyCredentialBlob(JSON.stringify({ access_token: 'abc\ndef' }))).toBeNull();
    expect(parseAgyCredentialBlob(JSON.stringify({ access_token: 'abc\rdef' }))).toBeNull();

    setAgyBankedResetsOptIn(true);
    const fetchWithBadHeader = vi.fn();
    expect(await claimAgyBankedReset(
      { creditId: 'rst_1', idempotencyKey: 'idem-ctrl' },
      {
        platform: 'darwin',
        execFile: vi.fn(async () => ({ stdout: JSON.stringify({ access_token: 'line1\nline2' }), stderr: '' })),
        readTextFile: vi.fn(async () => 'proj-1'),
        probeUsage: vi.fn(async () => null),
        fetchFn: fetchWithBadHeader as unknown as typeof fetch,
      },
    )).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.NO_AUTH });
    expect(fetchWithBadHeader).not.toHaveBeenCalled();

    const arbitrarySecret = 'custom_unprefixed_secret_9876543210';
    const personalPath = '/home/dev/private-user-dir/secret-file';
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);
    const res = await listAgyBankedResets({
      platform: 'darwin',
      execFile: vi.fn(async () => ({ stdout: FAKE_ACCESS_CRED, stderr: '' })),
      readTextFile: vi.fn(async () => 'proj-1'),
      probeUsage: vi.fn(async () => null),
      fetchFn: vi.fn(async () => {
        throw new Error(`Headers rejected ${arbitrarySecret} from ${personalPath}`);
      }) as unknown as typeof fetch,
    });
    expect(res).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.REQUEST_FAILED });
    const serializedWarnings = JSON.stringify(warnSpy.mock.calls);
    expect(serializedWarnings).not.toContain(arbitrarySecret);
    expect(serializedWarnings).not.toContain(personalPath);
    expect(serializedWarnings).not.toContain(FAKE_ACCESS_CRED);
  });

  it('enforces an active overall deadline across probe and HTTP and returns CLAIM_UNCERTAIN if revoked after HTTP dispatch', async () => {
    setAgyBankedResetsOptIn(true);
    const hungProbeResult = await listAgyBankedResets({
      platform: 'darwin',
      execFile: vi.fn(async () => {
        throw new Error('no keychain');
      }),
      readTextFile: vi.fn(async () => 'proj-1'),
      probeUsage: vi.fn(() => new Promise(() => {})),
      fetchFn: vi.fn() as unknown as typeof fetch,
      deadlineMs: 30,
    });
    expect(hungProbeResult).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.TIMEOUT });

    // Within budget: probe + HTTP complete successfully even when probe takes a moment.
    const withinBudget = await listAgyBankedResets({
      platform: 'darwin',
      execFile: vi.fn(async () => ({ stdout: FAKE_ACCESS_CRED, stderr: '' })),
      readTextFile: vi.fn(async () => 'proj-1'),
      probeUsage: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 15));
        return null;
      }),
      fetchFn: vi.fn(async () => new Response(JSON.stringify({
        bankedResets: [{ resetId: 'rst_ok', displayLabel: 'Reset OK', claimable: true, remainingCount: 1, bucketIds: [] }],
      }), { status: 200 })) as unknown as typeof fetch,
      deadlineMs: 500,
    });
    expect(withinBudget.ok).toBe(true);

    // Revocation WHILE HTTP claim request is in flight (aborting fetch signal after dispatch) must return CLAIM_UNCERTAIN instead of AUTH_REQUIRED.
    let fetchStarted!: () => void;
    const fetchStartedPromise = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });
    const inflightPromise = claimAgyBankedReset(
      { creditId: 'rst_inflight', idempotencyKey: 'idem-inflight' },
      {
        platform: 'darwin',
        execFile: vi.fn(async () => ({ stdout: FAKE_ACCESS_CRED, stderr: '' })),
        readTextFile: vi.fn(async () => 'proj-1'),
        probeUsage: vi.fn(async () => null),
        fetchFn: vi.fn((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
          fetchStarted();
          const onAbort = () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true });
        })) as unknown as typeof fetch,
      },
    );
    await fetchStartedPromise;
    setAgyBankedResetsOptIn(false);
    expect(await inflightPromise).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.CLAIM_UNCERTAIN });

    // Definitive 401 while still opted in returns NO_AUTH; 401 + revocation returns AUTH_REQUIRED (never CLAIM_UNCERTAIN).
    setAgyBankedResetsOptIn(true);
    const authRejected = await claimAgyBankedReset(
      { creditId: 'rst_401', idempotencyKey: 'idem-401' },
      {
        platform: 'darwin',
        execFile: vi.fn(async () => ({ stdout: FAKE_ACCESS_CRED, stderr: '' })),
        readTextFile: vi.fn(async () => 'proj-1'),
        probeUsage: vi.fn(async () => null),
        fetchFn: vi.fn(async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 })) as unknown as typeof fetch,
      },
    );
    expect(authRejected).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.NO_AUTH });

    const authRejectedThenRevoked = await claimAgyBankedReset(
      { creditId: 'rst_401_revoked', idempotencyKey: 'idem-401-revoked' },
      {
        platform: 'darwin',
        execFile: vi.fn(async () => ({ stdout: FAKE_ACCESS_CRED, stderr: '' })),
        readTextFile: vi.fn(async () => 'proj-1'),
        probeUsage: vi.fn(async () => {
          setAgyBankedResetsOptIn(false);
          return null;
        }),
        fetchFn: vi.fn(async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 })) as unknown as typeof fetch,
      },
    );
    expect(authRejectedThenRevoked).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED });
  });

  it('bounds hung credential and project file reads to daemon deadlineMs and revocation without triggering late HTTP', async () => {
    setAgyBankedResetsOptIn(true);
    const fetchList = vi.fn();
    const probeList = vi.fn(async () => null);
    let releaseCredRead!: (v: string) => void;
    let credReadEntered = false;
    const hungCredStarted = Date.now();
    const hungCredRes = await listAgyBankedResets({
      platform: 'linux',
      execFile: vi.fn(async () => ({ stdout: '', stderr: '' })),
      readTextFile: vi.fn(() => new Promise<string>((resolve) => {
        credReadEntered = true;
        releaseCredRead = resolve;
      })),
      probeUsage: probeList,
      fetchFn: fetchList as unknown as typeof fetch,
      deadlineMs: 80,
    });
    expect(credReadEntered).toBe(true);
    expect(hungCredRes).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.TIMEOUT });
    expect(Date.now() - hungCredStarted).toBeLessThan(500);
    expect(probeList).not.toHaveBeenCalled();
    expect(fetchList).not.toHaveBeenCalled();
    releaseCredRead(FAKE_ACCESS_CRED);
    await new Promise((r) => setTimeout(r, 15));
    expect(fetchList).not.toHaveBeenCalled();

    // Hung project file read during claimAgyBankedReset also settles at deadlineMs without calling fetchFn.
    const fetchClaim = vi.fn();
    const probeClaim = vi.fn(async () => null);
    let releaseProjRead!: (v: string) => void;
    let projReadEntered = false;
    const hungProjStarted = Date.now();
    const hungProjRes = await claimAgyBankedReset(
      { creditId: 'rst_proj_hang', idempotencyKey: 'idem-proj-hang' },
      {
        platform: 'darwin',
        env: {},
        appDataDir: '/home/dev/.gemini/antigravity-cli',
        execFile: vi.fn(async () => ({ stdout: FAKE_ACCESS_CRED, stderr: '' })),
        readTextFile: vi.fn(() => new Promise<string>((resolve) => {
          projReadEntered = true;
          releaseProjRead = resolve;
        })),
        probeUsage: probeClaim,
        fetchFn: fetchClaim as unknown as typeof fetch,
        deadlineMs: 80,
      },
    );
    expect(projReadEntered).toBe(true);
    expect(hungProjRes).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.TIMEOUT });
    expect(Date.now() - hungProjStarted).toBeLessThan(500);
    expect(probeClaim).not.toHaveBeenCalled();
    expect(fetchClaim).not.toHaveBeenCalled();
    releaseProjRead('proj-late');
    await new Promise((r) => setTimeout(r, 15));
    expect(fetchClaim).not.toHaveBeenCalled();

    // Revocation while readTextFile is hung settles immediately with AUTH_REQUIRED.
    let credReadStarted!: () => void;
    const credReadReady = new Promise<void>((r) => { credReadStarted = r; });
    const revokePromise = listAgyBankedResets({
      platform: 'linux',
      execFile: vi.fn(async () => ({ stdout: '', stderr: '' })),
      readTextFile: vi.fn(() => new Promise<string>(() => {
        credReadStarted();
      })),
      probeUsage: vi.fn(async () => null),
      fetchFn: vi.fn() as unknown as typeof fetch,
      deadlineMs: 5_000,
    });
    await credReadReady;
    setAgyBankedResetsOptIn(false);
    expect(await revokePromise).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED });
  });

  it('sends antigravity/1.0 User-Agent, retries 403 once via /usage, and maps persistent 403 to REQUEST_FAILED instead of NO_AUTH', async () => {
    setAgyBankedResetsOptIn(true);
    let currentToken = FAKE_ACCESS_CRED;
    const execFile = vi.fn(async () => ({
      stdout: JSON.stringify({ access_token: currentToken, expiry: new Date(Date.now() + 3600_000).toISOString() }),
      stderr: '',
    }));
    const readTextFile = vi.fn(async (p: string) => {
      if (p.endsWith('default_project_id.txt')) return 'proj-403\n';
      throw new Error('ENOENT');
    });
    const probeUsage = vi.fn(async () => {
      currentToken = FAKE_FRESH_CRED;
      return null;
    });
    const seenListUserAgents: Array<string | undefined> = [];
    const listFetch403 = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenListUserAgents.push(headers['User-Agent']);
      return new Response(JSON.stringify({ error: { message: 'forbidden' } }), { status: 403 });
    });

    const list403 = await listAgyBankedResets({
      platform: 'linux',
      execFile,
      readTextFile,
      probeUsage,
      fetchFn: listFetch403 as unknown as typeof fetch,
      env: {},
    });
    expect(probeUsage).toHaveBeenCalledTimes(1);
    expect(listFetch403).toHaveBeenCalledTimes(2);
    expect(seenListUserAgents).toEqual([AGY_CLOUD_CODE_USER_AGENT, AGY_CLOUD_CODE_USER_AGENT]);
    expect(list403).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.REQUEST_FAILED });

    const seenClaimUserAgents: Array<string | undefined> = [];
    const claimProbe = vi.fn(async () => null);
    const claimFetch403 = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenClaimUserAgents.push(headers['User-Agent']);
      return new Response(JSON.stringify({ error: { message: 'forbidden' } }), { status: 403 });
    });

    const claim403 = await claimAgyBankedReset(
      { creditId: 'rst_403', idempotencyKey: 'idem-403' },
      {
        platform: 'linux',
        execFile,
        readTextFile,
        probeUsage: claimProbe,
        fetchFn: claimFetch403 as unknown as typeof fetch,
        env: {},
      },
    );
    expect(claimProbe).toHaveBeenCalledTimes(1);
    expect(claimFetch403).toHaveBeenCalledTimes(2);
    expect(seenClaimUserAgents).toEqual([AGY_CLOUD_CODE_USER_AGENT, AGY_CLOUD_CODE_USER_AGENT]);
    expect(claim403).toEqual({ ok: false, error: AGY_BANKED_RESETS_ERROR.REQUEST_FAILED });
  });

  it.each([
    [401, AGY_BANKED_RESETS_ERROR.NO_AUTH],
    [403, AGY_BANKED_RESETS_ERROR.REQUEST_FAILED],
  ] as const)(
    'does not let /usage fallback swallow persistent final %i in listAgyBankedResets',
    async (statusCode, expectedError) => {
      setAgyBankedResetsOptIn(true);
      const probeWithFallbackResets = vi.fn(async () => ({
        provider: 'agy' as const,
        fetchedAt: Date.now(),
        buckets: [],
        bankedResets: [{ resetId: 'rst_stale_fallback', displayLabel: 'Stale', claimable: true, remainingCount: 1, bucketIds: [] }],
      }));
      const cachedUsageWithEmptyResets = vi.fn(() => ({
        provider: 'agy' as const,
        fetchedAt: Date.now(),
        buckets: [],
        bankedResets: [],
      }));
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: 'denied' }), { status: statusCode }));

      const res = await listAgyBankedResets({
        platform: 'linux',
        execFile: vi.fn(async () => ({ stdout: FAKE_ACCESS_CRED, stderr: '' })),
        readTextFile: vi.fn(async (p: string) => {
          if (p.endsWith('default_project_id.txt')) return 'proj-fallback-guard\n';
          throw new Error('ENOENT');
        }),
        probeUsage: probeWithFallbackResets,
        peekCachedUsage: cachedUsageWithEmptyResets,
        fetchFn: fetchMock as unknown as typeof fetch,
        env: {},
      });

      expect(probeWithFallbackResets).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(res).toEqual({ ok: false, error: expectedError });
    },
  );
});
