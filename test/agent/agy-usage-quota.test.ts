import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseAgyUsageTsv,
  parseAgyUsageJson,
  parseAgyUsageOutput,
  fetchAgyUsageQuota,
  refreshAgyQuotaMetadata,
  recordAgyQuotaActivity,
  peekAgyUsageQuotaCached,
  setAgyUsageExecFn,
  __resetAgyUsageQuotaCache,
  resolveAgyUsageTtl,
  getLastAgyQuotaActivityAt,
  type AgyUsageQuota,
} from '../../src/agent/agy-usage-quota.js';
import logger from '../../src/util/logger.js';
import {
  AGY_USAGE_CACHE_FILE_NAME,
  AGY_USAGE_CACHE_TTL_MS,
  AGY_USAGE_DEFAULT_TTL_MS,
  AGY_USAGE_FAILURE_BACKOFF_MS,
  AGY_USAGE_IDLE_SUPPRESS_MS,
  AGY_USAGE_INACTIVE_TTL_MS,
  AGY_USAGE_INACTIVE_WINDOW_MS,
  AGY_USAGE_INTERACTIVE_TTL_MS,
  AGY_USAGE_INTERACTIVE_WINDOW_MS,
  AGY_USAGE_MAX_PERSISTED_AGE_MS,
} from '../../shared/agy-usage.js';
import { AGY_CLI_PATH_ENV } from '../../shared/agy-agent.js';
import { formatProviderQuotaLabel } from '../../shared/provider-quota.js';
import { imcodesStateDir, imcodesStatePath } from '../../src/util/imcodes-state-dir.js';
import { HEADLESS_LINUX_AGY_SSH_CONNECTION } from '../../src/agent/agy-incognito-isolation.js';

const SAMPLE_PATH = join(__dirname, '../fixtures/agy-usage/sample.tsv');
const SAMPLE_TSV = readFileSync(SAMPLE_PATH, 'utf8');
const SAMPLE_JSON_PATH = join(__dirname, '../fixtures/agy-usage/sample.json');
const SAMPLE_JSON = readFileSync(SAMPLE_JSON_PATH, 'utf8');

