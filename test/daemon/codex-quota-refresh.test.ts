import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionRecord } from '../../src/store/session-store.js';

vi.mock('../../src/agent/codex-runtime-config.js', () => ({
  getCodexRuntimeConfig: vi.fn(),
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  persistSessionRecord: vi.fn(),
}));

vi.mock('../../src/store/session-store.js', () => ({
  listSessions: vi.fn(),
  upsertSession: vi.fn(),
}));

vi.mock('../../src/util/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

import { refreshCodexQuotaMetadataForSessions } from '../../src/daemon/codex-quota-refresh.js';
import { mergeCodexDisplayMetadata } from '../../src/agent/codex-display.js';
import { getCodexRuntimeConfig } from '../../src/agent/codex-runtime-config.js';
import { persistSessionRecord } from '../../src/agent/session-manager.js';
import { listSessions, upsertSession } from '../../src/store/session-store.js';

function makeSession(name: string, agentType: string, overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    name,
    projectName: 'deck',
    role: 'brain',
    agentType,
    projectDir: '/tmp/project',
    state: 'idle',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as SessionRecord;
}

describe('refreshCodexQuotaMetadataForSessions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('force-refreshes codex quota metadata and broadcasts every codex session', async () => {
    const futureReset = Math.floor(Date.now() / 1000) + 5 * 3600;
    vi.mocked(getCodexRuntimeConfig).mockResolvedValue({
      planLabel: 'Plus',
      quotaLabel: '5h 0% 5h00m',
      quotaMeta: { primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: futureReset } },
      availableModels: ['gpt-5.5'],
    });
    vi.mocked(listSessions).mockReturnValue([
      makeSession('deck_main_brain', 'codex-sdk', { quotaLabel: '5h 90%', quotaMeta: { primary: { usedPercent: 90 } } }),
      makeSession('deck_sub_cx', 'codex', { parentSession: 'deck_main_brain', quotaLabel: '5h 90%' }),
      makeSession('deck_qwen', 'qwen', { quotaLabel: 'today 10/1000' }),
    ]);

    await expect(refreshCodexQuotaMetadataForSessions()).resolves.toBe(2);

    expect(getCodexRuntimeConfig).toHaveBeenCalledWith({ force: true });
    expect(upsertSession).toHaveBeenCalledTimes(2);
    expect(persistSessionRecord).toHaveBeenCalledTimes(2);
    expect(vi.mocked(upsertSession).mock.calls.map(([record]) => record.name)).toEqual(['deck_main_brain', 'deck_sub_cx']);
    expect(vi.mocked(upsertSession).mock.calls[0]?.[0].quotaLabel).toBe('5h 0% 5h00m');
    expect(vi.mocked(upsertSession).mock.calls[1]?.[0].quotaMeta?.primary?.usedPercent).toBe(0);
  });

  it('does not persist when the refreshed display matches current metadata', async () => {
    vi.mocked(getCodexRuntimeConfig).mockResolvedValue({
      quotaLabel: '5h 0% 5h00m',
      quotaMeta: { primary: { usedPercent: 0 } },
      availableModels: ['gpt-5.5'],
    });
    vi.mocked(listSessions).mockReturnValue([
      makeSession('deck_main_brain', 'codex-sdk', {
        quotaLabel: '5h 0% 5h00m',
        quotaMeta: { primary: { usedPercent: 0 } },
        codexAvailableModels: ['gpt-5.5'],
      }),
    ]);

    await expect(refreshCodexQuotaMetadataForSessions()).resolves.toBe(0);

    expect(upsertSession).not.toHaveBeenCalled();
    expect(persistSessionRecord).not.toHaveBeenCalled();
  });
});

