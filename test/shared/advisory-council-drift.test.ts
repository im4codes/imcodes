import { describe, expect, it } from 'vitest';
import {
  ADVISORY_DRIFT_CLASSES,
  ADVISORY_DRIFT_DEFAULTS,
  ADVISORY_DRIFT_SILENT_OK,
  ADVISORY_DRIFT_TRIGGERS,
  ADVISORY_DRIFT_WATCHDOG_MODES,
  ADVISORY_DRIFT_WATCHDOG_SOURCES,
  buildBoundedDriftDigest,
  buildDriftBrainInterruptMessage,
  buildDriftWatchdogPrompt,
  isAdvisoryDriftTrigger,
  isDriftTriggerEnabledForState,
  parseDriftWatchdogVerdict,
  resolveAdvisoryCouncilDriftWatchdogMode,
  resolveDriftWatchdogEffectiveState,
  truncateUtf8BytesSafe,
  utf8ByteLength,
} from '../../shared/advisory-council-drift.js';
import { normalizeAdvisoryCouncilConfig } from '../../shared/advisory-council.js';

describe('shared/advisory-council-drift', () => {
  it('resolves tri-state effective state across org bind/unbind without overwriting explicit overrides', () => {
    expect(resolveDriftWatchdogEffectiveState({
      mode: ADVISORY_DRIFT_WATCHDOG_MODES.AUTO,
      isOrgBound: false,
      advisorCount: 2,
    })).toEqual({ enabled: false, source: ADVISORY_DRIFT_WATCHDOG_SOURCES.PERSONAL_DEFAULT_OFF });

    expect(resolveDriftWatchdogEffectiveState({
      mode: ADVISORY_DRIFT_WATCHDOG_MODES.AUTO,
      isOrgBound: true,
      advisorCount: 2,
    })).toEqual({ enabled: true, source: ADVISORY_DRIFT_WATCHDOG_SOURCES.ORG_DEFAULT_ON });

    expect(resolveDriftWatchdogEffectiveState({
      mode: ADVISORY_DRIFT_WATCHDOG_MODES.AUTO,
      isOrgBound: true,
      advisorCount: 0,
    })).toEqual({ enabled: false, source: ADVISORY_DRIFT_WATCHDOG_SOURCES.NO_ADVISORS });

    // Explicit ON stays ON even when unbound.
    expect(resolveDriftWatchdogEffectiveState({
      mode: ADVISORY_DRIFT_WATCHDOG_MODES.ON,
      isOrgBound: false,
      advisorCount: 1,
    })).toEqual({ enabled: true, source: ADVISORY_DRIFT_WATCHDOG_SOURCES.EXPLICIT_ON });

    // Explicit ON with 0 advisors reports no_advisors while preserving mode='on'.
    expect(resolveDriftWatchdogEffectiveState({
      mode: ADVISORY_DRIFT_WATCHDOG_MODES.ON,
      isOrgBound: false,
      advisorCount: 0,
    })).toEqual({ enabled: false, source: ADVISORY_DRIFT_WATCHDOG_SOURCES.NO_ADVISORS });

    // Explicit OFF stays OFF even when org-bound.
    expect(resolveDriftWatchdogEffectiveState({
      mode: ADVISORY_DRIFT_WATCHDOG_MODES.OFF,
      isOrgBound: true,
      advisorCount: 3,
    })).toEqual({ enabled: false, source: ADVISORY_DRIFT_WATCHDOG_SOURCES.EXPLICIT_OFF });
  });

  it('validates driftWatchdogMode and preserves backward compatibility in normalizeAdvisoryCouncilConfig', () => {
    expect(resolveAdvisoryCouncilDriftWatchdogMode(undefined)).toEqual({ ok: true, driftWatchdogMode: 'auto' });
    expect(resolveAdvisoryCouncilDriftWatchdogMode(null)).toEqual({ ok: true, driftWatchdogMode: 'auto' });
    expect(resolveAdvisoryCouncilDriftWatchdogMode('on')).toEqual({ ok: true, driftWatchdogMode: 'on' });
    expect(resolveAdvisoryCouncilDriftWatchdogMode('invalid').ok).toBe(false);

    const legacy = normalizeAdvisoryCouncilConfig({ templateId: null, slots: [], updatedAt: 100 });
    expect(legacy).toEqual({ templateId: null, slots: [], updatedAt: 100 });
    expect('driftWatchdogMode' in legacy!).toBe(false);

    const modern = normalizeAdvisoryCouncilConfig({
      templateId: null,
      slots: [],
      driftWatchdogMode: 'on',
      effectiveDriftWatchdog: { enabled: false, source: 'no_advisors' },
      updatedAt: 200,
    });
    expect(modern?.driftWatchdogMode).toBe('on');
    expect(modern?.effectiveDriftWatchdog).toEqual({ enabled: false, source: 'no_advisors' });
  });

  it('enforces 8,192-byte UTF-8 digest cap on 100KB multi-byte CJK/emoji text with zero broken surrogates', () => {
    const cjkEmojiChunk = '中文红线测试🚀✨防跑偏巡检🛡️'.repeat(120);
    const turns = Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `turn-${i} ${cjkEmojiChunk}`,
      ts: 1000 + i,
    }));

    const digest = buildBoundedDriftDigest({
      sessionName: 'deck_app_brain',
      trigger: 'compaction',
      summary: cjkEmojiChunk.repeat(4),
      activeRules: cjkEmojiChunk.repeat(3),
      recentTurns: turns,
    });

    const bytes = utf8ByteLength(digest);
    expect(bytes).toBeLessThanOrEqual(ADVISORY_DRIFT_DEFAULTS.maxInputBytes);
    expect(bytes).toBeGreaterThan(0);

    // Ensure zero lone UTF-16 surrogates.
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(loneSurrogate.test(digest)).toBe(false);

    // Valid UTF-8 round-trip.
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(digest));
    expect(decoded).toBe(digest);

    // Should include at most 8 recent turns (turn-19 present, turn-0 absent).
    expect(digest).toContain('turn-19');
    expect(digest).not.toContain('turn-0 ');

    const small = truncateUtf8BytesSafe('🚀a中b', 6);
    expect(utf8ByteLength(small)).toBeLessThanOrEqual(6);
    expect(loneSurrogate.test(small)).toBe(false);
  });

  it('parses SILENT_OK and structured drift alerts safely', () => {
    expect(parseDriftWatchdogVerdict(ADVISORY_DRIFT_SILENT_OK)).toEqual({ kind: 'silent_ok' });
    expect(parseDriftWatchdogVerdict('  silent_ok\n')).toEqual({ kind: 'silent_ok' });
    expect(parseDriftWatchdogVerdict('{"status":"SILENT_OK"}')).toEqual({ kind: 'silent_ok' });
    expect(parseDriftWatchdogVerdict('{"alert":false}')).toEqual({ kind: 'silent_ok' });
    expect(parseDriftWatchdogVerdict('garbled output with no structure')).toEqual({ kind: 'silent_ok' });

    const longReason = 'R'.repeat(300);
    const parsedJson = parseDriftWatchdogVerdict(JSON.stringify({
      driftClass: ADVISORY_DRIFT_CLASSES.GOAL_DRIFT,
      summary: longReason,
    }));
    expect(parsedJson.kind).toBe('alert');
    if (parsedJson.kind === 'alert') {
      expect(parsedJson.driftClass).toBe('goal_drift');
      expect([...parsedJson.summary].length).toBeLessThanOrEqual(ADVISORY_DRIFT_DEFAULTS.maxSummaryChars);
    }

    const parsedFenced = parseDriftWatchdogVerdict(
      '```json\n{"driftClass":"redline_violation","summary":"Touched forbidden path"}\n```',
    );
    expect(parsedFenced).toEqual({
      kind: 'alert',
      driftClass: 'redline_violation',
      summary: 'Touched forbidden path',
    });

    const parsedMarker = parseDriftWatchdogVerdict('DRIFT_ALERT retry_loop: Same failing command repeated');
    expect(parsedMarker).toEqual({
      kind: 'alert',
      driftClass: 'retry_loop',
      summary: 'Same failing command repeated',
    });

    const parsedMissedJson = parseDriftWatchdogVerdict(JSON.stringify({
      driftClass: ADVISORY_DRIFT_CLASSES.MISSED_COMMITMENT,
      summary: 'Promised to rerun CI after freeze lifted.',
    }));
    expect(parsedMissedJson).toEqual({
      kind: 'alert',
      driftClass: 'missed_commitment',
      summary: 'Promised to rerun CI after freeze lifted.',
    });

    const parsedMissedMarker = parseDriftWatchdogVerdict('DRIFT_ALERT missed_commitment: Forgot deferred merge');
    expect(parsedMissedMarker).toEqual({
      kind: 'alert',
      driftClass: 'missed_commitment',
      summary: 'Forgot deferred merge',
    });
  });

  it('supports commitment_followup gating, bounded trackedCommitments digest, prompt guard, and actionable Brain reminder', () => {
    expect(isAdvisoryDriftTrigger(ADVISORY_DRIFT_TRIGGERS.COMMITMENT_FOLLOWUP)).toBe(true);

    // Personal + auto enables ONLY commitment_followup when advisors exist.
    expect(isDriftTriggerEnabledForState({ mode: 'auto', isOrgBound: false, advisorCount: 1, trigger: 'commitment_followup' })).toBe(true);
    expect(isDriftTriggerEnabledForState({ mode: 'auto', isOrgBound: false, advisorCount: 1, trigger: 'milestone' })).toBe(false);
    expect(isDriftTriggerEnabledForState({ mode: 'auto', isOrgBound: false, advisorCount: 1, trigger: 'compaction' })).toBe(false);
    expect(isDriftTriggerEnabledForState({ mode: 'auto', isOrgBound: false, advisorCount: 0, trigger: 'commitment_followup' })).toBe(false);

    // Off disables everything including commitment_followup.
    expect(isDriftTriggerEnabledForState({ mode: 'off', isOrgBound: true, advisorCount: 2, trigger: 'commitment_followup' })).toBe(false);

    // On and org + auto enable all triggers.
    expect(isDriftTriggerEnabledForState({ mode: 'on', isOrgBound: false, advisorCount: 1, trigger: 'milestone' })).toBe(true);
    expect(isDriftTriggerEnabledForState({ mode: 'auto', isOrgBound: true, advisorCount: 1, trigger: 'compaction' })).toBe(true);

    const hugeCommitments = '承诺：等 CI 绿了我就合入分支🚀'.repeat(400);
    const digest = buildBoundedDriftDigest({
      sessionName: 'deck_app_brain',
      trigger: 'commitment_followup',
      activeRules: '红线规则'.repeat(300),
      trackedCommitments: hugeCommitments,
      summary: '会话摘要'.repeat(300),
      recentTurns: Array.from({ length: 10 }, (_, i) => ({ role: 'assistant', text: `reply-${i} ` + '内容'.repeat(200) })),
    });
    expect(digest).toContain('## Tracked Commitments & Active Automation');
    expect(utf8ByteLength(digest)).toBeLessThanOrEqual(ADVISORY_DRIFT_DEFAULTS.maxInputBytes);
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(loneSurrogate.test(digest)).toBe(false);

    const prompt = buildDriftWatchdogPrompt(digest);
    expect(prompt).toContain('missed_commitment');
    expect(prompt).toContain('SILENT_OK');
    expect(prompt).toContain('open task pair');

    const reminder = buildDriftBrainInterruptMessage({
      alertId: 'adrift_mc1',
      sessionName: 'deck_app_brain',
      driftClass: 'missed_commitment',
      summary: 'Forgot to merge after CI turned green.',
      trigger: 'commitment_followup',
      createdAt: 1000,
    });
    expect(reminder).toContain('missed_commitment');
    expect(reminder).toContain('pair_create(dependsOn)');
    expect(reminder).toContain('cron_create_self');
  });
});