describe('parseAgyUsageTsv', () => {
  it('parses the 4-line happy path sample.tsv with exact inverted percent and epoch seconds', () => {
    const meta = parseAgyUsageTsv(SAMPLE_TSV);
    expect(meta).toBeDefined();
    expect(meta?.primary).toBeUndefined();
    expect(meta?.secondary).toBeUndefined();
    expect(meta?.groups).toHaveLength(2);

    const [gemini, claudeGpt] = meta!.groups!;

    // Gemini Models
    expect(gemini.id).toBe('gemini');
    expect(gemini.label).toBe('Gemini');
    expect(gemini.primary).toEqual({
      windowDurationMins: 300,
      usedPercent: 6, // 100 - 94%
      percentPrecision: 2,
      resetsAt: 1791666877, // 2026-10-10T21:14:37Z
    });
    expect(gemini.secondary).toEqual({
      windowDurationMins: 10080,
      usedPercent: 0, // 100 - 100%
      percentPrecision: 2,
      resetsAt: 1792253677, // 2026-10-17T16:14:37Z
    });

    // Claude and GPT models
    expect(claudeGpt.id).toBe('claude-gpt');
    expect(claudeGpt.label).toBe('Claude/GPT');
    expect(claudeGpt.primary).toEqual({
      windowDurationMins: 300,
      usedPercent: 20, // 100 - 80%
      percentPrecision: 2,
      resetsAt: 1791666997, // 2026-10-10T21:16:37Z
    });
    expect(claudeGpt.secondary).toEqual({
      windowDurationMins: 10080,
      usedPercent: 11, // 100 - 89%
      percentPrecision: 2,
      resetsAt: 1792253797, // 2026-10-17T16:16:37Z
    });
  });

  it('preserves up to 2 decimal places and formats with 2 decimal places', () => {
    const decimalTsv = 'Gemini Models\tFive Hour Limit Remaining\t94.55%\t2026-10-10T21:14:37Z\n';
    const meta = parseAgyUsageTsv(decimalTsv);
    expect(meta?.groups?.[0].primary?.usedPercent).toBe(5.45);
    expect(meta?.groups?.[0].primary?.percentPrecision).toBe(2);
    const label = formatProviderQuotaLabel(meta);
    expect(label).toContain('5.45%');
  });

  it('handles CRLF line endings identically to LF', () => {
    const crlfTsv = SAMPLE_TSV.replace(/\n/g, '\r\n');
    const meta = parseAgyUsageTsv(crlfTsv);
    expect(meta?.groups).toHaveLength(2);
    expect(meta?.groups?.[0].primary?.usedPercent).toBe(6);
    expect(meta?.groups?.[1].primary?.usedPercent).toBe(20);
  });

  it('ignores garbage and error lines mixed into the output', () => {
    const noisyTsv = [
      'error getting token source: You are not logged into Antigravity',
      'Quota:',
      'Gemini Models\tWeekly Limit Remaining\t100%\t2026-10-17T16:14:37Z',
      'random single column line',
      'two\tcolumns',
      'three\tcolumns\there',
      'five\tcolumns\there\ttoo\tmany',
      'Gemini Models\tFive Hour Limit Remaining\t94%\t2026-10-10T21:14:37Z',
      'error: Eligibility check failed... i/o timeout',
    ].join('\n');

    const meta = parseAgyUsageTsv(noisyTsv);
    expect(meta?.groups).toHaveLength(1);
    const gemini = meta!.groups![0];
    expect(gemini.id).toBe('gemini');
    expect(gemini.primary?.usedPercent).toBe(6);
    expect(gemini.secondary?.usedPercent).toBe(0);
  });

  it('handles a free-tier missing weekly window', () => {
    const freeTierTsv = 'Gemini Models\tFive Hour Limit Remaining\t94%\t2026-10-10T21:14:37Z\n';
    const meta = parseAgyUsageTsv(freeTierTsv);
    expect(meta?.groups).toHaveLength(1);
    expect(meta?.groups?.[0].primary).toEqual({
      windowDurationMins: 300,
      usedPercent: 6,
      percentPrecision: 2,
      resetsAt: 1791666877,
    });
    expect(meta?.groups?.[0].secondary).toBeUndefined();
  });

  it('handles missing Claude tier', () => {
    const onlyGeminiTsv = [
      'Gemini Models\tWeekly Limit Remaining\t100%\t2026-10-17T16:14:37Z',
      'Gemini Models\tFive Hour Limit Remaining\t94%\t2026-10-10T21:14:37Z',
    ].join('\n');
    const meta = parseAgyUsageTsv(onlyGeminiTsv);
    expect(meta?.groups).toHaveLength(1);
    expect(meta?.groups?.[0].id).toBe('gemini');
  });

  it('parses real multi-space column aligned output with local timezone and banner', () => {
    const realOutput = [
      'Quota:',
      'Gemini Models          Weekly Limit Remaining     99%  2026-10-18 00:14 CST',
      'Gemini Models          Five Hour Limit Remaining  89%  2026-10-11 05:14 CST',
      'Claude and GPT models  Weekly Limit Remaining     84%  2026-10-18 00:16 CST',
      'Claude and GPT models  Five Hour Limit Remaining  68%  2026-10-11 05:16 CST',
    ].join('\n');
    const meta = parseAgyUsageTsv(realOutput);
    expect(meta).toBeDefined();
    expect(meta?.groups).toHaveLength(2);
    const [gemini, claudeGpt] = meta!.groups!;
    expect(gemini.id).toBe('gemini');
    expect(gemini.secondary?.usedPercent).toBe(1);
    expect(gemini.primary?.usedPercent).toBe(11);
    expect(gemini.primary?.resetsAt).toBeDefined();
    expect(claudeGpt.id).toBe('claude-gpt');
    expect(claudeGpt.secondary?.usedPercent).toBe(16);
    expect(claudeGpt.primary?.usedPercent).toBe(32);
    expect(claudeGpt.primary?.resetsAt).toBeDefined();
  });

  it('appends unknown tiers after known groups in encounter order with slug ids', () => {
    const customTsv = [
      'Custom Reasoning Models\tFive Hour Limit Remaining\t50%\t2026-10-10T21:14:37Z',
      'Claude and GPT models\tFive Hour Limit Remaining\t80%\t2026-10-10T21:16:37Z',
      'Another Tier\tWeekly Limit Remaining\t70%\t2026-10-17T16:14:37Z',
      'Gemini Models\tFive Hour Limit Remaining\t94%\t2026-10-10T21:14:37Z',
    ].join('\n');

    const meta = parseAgyUsageTsv(customTsv);
    expect(meta?.groups).toHaveLength(4);
    // Known groups appear first in canonical order: Gemini, then Claude/GPT
    expect(meta?.groups?.[0].id).toBe('gemini');
    expect(meta?.groups?.[1].id).toBe('claude-gpt');
    // Unknown groups appended in encounter order
    expect(meta?.groups?.[2].id).toBe('custom-reasoning-models');
    expect(meta?.groups?.[2].label).toBe('Custom Reasoning Models');
    expect(meta?.groups?.[2].primary?.usedPercent).toBe(50);
    expect(meta?.groups?.[3].id).toBe('another-tier');
    expect(meta?.groups?.[3].label).toBe('Another Tier');
    expect(meta?.groups?.[3].secondary?.usedPercent).toBe(30);
  });

  it('returns undefined for empty, undefined, or whitespace-only input', () => {
    expect(parseAgyUsageTsv('')).toBeUndefined();
    expect(parseAgyUsageTsv('   \n  \t  ')).toBeUndefined();
    expect(parseAgyUsageTsv(undefined)).toBeUndefined();
    expect(parseAgyUsageTsv(null)).toBeUndefined();
    expect(parseAgyUsageTsv('only errors\nand nothing valid\n')).toBeUndefined();
  });
});

