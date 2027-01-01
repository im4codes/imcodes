import { describe, expect, it } from 'vitest';
import {
  buildCollabServerQuotaSummary,
  type CollabQuotaObservationInput,
} from '../../shared/cross-server-collab.js';
import { PROVIDER_QUOTA_GROUP_ID, PROVIDER_QUOTA_GROUP_LABEL } from '../../shared/agy-agent.js';

describe('buildCollabServerQuotaSummary', () => {
  it('extracts 5h and 7d percentages across agy-sdk groups, codex-sdk 7d-only primary, and claude-code-sdk', () => {
    const observations: CollabQuotaObservationInput[] = [
      {
        agentType: 'agy-sdk',
        quotaLabel: 'Gemini 5h 1.25% · 7d 6.13% | Claude/GPT 5h 42% · 7d 18.5%',
        quotaMeta: {
          groups: [
            {
              id: PROVIDER_QUOTA_GROUP_ID.GEMINI,
              label: PROVIDER_QUOTA_GROUP_LABEL.GEMINI,
              primary: { usedPercent: 1.25, windowDurationMins: 300, resetsAt: 1790001000, percentPrecision: 2 },
              secondary: { usedPercent: 6.13, windowDurationMins: 10080, resetsAt: 1790500000, percentPrecision: 2 },
            },
            {
              id: PROVIDER_QUOTA_GROUP_ID.CLAUDE_GPT,
              label: PROVIDER_QUOTA_GROUP_LABEL.CLAUDE_GPT,
              primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1790002000 },
              secondary: { usedPercent: 18.5, windowDurationMins: 10080, resetsAt: 1790600000 },
            },
          ],
        },
        quotaUpdatedAt: 1_700_000_000_100,
      },
      {
        // Codex when 5h stops reporting puts 7d window inside `primary` with windowDurationMins=10080
        agentType: 'codex-sdk',
        quotaLabel: '7d 21%',
        quotaUsageLabel: '4/5',
        quotaMeta: {
          primary: { usedPercent: 21, windowDurationMins: 10080, resetsAt: 1790700000 },
        },
        quotaUpdatedAt: 1_700_000_000_200,
      },
      {
        agentType: 'claude-code-sdk',
        quotaLabel: '5h 12% · 7d 34%',
        quotaMeta: {
          primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1790003000 },
          secondary: { usedPercent: 34, windowDurationMins: 10080, resetsAt: 1790800000 },
        },
        quotaUpdatedAt: 1_700_000_000_050,
      },
    ];

    // Fixed clock strictly before every synthetic reset timestamp in this fixture.
    const summary = buildCollabServerQuotaSummary(observations, 1_789_900_000_000);
    expect(summary.updatedAt).toBe(1_700_000_000_200);
    expect(summary.providers).toEqual([
      {
        agentType: 'agy-sdk',
        groupId: PROVIDER_QUOTA_GROUP_ID.CLAUDE_GPT,
        groupLabel: PROVIDER_QUOTA_GROUP_LABEL.CLAUDE_GPT,
        quotaLabel: 'Gemini 5h 1.25% · 7d 6.13% | Claude/GPT 5h 42% · 7d 18.5%',
        fiveHourUsedPercent: 42,
        fiveHourResetsAt: 1790002000,
        sevenDayUsedPercent: 18.5,
        sevenDayResetsAt: 1790600000,
        updatedAt: 1_700_000_000_100,
      },
      {
        agentType: 'agy-sdk',
        groupId: PROVIDER_QUOTA_GROUP_ID.GEMINI,
        groupLabel: PROVIDER_QUOTA_GROUP_LABEL.GEMINI,
        quotaLabel: 'Gemini 5h 1.25% · 7d 6.13% | Claude/GPT 5h 42% · 7d 18.5%',
        fiveHourUsedPercent: 1.25,
        fiveHourResetsAt: 1790001000,
        sevenDayUsedPercent: 6.13,
        sevenDayResetsAt: 1790500000,
        updatedAt: 1_700_000_000_100,
      },
      {
        agentType: 'claude-code-sdk',
        quotaLabel: '5h 12% · 7d 34%',
        fiveHourUsedPercent: 12,
        fiveHourResetsAt: 1790003000,
        sevenDayUsedPercent: 34,
        sevenDayResetsAt: 1790800000,
        updatedAt: 1_700_000_000_050,
      },
      {
        agentType: 'codex-sdk',
        quotaLabel: '7d 21%',
        quotaUsageLabel: '4/5',
        // Must NEVER put 10080-minute primary window into fiveHourUsedPercent!
        fiveHourUsedPercent: null,
        sevenDayUsedPercent: 21,
        sevenDayResetsAt: 1790700000,
        updatedAt: 1_700_000_000_200,
      },
    ]);
  });

  it('deduplicates multiple sessions per (agentType, groupId) choosing the newest observation and breaking ties by richness', () => {
    const summary = buildCollabServerQuotaSummary([
      {
        agentType: 'codex-sdk',
        quotaLabel: '7d 15%',
        quotaMeta: {
          primary: { usedPercent: 5, windowDurationMins: 300 },
          secondary: { usedPercent: 15, windowDurationMins: 10080, resetsAt: 100 },
        },
        quotaUpdatedAt: 1_000,
      },
      {
        // Newer observation wins even if value is lower/different
        agentType: 'codex-sdk',
        quotaLabel: '5h 10% · 7d 28%',
        quotaMeta: {
          primary: { usedPercent: 10, windowDurationMins: 295 }, // within +/-15m tolerance
          secondary: { usedPercent: 28, windowDurationMins: 10085, resetsAt: 200 },
        },
        quotaUpdatedAt: 2_000,
      },
      {
        // Equal timestamp but empty meta -> loses tie to numeric meta above
        agentType: 'codex-sdk',
        quotaLabel: 'stale label only',
        quotaMeta: null,
        quotaUpdatedAt: 2_000,
      },
    ], 50_000);

    expect(summary.providers).toHaveLength(1);
    expect(summary.providers[0]).toMatchObject({
      agentType: 'codex-sdk',
      fiveHourUsedPercent: 10,
      sevenDayUsedPercent: 28,
      sevenDayResetsAt: 200,
      updatedAt: 2_000,
    });
  });

  it('handles malformed, stringified, empty, or missing quota metadata gracefully', () => {
    const summary = buildCollabServerQuotaSummary([
      { agentType: '', quotaLabel: 'ignored' },
      { agentType: 'codex-sdk', quotaLabel: '   ', quotaMeta: { bad: true } },
      { agentType: 'codex-sdk', quotaMeta: 'not-valid-json{' },
      {
        agentType: 'claude-code-sdk',
        quotaMeta: JSON.stringify({
          primary: { usedPercent: 180 }, // omits duration -> falls back to 5h; clamped to 100
          secondary: { usedPercent: -5 }, // omits duration -> falls back to 7d; clamped to 0
        }),
      },
      {
        agentType: 'qwen',
        quotaUsageLabel: 'qwen-oauth 3/20',
      },
    ]);

    expect(summary.updatedAt).toBeNull();
    expect(summary.providers).toEqual([
      {
        agentType: 'claude-code-sdk',
        quotaLabel: null,
        fiveHourUsedPercent: 100,
        sevenDayUsedPercent: 0,
        sevenDayResetsAt: null,
        updatedAt: null,
      },
      {
        agentType: 'qwen',
        quotaLabel: null,
        quotaUsageLabel: 'qwen-oauth 3/20',
        fiveHourUsedPercent: null,
        sevenDayUsedPercent: null,
        sevenDayResetsAt: null,
        updatedAt: null,
      },
    ]);
  });

  it('drops expired dormant Codex 100% Nov 20 snapshot even when its quotaUpdatedAt is newer than active 33% Jan 6', () => {
    const nowMs = 1_798_808_809_000; // 2027-01-01 21:06+08:00
    const summary = buildCollabServerQuotaSummary([
      {
        agentType: 'codex-sdk',
        quotaLabel: '7d 33% 5d07h 1/6 09:49',
        quotaMeta: {
          primary: { usedPercent: 33, windowDurationMins: 10_080, resetsAt: 1_799_200_154 },
        },
        quotaUpdatedAt: 1_798_808_000_000,
      },
      {
        // Dormant sub-session re-synced with a newer timestamp holding a 42-day-old window
        agentType: 'codex-sdk',
        quotaLabel: '7d 100% 1d22h 11/20 21:54',
        quotaMeta: {
          primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: 1_795_182_855 },
        },
        quotaUpdatedAt: 1_798_808_394_268,
      },
      {
        // Expired Oct 1 Claude snapshot must disappear completely (never fall back to quotaLabel)
        agentType: 'claude-code-sdk',
        quotaLabel: '7d 99% 10/1 00:00',
        quotaMeta: {
          secondary: { usedPercent: 99, windowDurationMins: 10_080, resetsAt: 1_790_787_599 },
        },
        quotaUpdatedAt: 1_798_808_394_268,
      },
    ], nowMs);

    expect(summary.providers).toHaveLength(1);
    expect(summary.providers[0]).toMatchObject({
      agentType: 'codex-sdk',
      fiveHourUsedPercent: null,
      sevenDayUsedPercent: 33,
      sevenDayResetsAt: 1_799_200_154,
      updatedAt: 1_798_808_000_000,
    });
  });

  it('handles partial expiry, multi-group expiry, and expired window with non-window quotaUsageLabel', () => {
    const nowSec = 1_800_000_000;
    const nowMs = nowSec * 1000;
    const summary = buildCollabServerQuotaSummary([
      {
        agentType: 'claude-code-sdk',
        quotaLabel: '5h 80% 0m · 7d 20% 3d00h',
        quotaMeta: {
          primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: nowSec }, // exact boundary -> expired
          secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: nowSec + 1 }, // strictly future -> active
        },
        quotaUpdatedAt: nowMs - 1_000,
      },
      {
        agentType: 'agy-sdk',
        quotaLabel: 'Gemini 5h 5% · 7d 10% | Claude/GPT 5h 90% · 7d 95%',
        quotaMeta: {
          groups: [
            {
              id: PROVIDER_QUOTA_GROUP_ID.GEMINI,
              label: PROVIDER_QUOTA_GROUP_LABEL.GEMINI,
              primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: nowSec + 3600 },
              secondary: { usedPercent: 10, windowDurationMins: 10_080, resetsAt: nowSec + 86_400 },
            },
            {
              id: PROVIDER_QUOTA_GROUP_ID.CLAUDE_GPT,
              label: PROVIDER_QUOTA_GROUP_LABEL.CLAUDE_GPT,
              primary: { usedPercent: 90, windowDurationMins: 300, resetsAt: nowSec - 10 },
              secondary: { usedPercent: 95, windowDurationMins: 10_080, resetsAt: nowSec - 10 },
            },
          ],
        },
        quotaUpdatedAt: nowMs,
      },
      {
        agentType: 'codex-sdk',
        quotaLabel: '7d 100% expired',
        quotaUsageLabel: '4/5 resets',
        quotaMeta: {
          primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: nowSec - 500 },
        },
        quotaUpdatedAt: nowMs,
      },
    ], nowMs);

    expect(summary.providers).toEqual([
      expect.objectContaining({
        agentType: 'agy-sdk',
        groupId: PROVIDER_QUOTA_GROUP_ID.GEMINI,
        fiveHourUsedPercent: 5,
        sevenDayUsedPercent: 10,
      }),
      expect.objectContaining({
        agentType: 'claude-code-sdk',
        fiveHourUsedPercent: null,
        sevenDayUsedPercent: 20,
        sevenDayResetsAt: nowSec + 1,
      }),
      expect.objectContaining({
        agentType: 'codex-sdk',
        quotaLabel: null,
        quotaUsageLabel: '4/5 resets',
        fiveHourUsedPercent: null,
        sevenDayUsedPercent: null,
        sevenDayResetsAt: null,
      }),
    ]);
    const claudeEntry = summary.providers.find((p) => p.agentType === 'claude-code-sdk');
    expect(claudeEntry?.fiveHourResetsAt).toBeUndefined();
    expect(claudeEntry?.quotaLabel).not.toContain('5h');
    expect(claudeEntry?.quotaLabel).toContain('7d 20%');
    const agyEntry = summary.providers.find((p) => p.agentType === 'agy-sdk');
    expect(agyEntry?.quotaLabel).not.toContain('Claude/GPT');
  });

  it('prefers strictly newer cycles (> 900s) over older cycles regardless of rankTs, while keeping rankTs within same-cycle jitter', () => {
    const nowSec = 1_800_000_000;
    const nowMs = nowSec * 1000;
    const summary = buildCollabServerQuotaSummary([
      // 7d: newer cycle (T + 7d) with older rankTs MUST win over older active cycle (T) with newer rankTs
      {
        agentType: 'codex-sdk',
        quotaLabel: '7d 12%',
        quotaMeta: {
          primary: { usedPercent: 12, windowDurationMins: 10_080, resetsAt: nowSec + 8 * 86_400 },
        },
        quotaUpdatedAt: nowMs - 10_000,
      },
      {
        agentType: 'codex-sdk',
        quotaLabel: '7d 98%',
        quotaMeta: {
          primary: { usedPercent: 98, windowDurationMins: 10_080, resetsAt: nowSec + 86_400 },
        },
        quotaUpdatedAt: nowMs,
      },
      // Same 7d cycle jitter (10s apart, <= 900s): higher quotaUpdatedAt MUST win even if resetsAt is 10s smaller
      {
        agentType: 'claude-code-sdk',
        quotaLabel: '7d 25%',
        quotaMeta: {
          secondary: { usedPercent: 25, windowDurationMins: 10_080, resetsAt: nowSec + 5 * 86_400 + 10 },
        },
        quotaUpdatedAt: nowMs - 5_000,
      },
      {
        agentType: 'claude-code-sdk',
        quotaLabel: '7d 29%',
        quotaMeta: {
          secondary: { usedPercent: 29, windowDurationMins: 10_080, resetsAt: nowSec + 5 * 86_400 },
        },
        quotaUpdatedAt: nowMs,
      },
      // Structured window beats label-only observation even with lower rankTs
      {
        agentType: 'grok-sdk',
        quotaLabel: 'stale raw label',
        quotaMeta: null,
        quotaUpdatedAt: nowMs,
      },
      {
        agentType: 'grok-sdk',
        quotaLabel: '5h 17%',
        quotaMeta: {
          primary: { usedPercent: 17, windowDurationMins: 300, resetsAt: nowSec + 3600 },
        },
        quotaUpdatedAt: nowMs - 20_000,
      },
      // 5h-only cycle separation (> 900s) prefers newer cycle
      {
        agentType: 'muse-code-sdk',
        quotaLabel: '5h 5%',
        quotaMeta: {
          primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: nowSec + 10_000 },
        },
        quotaUpdatedAt: nowMs - 10_000,
      },
      {
        agentType: 'muse-code-sdk',
        quotaLabel: '5h 88%',
        quotaMeta: {
          primary: { usedPercent: 88, windowDurationMins: 300, resetsAt: nowSec + 3_000 },
        },
        quotaUpdatedAt: nowMs,
      },
    ], nowMs);

    const byAgent = new Map(summary.providers.map((p) => [p.agentType, p]));
    expect(byAgent.get('codex-sdk')?.sevenDayUsedPercent).toBe(12);
    expect(byAgent.get('claude-code-sdk')?.sevenDayUsedPercent).toBe(29);
    expect(byAgent.get('grok-sdk')?.fiveHourUsedPercent).toBe(17);
    expect(byAgent.get('muse-code-sdk')?.fiveHourUsedPercent).toBe(5);
  });
});