describe('mergeCodexDisplayMetadata expiry hygiene', () => {
  it('omits expired persisted quotaMeta and quotaLabel when runtime quota is absent', () => {
    const nowSec = 1_798_808_809;
    const nowMs = nowSec * 1000;
    const merged = mergeCodexDisplayMetadata(
      { planLabel: 'Pro' },
      {
        quotaLabel: '7d 100% 1d22h 11/20 21:54',
        quotaUsageLabel: '2/5',
        quotaMeta: {
          primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: nowSec - 86_400 * 42 },
        },
      },
      nowMs,
    );
    expect(merged.quotaLabel).toBeUndefined();
    expect(merged.quotaMeta).toBeUndefined();
    expect(merged.quotaUsageLabel).toBe('2/5');
    expect(merged.planLabel).toBe('Pro');
  });

  it('prunes only expired 5h window and regenerates label for active 7d window', () => {
    const nowSec = 1_800_000_000;
    const nowMs = nowSec * 1000;
    const merged = mergeCodexDisplayMetadata(
      null,
      {
        quotaLabel: '5h 80% 0m · 7d 33% 5d00h',
        quotaMeta: {
          primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: nowSec - 60 },
          secondary: { usedPercent: 33, windowDurationMins: 10_080, resetsAt: nowSec + 5 * 86_400 },
        },
      },
      nowMs,
    );
    expect(merged.quotaMeta?.primary).toBeUndefined();
    expect(merged.quotaMeta?.secondary?.usedPercent).toBe(33);
    expect(merged.quotaLabel).not.toContain('5h');
    expect(merged.quotaLabel).toContain('7d 33%');
  });

  it('does not leak stale existing quotaLabel onto fresh runtime quotaMeta', () => {
    const nowSec = 1_800_000_000;
    const merged = mergeCodexDisplayMetadata(
      {
        quotaMeta: {
          primary: { usedPercent: 12, windowDurationMins: 10_080, resetsAt: nowSec + 86_400 },
        },
      },
      {
        quotaLabel: '7d 100% 11/20 21:54',
        quotaMeta: {
          primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: nowSec - 86_400 },
        },
      },
      nowSec * 1000,
    );
    expect(merged.quotaMeta?.primary?.usedPercent).toBe(12);
    expect(merged.quotaLabel).toContain('7d 12%');
    expect(merged.quotaLabel).not.toContain('100%');
  });

  it('prunes expired runtime quotaMeta (both all-expired fallback and partial-expired label rebuild)', () => {
    const nowSec = 1_800_000_000;
    const nowMs = nowSec * 1000;
    const allExpiredRuntime = mergeCodexDisplayMetadata(
      {
        quotaLabel: '7d 100% 11/20 21:54',
        quotaMeta: {
          primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: nowSec - 10 },
        },
      },
      {
        quotaLabel: '7d 33% 1/6 09:49',
        quotaMeta: {
          primary: { usedPercent: 33, windowDurationMins: 10_080, resetsAt: nowSec + 5 * 86_400 },
        },
      },
      nowMs,
    );
    expect(allExpiredRuntime.quotaMeta?.primary?.usedPercent).toBe(33);
    expect(allExpiredRuntime.quotaLabel).toBe('7d 33% 1/6 09:49');

    const allExpiredBoth = mergeCodexDisplayMetadata(
      {
        quotaLabel: '7d 100% 11/20 21:54',
        quotaMeta: {
          primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: nowSec - 10 },
        },
      },
      {
        quotaUsageLabel: '4/5',
      },
      nowMs,
    );
    expect(allExpiredBoth.quotaMeta).toBeUndefined();
    expect(allExpiredBoth.quotaLabel).toBeUndefined();
    expect(allExpiredBoth.quotaUsageLabel).toBe('4/5');

    const partialRuntime = mergeCodexDisplayMetadata(
      {
        quotaLabel: '5h 80% 0m · 7d 22% 4d00h',
        quotaMeta: {
          primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: nowSec - 1 },
          secondary: { usedPercent: 22, windowDurationMins: 10_080, resetsAt: nowSec + 4 * 86_400 },
        },
      },
      null,
      nowMs,
    );
    expect(partialRuntime.quotaMeta?.primary).toBeUndefined();
    expect(partialRuntime.quotaMeta?.secondary?.usedPercent).toBe(22);
    expect(partialRuntime.quotaLabel).not.toContain('5h');
    expect(partialRuntime.quotaLabel).toContain('7d 22%');
  });
});