describe('parseAgyUsageJson', () => {
  it('parses sample.json with high-precision float remaining_fraction and exact percent', () => {
    const meta = parseAgyUsageJson(SAMPLE_JSON);
    expect(meta).toBeDefined();
    expect(meta?.groups).toHaveLength(2);

    const [gemini, claudeGpt] = meta!.groups!;

    // Gemini Models
    expect(gemini.id).toBe('gemini');
    expect(gemini.label).toBe('Gemini');
    expect(gemini.primary).toEqual({
      windowDurationMins: 300,
      usedPercent: 1.01, // 1 - 0.9898775219917297 = 1.01%
      percentPrecision: 2,
      resetsAt: 1791705060, // 2026-10-11T07:51:00Z
    });
    expect(gemini.secondary).toEqual({
      windowDurationMins: 10080,
      usedPercent: 2.3, // 1 - 0.9770231246948242 = 2.30%
      percentPrecision: 2,
      resetsAt: 1792253677, // 2026-10-17T16:14:37Z
    });

    // Claude and GPT models
    expect(claudeGpt.id).toBe('claude-gpt');
    expect(claudeGpt.label).toBe('Claude/GPT');
    expect(claudeGpt.primary).toEqual({
      windowDurationMins: 300,
      usedPercent: 0, // remaining_fraction = 1 -> used 0%
      percentPrecision: 2,
      resetsAt: 1791705428, // 2026-10-11T07:57:08Z
    });
    expect(claudeGpt.secondary).toEqual({
      windowDurationMins: 10080,
      usedPercent: 15.75, // 1 - 0.8424968123435974 = 15.75% (remaining 84.25%)
      percentPrecision: 2,
      resetsAt: 1792253797, // 2026-10-17T16:16:37Z
    });

    const label = formatProviderQuotaLabel(meta);
    expect(label).toContain('15.75%');
    expect(label).toContain('1.01%');
    expect(label).toContain('2.30%');
  });

  it('handles JSON with surrounding banner or text preamble/epilogue', () => {
    const wrapped = `Some banner information before json\n${SAMPLE_JSON}\nSome trailing log line`;
    const meta = parseAgyUsageJson(wrapped);
    expect(meta).toBeDefined();
    expect(meta?.groups).toHaveLength(2);
    expect(meta?.groups?.[1].secondary?.usedPercent).toBe(15.75);
  });

  it('keeps remaining_fraction ratio semantics for real over-1 weekly values', () => {
    const meta = parseAgyUsageJson(JSON.stringify({
      groups: [{
        name: 'Gemini',
        buckets: [
          { window: '5h', remaining_fraction: 0.99658537, reset_time: '2027-01-02T12:00:00Z' },
          { window: 'weekly', remaining_fraction: 1.0055424, reset_time: '2027-01-08T12:00:00Z' },
        ],
      }],
    }));

    expect(meta?.groups?.[0].primary?.usedPercent).toBe(0.34);
    expect(meta?.groups?.[0].secondary?.usedPercent).toBe(0);
    expect(meta?.groups?.[0].secondary?.resetsAt).toBe(1799409600);
  });

  it('clamps fraction boundaries and preserves percentage-field semantics', () => {
    const meta = parseAgyUsageJson(JSON.stringify({
      groups: [{
        name: 'Gemini',
        buckets: [
          { window: '5h', remaining_fraction: 0 },
          { window: 'weekly', remaining_fraction: 1.01 },
        ],
      }, {
        name: 'Claude/GPT',
        buckets: [{ window: '5h', remaining_percent: 100 }],
      }],
    }));

    expect(meta?.groups?.[0].primary?.usedPercent).toBe(100);
    expect(meta?.groups?.[0].secondary?.usedPercent).toBe(0);
    expect(meta?.groups?.[1].primary?.usedPercent).toBe(0);
  });

  it('falls back to parsed.response TSV if command.data.groups is missing', () => {
    const jsonWithOnlyResponse = JSON.stringify({
      response: SAMPLE_TSV,
    });
    const meta = parseAgyUsageJson(jsonWithOnlyResponse);
    expect(meta).toBeDefined();
    expect(meta?.groups).toHaveLength(2);
    expect(meta?.groups?.[0].primary?.usedPercent).toBe(6);
  });

  it('returns undefined for non-json, empty, or garbage input', () => {
    expect(parseAgyUsageJson('')).toBeUndefined();
    expect(parseAgyUsageJson('   ')).toBeUndefined();
    expect(parseAgyUsageJson(null)).toBeUndefined();
    expect(parseAgyUsageJson(undefined)).toBeUndefined();
    expect(parseAgyUsageJson('not json at all')).toBeUndefined();
    expect(parseAgyUsageJson('{"foo": "bar"}')).toBeUndefined();
  });
});

