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

    const summary = buildCollabServerQuotaSummary(observations);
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
    ]);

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
});