describe('parseAgyUsageOutput', () => {
  it('parses JSON format when valid JSON is provided', () => {
    const meta = parseAgyUsageOutput(SAMPLE_JSON);
    expect(meta).toBeDefined();
    expect(meta?.groups).toHaveLength(2);
    expect(meta?.groups?.[1].secondary?.usedPercent).toBe(15.75);
  });

  it('falls back to TSV parsing when text output is provided', () => {
    const meta = parseAgyUsageOutput(SAMPLE_TSV);
    expect(meta).toBeDefined();
    expect(meta?.groups).toHaveLength(2);
    expect(meta?.groups?.[0].primary?.usedPercent).toBe(6);
  });

  it('returns undefined for completely invalid input', () => {
    expect(parseAgyUsageOutput('')).toBeUndefined();
    expect(parseAgyUsageOutput('random string without columns or json')).toBeUndefined();
  });
});

describe('resolveAgyUsageTtl', () => {
  it('returns 10 minutes when isInteracting is true regardless of lastActivityAt', () => {
    const now = 1_000_000_000;
    expect(resolveAgyUsageTtl({ isInteracting: true, now, lastActivityAt: 0 })).toBe(AGY_USAGE_INTERACTIVE_TTL_MS);
    expect(resolveAgyUsageTtl({ isInteracting: true, now, lastActivityAt: now - 60 * 60 * 1000 })).toBe(AGY_USAGE_INTERACTIVE_TTL_MS);
  });

  it('returns 10 minutes when activity is within the 10-minute interactive window', () => {
    const now = 1_000_000_000;
    // 5 minutes ago (< 10 min window)
    expect(resolveAgyUsageTtl({ isInteracting: false, now, lastActivityAt: now - 5 * 60 * 1000 })).toBe(AGY_USAGE_INTERACTIVE_TTL_MS);
    // 9 minutes 59 seconds ago
    expect(resolveAgyUsageTtl({ isInteracting: false, now, lastActivityAt: now - 599 * 1000 })).toBe(AGY_USAGE_INTERACTIVE_TTL_MS);
  });

  it('returns 15 minutes default when activity is between 10m and 30m ago', () => {
    const now = 1_000_000_000;
    // 12 minutes ago
    expect(resolveAgyUsageTtl({ isInteracting: false, now, lastActivityAt: now - 12 * 60 * 1000 })).toBe(AGY_USAGE_DEFAULT_TTL_MS);
    // 25 minutes ago
    expect(resolveAgyUsageTtl({ isInteracting: false, now, lastActivityAt: now - 25 * 60 * 1000 })).toBe(AGY_USAGE_DEFAULT_TTL_MS);
  });

  it('returns 30 minutes when activity is >= 30m ago or never recorded', () => {
    const now = 1_000_000_000;
    // exactly 30 minutes ago
    expect(resolveAgyUsageTtl({ isInteracting: false, now, lastActivityAt: now - 30 * 60 * 1000 })).toBe(AGY_USAGE_INACTIVE_TTL_MS);
    // 45 minutes ago
    expect(resolveAgyUsageTtl({ isInteracting: false, now, lastActivityAt: now - 45 * 60 * 1000 })).toBe(AGY_USAGE_INACTIVE_TTL_MS);
    // never recorded (0)
    expect(resolveAgyUsageTtl({ isInteracting: false, now, lastActivityAt: 0 })).toBe(AGY_USAGE_INACTIVE_TTL_MS);
  });

  it('uses recorded global activity when lastActivityAt option is omitted', () => {
    const now = Date.now();
    recordAgyQuotaActivity(now - 3 * 60 * 1000);
    expect(getLastAgyQuotaActivityAt()).toBe(now - 3 * 60 * 1000);
    expect(resolveAgyUsageTtl({ now })).toBe(AGY_USAGE_INTERACTIVE_TTL_MS);

    recordAgyQuotaActivity(now - 15 * 60 * 1000);
    expect(resolveAgyUsageTtl({ now })).toBe(AGY_USAGE_DEFAULT_TTL_MS);

    recordAgyQuotaActivity(now - 35 * 60 * 1000);
    expect(resolveAgyUsageTtl({ now })).toBe(AGY_USAGE_INACTIVE_TTL_MS);
  });
});

describe('fetchAgyUsageQuota fetcher & cache logic', () => {
  let tempStateDir: string;
  let originalImcodesHome: string | undefined;

  beforeEach(() => {
    originalImcodesHome = process.env.IMCODES_HOME;
    tempStateDir = mkdtempSync(join(tmpdir(), 'agy-quota-test-'));
    process.env.IMCODES_HOME = tempStateDir;
    __resetAgyUsageQuotaCache();
  });

  afterEach(() => {
    __resetAgyUsageQuotaCache();
    if (tempStateDir && existsSync(tempStateDir)) {
      rmSync(tempStateDir, { recursive: true, force: true });
    }
    if (originalImcodesHome === undefined) {
      delete process.env.IMCODES_HOME;
    } else {
      process.env.IMCODES_HOME = originalImcodesHome;
    }
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('single-flight: 3 concurrent callers share 1 exec call', async () => {
    recordAgyQuotaActivity(Date.now());
    let execCount = 0;
    const mockExec = vi.fn(async () => {
      execCount += 1;
      await new Promise((r) => setTimeout(r, 20));
      return { stdout: SAMPLE_TSV, stderr: '' };
    });

    const [r1, r2, r3] = await Promise.all([
      fetchAgyUsageQuota({ execFn: mockExec }),
      fetchAgyUsageQuota({ execFn: mockExec }),
      fetchAgyUsageQuota({ execFn: mockExec }),
    ]);

    expect(execCount).toBe(1);
    expect(mockExec).toHaveBeenCalledTimes(1);
    expect(r1?.quotaMeta.groups).toHaveLength(2);
    expect(r2).toBe(r1);
    expect(r3).toBe(r1);
  });

  it('serves from TTL cache without executing when fresh', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);
    recordAgyQuotaActivity(now);

    const mockExec = vi.fn(async () => ({ stdout: SAMPLE_TSV, stderr: '' }));

    const first = await fetchAgyUsageQuota({ execFn: mockExec });
    expect(mockExec).toHaveBeenCalledTimes(1);

    // Advance 5 minutes (still within 15 min TTL)
    vi.setSystemTime(now + 5 * 60 * 1000);
    const second = await fetchAgyUsageQuota({ execFn: mockExec });
    expect(mockExec).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
  });

  it('forceRefresh bypasses TTL cache, backoff, and idle suppression', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);
    // Not active (idle suppression would normally trigger)

    const mockExec = vi.fn(async () => ({ stdout: SAMPLE_TSV, stderr: '' }));

    const r = await fetchAgyUsageQuota({ forceRefresh: true, execFn: mockExec });
    expect(mockExec).toHaveBeenCalledTimes(1);
    expect(r?.quotaMeta.groups).toHaveLength(2);
  });

  it('failure backoff prevents retry storms within 5 minutes', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);
    recordAgyQuotaActivity(now);

    let calls = 0;
    const mockExec = vi.fn(async () => {
      calls += 1;
      throw new Error('network down');
    });

    const first = await fetchAgyUsageQuota({ execFn: mockExec });
    expect(first).toBeNull();
    expect(calls).toBe(1);

    // Call again after 2 minutes — backoff (5 min) suppresses the execution
    vi.setSystemTime(now + 2 * 60 * 1000);
    const second = await fetchAgyUsageQuota({ execFn: mockExec });
    expect(second).toBeNull();
    expect(calls).toBe(1);

    // Advance past failure backoff (6 minutes)
    vi.setSystemTime(now + 6 * 60 * 1000);
    recordAgyQuotaActivity(now + 6 * 60 * 1000);
    await fetchAgyUsageQuota({ execFn: mockExec });
    expect(calls).toBe(2);
  });

  it('idle suppression serves persisted snapshot without probing when within inactive TTL', async () => {
    // Seed persisted snapshot on disk
    mkdirSync(imcodesStateDir(), { recursive: true });
    const cachePath = imcodesStatePath(AGY_USAGE_CACHE_FILE_NAME);
    const meta = parseAgyUsageTsv(SAMPLE_TSV)!;
    const persistedEntry = {
      at: Date.now() - 20 * 60 * 1000, // 20 min old (>15m default TTL, but within 30m inactive TTL)
      value: { quotaMeta: meta, quotaLabel: 'persisted-agy-label' },
    };
    writeFileSync(cachePath, JSON.stringify(persistedEntry), 'utf8');

    // Idle: no recent activity recorded
    const mockExec = vi.fn(async () => ({ stdout: SAMPLE_TSV, stderr: '' }));
    const result = await fetchAgyUsageQuota({ execFn: mockExec });

    expect(mockExec).not.toHaveBeenCalled();
    expect(result?.quotaLabel).toBe('persisted-agy-label');
  });

  it('dynamic cadence: probes after 10m when session is actively interacting', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);

    const mockExec = vi.fn(async () => ({ stdout: SAMPLE_TSV, stderr: '' }));
    await fetchAgyUsageQuota({ execFn: mockExec });
    expect(mockExec).toHaveBeenCalledTimes(1);

    // 9 minutes later with active interaction: still within 10m TTL -> no probe
    vi.setSystemTime(now + 9 * 60 * 1000);
    await fetchAgyUsageQuota({ isInteracting: true, execFn: mockExec });
    expect(mockExec).toHaveBeenCalledTimes(1);

    // 11 minutes later with active interaction: exceeds 10m TTL -> probes
    vi.setSystemTime(now + 11 * 60 * 1000);
    await fetchAgyUsageQuota({ isInteracting: true, execFn: mockExec });
    expect(mockExec).toHaveBeenCalledTimes(2);
  });

  it('dynamic cadence: probes after 15m default when session had activity between 10m and 30m', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);

    const mockExec = vi.fn(async () => ({ stdout: SAMPLE_TSV, stderr: '' }));
    await fetchAgyUsageQuota({ execFn: mockExec });
    expect(mockExec).toHaveBeenCalledTimes(1);

    // Activity recorded 12 minutes ago -> TTL is 15 min
    // Advance cache age to 14 minutes: 14m < 15m -> no probe
    vi.setSystemTime(now + 14 * 60 * 1000);
    const lastActivityAt = (now + 14 * 60 * 1000) - 12 * 60 * 1000;
    await fetchAgyUsageQuota({ lastActivityAt, execFn: mockExec });
    expect(mockExec).toHaveBeenCalledTimes(1);

    // Advance cache age to 16 minutes: 16m >= 15m -> probes
    vi.setSystemTime(now + 16 * 60 * 1000);
    const updatedLastActivityAt = (now + 16 * 60 * 1000) - 14 * 60 * 1000;
    await fetchAgyUsageQuota({ lastActivityAt: updatedLastActivityAt, execFn: mockExec });
    expect(mockExec).toHaveBeenCalledTimes(2);
  });

  it('dynamic cadence: probes after 30m when inactive (extending refresh to 30 min)', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);

    const mockExec = vi.fn(async () => ({ stdout: SAMPLE_TSV, stderr: '' }));
    await fetchAgyUsageQuota({ execFn: mockExec });
    expect(mockExec).toHaveBeenCalledTimes(1);

    // Inactive: no activity recorded
    // Advance to 25 minutes: 25m < 30m inactive TTL -> no probe
    vi.setSystemTime(now + 25 * 60 * 1000);
    await fetchAgyUsageQuota({ execFn: mockExec });
    expect(mockExec).toHaveBeenCalledTimes(1);

    // Advance to 31 minutes: 31m >= 30m inactive TTL -> probes
    vi.setSystemTime(now + 31 * 60 * 1000);
    await fetchAgyUsageQuota({ execFn: mockExec });
    expect(mockExec).toHaveBeenCalledTimes(2);
  });

  it('persisted snapshot older than 24h is dropped', async () => {
    mkdirSync(imcodesStateDir(), { recursive: true });
    const cachePath = imcodesStatePath(AGY_USAGE_CACHE_FILE_NAME);
    const meta = parseAgyUsageTsv(SAMPLE_TSV)!;
    const expiredEntry = {
      at: Date.now() - (AGY_USAGE_MAX_PERSISTED_AGE_MS + 1000),
      value: { quotaMeta: meta, quotaLabel: 'ancient-label' },
    };
    writeFileSync(cachePath, JSON.stringify(expiredEntry), 'utf8');

    expect(peekAgyUsageQuotaCached()).toBeNull();
  });

  it('exec failure returns last good value and never throws', async () => {
    recordAgyQuotaActivity(Date.now());
    const mockExecSuccess = vi.fn(async () => ({ stdout: SAMPLE_TSV, stderr: '' }));
    const initial = await fetchAgyUsageQuota({ execFn: mockExecSuccess });
    expect(initial?.quotaMeta.groups).toHaveLength(2);

    // Now fail on forceRefresh
    const mockExecFailure = vi.fn(async () => {
      throw new Error('dial tcp timeout');
    });
    const fallback = await fetchAgyUsageQuota({ forceRefresh: true, execFn: mockExecFailure });
    // Returns last good cached value without throwing
    expect(fallback).toEqual(initial);
  });
});

describe('fake agy script integration via real execFile', () => {
  let tempDir: string;
  let fakeAgyPath: string;

  beforeEach(() => {
    __resetAgyUsageQuotaCache();
    tempDir = mkdtempSync(join(tmpdir(), 'agy-quota-test-'));
    fakeAgyPath = join(tempDir, 'fake-agy');
    const fakeScript = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('/usage')) {
  if (args.includes('json')) {
    process.stdout.write(${JSON.stringify(SAMPLE_JSON)});
  } else {
    process.stdout.write(${JSON.stringify(SAMPLE_TSV)});
  }
  process.exit(0);
}
process.exit(1);
`;
    writeFileSync(fakeAgyPath, fakeScript, { mode: 0o755 });
    chmodSync(fakeAgyPath, 0o755);
    process.env[AGY_CLI_PATH_ENV] = fakeAgyPath;
  });

  afterEach(() => {
    delete process.env[AGY_CLI_PATH_ENV];
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    __resetAgyUsageQuotaCache();
  });

  it('spawns fake agy script, parses JSON, and produces formatted one-line label with real decimals', async () => {
    const quota = await fetchAgyUsageQuota({ forceRefresh: true });
    expect(quota).toBeDefined();
    expect(quota?.quotaMeta.groups).toHaveLength(2);
    expect(quota?.quotaLabel).toBeDefined();
    // One line label containing Gemini and Claude/GPT groups separated by ' | '
    expect(quota?.quotaLabel).toMatch(/^Gemini 5h 1\.01% .* · 7d 2\.30% .* \| Claude\/GPT 5h 0\.00% .* · 7d 15\.75% /);
  });

  it('skips spawning PATH agy under VITEST when no execFn, customExecFn, binaryPath, or AGY_CLI_PATH_ENV is provided', async () => {
    delete process.env[AGY_CLI_PATH_ENV];
    const canaryDir = mkdtempSync(join(tmpdir(), 'agy-canary-bin-'));
    const canaryMarker = join(canaryDir, 'invoked');
    const canaryAgy = join(canaryDir, 'agy');
    writeFileSync(
      canaryAgy,
      `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(canaryMarker)}, 'spawned');\nprocess.exit(0);\n`,
      { mode: 0o755 },
    );
    chmodSync(canaryAgy, 0o755);

    const prevPath = process.env.PATH;
    process.env.PATH = `${canaryDir}:${prevPath ?? ''}`;
    try {
      expect(await fetchAgyUsageQuota({ forceRefresh: true })).toBeNull();
      expect(await refreshAgyQuotaMetadata({ forceRefresh: true })).toBeNull();
      expect(existsSync(canaryMarker)).toBe(false);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      rmSync(canaryDir, { recursive: true, force: true });
    }
  });

  it('honors explicit binaryPath and passes BROWSER=false and NO_BROWSER=1 to the probe process', async () => {
    delete process.env[AGY_CLI_PATH_ENV];
    const envCaptureFile = join(tempDir, 'probe-env.json');
    const envProbePath = join(tempDir, 'env-probe-agy');
    writeFileSync(
      envProbePath,
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(envCaptureFile)}, JSON.stringify({
  BROWSER: process.env.BROWSER,
  NO_BROWSER: process.env.NO_BROWSER,
}));
process.stdout.write(${JSON.stringify(SAMPLE_JSON)});
`,
      { mode: 0o755 },
    );
    chmodSync(envProbePath, 0o755);

    const quota = await fetchAgyUsageQuota({ forceRefresh: true, binaryPath: envProbePath });
    expect(quota?.quotaMeta.groups).toHaveLength(2);
    const capturedEnv = JSON.parse(readFileSync(envCaptureFile, 'utf8')) as {
      BROWSER?: string;
      NO_BROWSER?: string;
    };
    expect(capturedEnv).toEqual({ BROWSER: 'false', NO_BROWSER: '1' });
  });

  it('passes SSH_CONNECTION to defaultExecAgyProbe on headless Linux only when antigravity-oauth-token-unified is non-empty', async () => {
    delete process.env[AGY_CLI_PATH_ENV];
    const probeHome = join(tempDir, 'probe-home');
    const agyCliDir = join(probeHome, '.gemini', 'antigravity-cli');
    mkdirSync(agyCliDir, { recursive: true });
    const envCaptureFile = join(tempDir, 'linux-probe-env.json');
    const envProbePath = join(tempDir, 'linux-env-probe-agy');
    writeFileSync(
      envProbePath,
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(envCaptureFile)}, JSON.stringify({
  SSH_CONNECTION: process.env.SSH_CONNECTION ?? null,
}));
process.stdout.write(${JSON.stringify(SAMPLE_JSON)});
`,
      { mode: 0o755 },
    );
    chmodSync(envProbePath, 0o755);

    const originalPlatform = process.platform;
    const savedSsh = {
      SSH_CONNECTION: process.env.SSH_CONNECTION,
      SSH_CLIENT: process.env.SSH_CLIENT,
      SSH_TTY: process.env.SSH_TTY,
    };
    vi.stubEnv('HOME', probeHome);
    delete process.env.SSH_CONNECTION;
    delete process.env.SSH_CLIENT;
    delete process.env.SSH_TTY;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      // Missing unified token -> no SSH_CONNECTION
      await fetchAgyUsageQuota({ forceRefresh: true, binaryPath: envProbePath });
      expect(JSON.parse(readFileSync(envCaptureFile, 'utf8'))).toEqual({ SSH_CONNECTION: null });

      // Empty 0-byte unified token -> no SSH_CONNECTION
      writeFileSync(join(agyCliDir, 'antigravity-oauth-token-unified'), '');
      await fetchAgyUsageQuota({ forceRefresh: true, binaryPath: envProbePath });
      expect(JSON.parse(readFileSync(envCaptureFile, 'utf8'))).toEqual({ SSH_CONNECTION: null });

      // Non-empty unified token -> SSH_CONNECTION injected cleanly onto child probe env
      writeFileSync(join(agyCliDir, 'antigravity-oauth-token-unified'), '{"access_token":"unified"}');
      await fetchAgyUsageQuota({ forceRefresh: true, binaryPath: envProbePath });
      expect(JSON.parse(readFileSync(envCaptureFile, 'utf8'))).toEqual({
        SSH_CONNECTION: HEADLESS_LINUX_AGY_SSH_CONNECTION,
      });
      expect(process.env.SSH_CONNECTION).toBeUndefined();
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      for (const [k, v] of Object.entries(savedSsh)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      vi.unstubAllEnvs();
    }
  });

  it('captures banked_resets on fetchAgyUsageQuota when present and omits it when absent', async () => {
    const withoutResets = await fetchAgyUsageQuota({
      forceRefresh: true,
      execFn: vi.fn(async () => ({ stdout: SAMPLE_JSON, stderr: '' })),
    });
    expect(withoutResets?.bankedResets).toBeUndefined();

    const parsedSample = JSON.parse(SAMPLE_JSON) as Record<string, any>;
    parsedSample.command.data.banked_resets = [{
      reset_id: 'rst_usage_1',
      display_label: 'Gemini Reset',
      claimable: true,
      remaining_count: 1,
      bucket_ids: ['gemini-weekly'],
    }];
    const withResets = await fetchAgyUsageQuota({
      forceRefresh: true,
      execFn: vi.fn(async () => ({ stdout: JSON.stringify(parsedSample), stderr: '' })),
    });
    expect(withResets?.bankedResets).toEqual([{
      resetId: 'rst_usage_1',
      displayLabel: 'Gemini Reset',
      claimable: true,
      remainingCount: 1,
      bucketIds: ['gemini-weekly'],
    }]);
  });

  it('does not log raw error messages, binary paths, stdout/stderr, or credential strings when fetchAgyUsageQuota fails', async () => {
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => undefined as never);
    try {
      const result = await fetchAgyUsageQuota({
        forceRefresh: true,
        execFn: vi.fn(async () => {
          throw Object.assign(new Error('exec failed /Users/dev/secret ya29.fake_token_in_message'), {
            code: 'ENOENT',
            path: '/Users/dev/bin/agy',
            stdout: 'ya29.fake_token_in_stdout',
            stderr: 'stderr leak ya29.fake_token_in_stderr',
          });
        }),
      });
      expect(result).toBeNull();
      const logged = JSON.stringify(debugSpy.mock.calls);
      expect(logged).toContain('process_or_network');
      expect(logged).not.toContain('/Users/dev');
      expect(logged).not.toContain('ya29.');
      expect(logged).not.toContain('stderr leak');
    } finally {
      debugSpy.mockRestore();
    }
  });

  it('never leaks neutral personal binary directory paths into WARN or DEBUG logs when ExecHelper watchdog trips during /usage probe', async () => {
    const { ExecHelperClient } = await import('../../src/util/exec-helper.js');
    const fakeWorker = {
      pid: 9001,
      listeners: new Map<string, Array<(val: any) => void>>(),
      unref() {},
      on(event: string, fn: (val: any) => void) {
        this.listeners.set(event, [...(this.listeners.get(event) ?? []), fn]);
        return this;
      },
      postMessage() {},
      forceKill() {},
      async terminate() { return 0; },
      ready() {
        for (const fn of this.listeners.get('message') ?? []) fn({ type: 'ready', pid: 9001 });
      },
    };
    const client = new ExecHelperClient(() => fakeWorker as never);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => undefined as never);
    try {
      client.start();
      fakeWorker.ready();
      const result = await fetchAgyUsageQuota({
        forceRefresh: true,
        binaryPath: '/home/dev/private-user/bin/agy',
        timeoutMs: 20,
        execFn: (file, args, opts) => client.execFile(file, args, opts as never) as Promise<{ stdout: string; stderr: string }>,
      });
      expect(result).toBeNull();
      const allLogs = JSON.stringify([...warnSpy.mock.calls, ...debugSpy.mock.calls]);
      expect(allLogs).toContain('exec helper unresponsive; restarting it');
      expect(allLogs).not.toContain('/home/dev');
      expect(allLogs).not.toContain('private-user');
    } finally {
      await client.shutdown(0);
      warnSpy.mockRestore();
      debugSpy.mockRestore();
    }
  });
});
