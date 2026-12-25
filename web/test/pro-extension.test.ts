/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildLiveActivityProjection } from '../../shared/live-activity.js';
import {
  applyProEntitlementEvent,
  buildLiveOverviewFingerprint,
  buildNativeProActiveItems,
  checkCanAddCustomServer,
  dismissNativeProResolvedAsk,
  getCachedNativeProLiveOverview,
  getCachedNativeProTaskSummary,
  getNativeProLiveActivityPreferences,
  getNativeProLiveActivityPushTokens,
  getNativeProStatus,
  hasNativeProPlugin,
  isNativeProLiveOverviewSupported,
  isNativeProTaskSummarySupported,
  isNativeProUnlocked,
  MAX_NATIVE_PRO_ACTIVE_ITEMS,
  noteNativeProLiveActivityPreferenceConfirmed,
  openNativeProPaywall,
  openNativeProSettings,
  openNativeProTrialGuide,
  polishTranscriptViaNativePro,
  prewarmNativeProTaskSummary,
  PRO_ENTITLEMENT_CHANGED_EVENT,
  readSyncedCustomServersFromNativePro,
  resetNativeProLiveActivitySyncForTesting,
  resetNativeProTaskSummaryCacheForTesting,
  resolveAppPreferredLiveActivityLocale,
  resolveProSessionLabelTarget,
  resolveProUnlockedFromPayload,
  setNativeProLiveActivityPreferences,
  subscribeNativeProEvents,
  subscribeNativeProLiveActivityToken,
  subscribeNativeProTaskSummaryCache,
  summarizeLiveOverviewViaNativePro,
  summarizeTaskSummaryViaNativePro,
  syncNativeProPreferredLocale,
  syncCustomServersToNativePro,
  triggerNativeProHapticSignature,
  updateNativeProLiveActivity,
  type NativeProPluginContract,
} from '../src/pro-extension.js';

describe('pro-extension thin Capacitor bridge', () => {
  beforeEach(() => {
    resetNativeProLiveActivitySyncForTesting();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    resetNativeProLiveActivitySyncForTesting();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('fails open and executes zero-cost no-ops when Capacitor.Plugins.ImcodesPro is absent', async () => {
    expect(hasNativeProPlugin()).toBe(false);
    expect(await checkCanAddCustomServer(5)).toEqual({ allowed: true });
    expect(await openNativeProPaywall('server_limit')).toEqual({});
    expect(await openNativeProTrialGuide('en')).toEqual({});
    expect(await getNativeProStatus()).toEqual({ unlocked: false, isTrialEligible: false, verified: false });
    expect(await summarizeLiveOverviewViaNativePro([{ label: 'Main', state: 'running' }], 'en')).toEqual({
      summary: '',
      summarized: false,
    });
    expect(await openNativeProSettings()).toBe(false);
    expect(await readSyncedCustomServersFromNativePro()).toEqual([]);
    expect(await polishTranscriptViaNativePro('raw voice input')).toBe('raw voice input');
    expect(await getNativeProLiveActivityPushTokens()).toBeNull();
    const disposeLa = subscribeNativeProLiveActivityToken(vi.fn());
    expect(() => disposeLa()).not.toThrow();
    await expect(syncCustomServersToNativePro(['https://s1.example.com'])).resolves.toBeUndefined();
    await expect(updateNativeProLiveActivity({ runningCount: 1, waitingCount: 0, updatedAt: 1 })).resolves.toBeUndefined();
    await expect(triggerNativeProHapticSignature('success')).resolves.toBeUndefined();

    const dispose = subscribeNativeProEvents(vi.fn());
    expect(() => dispose()).not.toThrow();
  });

  it('stays disabled when isNativePlatform() returns false even if Plugins contains ImcodesPro', async () => {
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => false,
      Plugins: {
        ImcodesPro: {
          canAddCustomServer: vi.fn(async () => ({ allowed: false })),
        },
      },
    });
    expect(hasNativeProPlugin()).toBe(false);
    expect(await checkCanAddCustomServer(1)).toEqual({ allowed: true });
  });

  it('stays disabled on web/desktop when isNativePlatform is absent even if Plugins contains ImcodesPro', async () => {
    const canAddCustomServer = vi.fn(async () => ({ allowed: false }));
    vi.stubGlobal('Capacitor', {
      Plugins: {
        ImcodesPro: {
          canAddCustomServer,
        },
      },
    });
    expect(hasNativeProPlugin()).toBe(false);
    expect(await checkCanAddCustomServer(1)).toEqual({ allowed: true });
    expect(canAddCustomServer).not.toHaveBeenCalled();
  });

  it('forwards plugin calls, validates URLs, bounds polish timeout to 1500ms, and fails open on errors', async () => {
    const handlers = new Map<string, (payload: Record<string, unknown>) => void>();
    const removeSpy = vi.fn(async () => undefined);
    const mockPlugin: Required<NativeProPluginContract> = {
      canAddCustomServer: vi.fn(async ({ count }) => ({ allowed: count < 1, reason: count >= 1 ? 'server_limit' : undefined })),
      getProStatus: vi.fn(async () => ({ unlocked: false, isTrialEligible: true, trialPeriodLabel: '14 days', verified: true })),
      openPaywall: vi.fn(async () => ({ unlocked: true })),
      openTrialGuide: vi.fn(async () => ({ unlocked: false, dismissed: true })),
      openSettings: vi.fn(async () => ({ opened: true })),
      syncCustomServers: vi.fn(async () => undefined),
      getSyncedCustomServers: vi.fn(async () => ({
        urls: [
          'https://a.example.com/',
          'http://insecure.example.com',
          'http://localhost:8080/',
          'https://a.example.com',
          'javascript:alert(1)',
        ],
      })),
      polishTranscript: vi.fn(async ({ text }) => ({ text: `${text} (polished)`, polished: true })),
      summarizeTaskSummary: vi.fn(async ({ rawText }) => ({ summary: `AI: ${rawText}`, summarized: true })),
      summarizeLiveOverview: vi.fn(async ({ items }) => ({ summary: `Overview (${items.length})`, summarized: true })),
      updateLiveActivity: vi.fn(async () => undefined),
      getLiveActivityPreferences: vi.fn(async () => ({ mainSessionsOnly: false })),
      setLiveActivityPreferences: vi.fn(async () => undefined),
      getLiveActivityPushTokens: vi.fn(async () => ({
        updateToken: '  abcd'.padEnd(66, '0'),
        pushToStartToken: '1234'.padEnd(64, 'f'),
        bundleId: 'com.im.codes',
      })),
      triggerHapticSignature: vi.fn(async () => undefined),
      addListener: vi.fn(async (eventName, fn) => {
        handlers.set(eventName, fn);
        return { remove: removeSpy };
      }),
    };

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: mockPlugin },
    });

    expect(hasNativeProPlugin()).toBe(true);
    expect(await checkCanAddCustomServer(0)).toEqual({ allowed: true });
    expect(await checkCanAddCustomServer(1)).toEqual({ allowed: false, reason: 'server_limit' });
    expect(await openNativeProPaywall('server_limit')).toEqual({ unlocked: true });
    expect(await openNativeProSettings()).toBe(true);

    await syncCustomServersToNativePro([
      'https://b.example.com/',
      'http://bad.example.com',
      'https://b.example.com',
    ]);
    expect(mockPlugin.syncCustomServers).toHaveBeenCalledWith({ urls: ['https://b.example.com'] });

    expect(await readSyncedCustomServersFromNativePro()).toEqual([
      'https://a.example.com',
      'http://localhost:8080',
    ]);

    expect(
      await polishTranscriptViaNativePro('fix bug', { language: 'en', project: 'p1', hotwords: ['IMCodes'] }),
    ).toBe('fix bug (polished)');
    expect(mockPlugin.polishTranscript).toHaveBeenCalledWith({
      text: 'fix bug',
      language: 'en',
      project: 'p1',
      hotwords: ['IMCodes'],
    });

    await updateNativeProLiveActivity({
      runningCount: 2,
      waitingCount: 1,
      activeLabel: 'Brain',
      urgentPrompt: 'Approve?',
      updatedAt: 123,
    });
    expect(mockPlugin.updateLiveActivity).toHaveBeenCalledWith({
      runningCount: 2,
      waitingCount: 1,
      activeLabel: 'Brain',
      urgentPrompt: 'Approve?',
      updatedAt: 123,
    });

    await updateNativeProLiveActivity({
      runningCount: 2,
      totalCount: 5,
      waitingCount: 1,
      activeLabel: 'Brain',
      urgentPrompt: 'Approve?',
      locale: 'zh-CN',
      updatedAt: 456,
    });
    expect(mockPlugin.updateLiveActivity).toHaveBeenCalledWith({
      runningCount: 2,
      totalCount: 5,
      waitingCount: 1,
      activeLabel: 'Brain',
      urgentPrompt: 'Approve?',
      locale: 'zh-CN',
      updatedAt: 456,
    });

    await updateNativeProLiveActivity({
      runningCount: 8,
      totalCount: 9,
      waitingCount: 1,
      featuredIndex: 3,
      activeItems: [
        { label: 'W1', badge: 'cx', colorHex: '#d97706', state: 'waiting' },
        { label: 'R1', badge: 'cc', colorHex: '#7c3aed', state: 'running' },
        { label: 'R2', badge: 'ag', colorHex: '#2563eb', state: 'running' },
        { label: 'R3', badge: 'sh', colorHex: '#475569', state: 'running' },
        { label: 'R4', badge: 'cc', colorHex: '#7c3aed', state: 'running' },
        { label: 'R5', badge: 'cx', colorHex: '#d97706', state: 'running' },
        { label: 'R6', badge: 'ag', colorHex: '#2563eb', state: 'running' },
        { label: 'R7', badge: 'sh', colorHex: '#475569', state: 'running' },
        { label: 'R8-overflow', badge: 'mu', colorHex: '#0081fb', state: 'running' },
      ],
      updatedAt: 789,
    });
    expect(mockPlugin.updateLiveActivity).toHaveBeenLastCalledWith({
      runningCount: 8,
      totalCount: 9,
      waitingCount: 1,
      featuredIndex: 3,
      activeItems: [
        { label: 'W1', badge: 'cx', colorHex: '#d97706', state: 'waiting' },
        { label: 'R1', badge: 'cc', colorHex: '#7c3aed', state: 'running' },
        { label: 'R2', badge: 'ag', colorHex: '#2563eb', state: 'running' },
        { label: 'R3', badge: 'sh', colorHex: '#475569', state: 'running' },
        { label: 'R4', badge: 'cc', colorHex: '#7c3aed', state: 'running' },
        { label: 'R5', badge: 'cx', colorHex: '#d97706', state: 'running' },
        { label: 'R6', badge: 'ag', colorHex: '#2563eb', state: 'running' },
        { label: 'R7', badge: 'sh', colorHex: '#475569', state: 'running' },
      ],
      updatedAt: 789,
    });

    await triggerNativeProHapticSignature('warning');
    expect(mockPlugin.triggerHapticSignature).toHaveBeenCalledWith({ kind: 'warning' });

    expect(await getNativeProLiveActivityPreferences()).toEqual({ mainSessionsOnly: false });
    await setNativeProLiveActivityPreferences(true);
    expect(mockPlugin.setLiveActivityPreferences).toHaveBeenCalledWith({ mainSessionsOnly: true });

    const received: unknown[] = [];
    const dispose = subscribeNativeProEvents((evt) => received.push(evt));
    await vi.waitFor(() => expect(handlers.size).toBe(5));
    handlers.get('proOpenSession')?.({ serverId: 'srv-1', sessionName: 'deck_app_brain' });
    handlers.get('proOpenVoice')?.({ sessionName: 'deck_app_brain' });
    handlers.get('proEntitlementChanged')?.({ active: true });
    handlers.get('proOpenTask')?.({ taskId: 'tsk_1', serverId: 'srv-1' });
    handlers.get('liveActivityPreferencesChanged')?.({ mainSessionsOnly: false });
    expect(received).toEqual([
      { event: 'proOpenSession', payload: { serverId: 'srv-1', sessionName: 'deck_app_brain' } },
      { event: 'proOpenVoice', payload: { sessionName: 'deck_app_brain' } },
      { event: 'proEntitlementChanged', payload: { active: true } },
      { event: 'proOpenTask', payload: { taskId: 'tsk_1', serverId: 'srv-1' } },
      { event: 'liveActivityPreferencesChanged', payload: { mainSessionsOnly: false } },
    ]);
    dispose();
    expect(removeSpy).toHaveBeenCalledTimes(5);

    // Timeout and rejection fallback for transcript polish
    vi.useFakeTimers();
    vi.mocked(mockPlugin.polishTranscript).mockImplementationOnce(
      () => new Promise(() => { /* never resolves */ }),
    );
    const pendingPolish = polishTranscriptViaNativePro('keep raw text');
    await vi.advanceTimersByTimeAsync(1500);
    await expect(pendingPolish).resolves.toBe('keep raw text');

    vi.useRealTimers();
    vi.mocked(mockPlugin.polishTranscript).mockRejectedValueOnce(new Error('boom'));
    expect(await polishTranscriptViaNativePro('fallback on err')).toBe('fallback on err');
    vi.mocked(mockPlugin.polishTranscript).mockResolvedValueOnce({ text: '   ', polished: false });
    expect(await polishTranscriptViaNativePro('fallback on blank')).toBe('fallback on blank');
    vi.mocked(mockPlugin.canAddCustomServer).mockRejectedValueOnce(new Error('bridge error'));
    expect(await checkCanAddCustomServer(99)).toEqual({ allowed: true });
  });

  it('derives up to 8 activeItems prioritizing waiting over running main and sub-sessions with agent badges', () => {
    expect(MAX_NATIVE_PRO_ACTIVE_ITEMS).toBe(8);
    expect(
      buildNativeProActiveItems({
        visibleMainSessions: [{ name: 'deck_m1', project: 'Alpha', agentType: 'claude-code-sdk' }],
        subSessions: [{ sessionName: 'deck_sub_1', label: 'Sub1', type: 'codex-sdk' }],
        runningMain: [],
        runningSubs: [],
        pendingQuestions: [],
      }),
    ).toEqual([]);

    const items = buildNativeProActiveItems({
      visibleMainSessions: [
        { name: 'deck_m1', label: 'Main Brain', project: 'Alpha', agentType: 'claude-code-sdk' },
        { name: 'deck_m2', project: 'Worker 2', agentType: 'agy-sdk' },
      ],
      subSessions: [
        { sessionName: 'deck_sub_1', label: 'Codex Sub', type: 'codex-sdk' },
        { sessionName: 'deck_sub_2', label: 'Shell Sub', type: 'shell' },
        { sessionName: 'deck_sub_3', label: 'Unknown Sub', type: 'custom-unknown' },
      ],
      runningMain: [
        { name: 'deck_m1', label: 'Main Brain', project: 'Alpha', agentType: 'claude-code-sdk' },
        { name: 'deck_m2', project: 'Worker 2', agentType: 'agy-sdk' },
      ],
      runningSubs: [
        { sessionName: 'deck_sub_1', label: 'Codex Sub', type: 'codex-sdk' },
        { sessionName: 'deck_sub_2', label: 'Shell Sub', type: 'shell' },
        { sessionName: 'deck_sub_3', label: 'Unknown Sub', type: 'custom-unknown' },
      ],
      pendingQuestions: [
        { sessionName: 'deck_sub_1' }, // waiting AND running -> appears once first as waiting
        { sessionName: 'deck_orphan_q', questions: [{ header: 'Deploy Check' }] },
      ],
    }, { includeSubSessions: true });

    expect(items).toEqual([
      { label: 'Codex Sub', badge: 'cx', colorHex: '#d97706', state: 'waiting', sessionName: 'deck_sub_1' },
      { label: 'Deploy Check', state: 'waiting', sessionName: 'deck_orphan_q' },
      { label: 'Main Brain', badge: 'cc', colorHex: '#7c3aed', state: 'running', sessionName: 'deck_m1' },
      { label: 'Worker 2', badge: 'ag', colorHex: '#2563eb', state: 'running', sessionName: 'deck_m2' },
      { label: 'Shell Sub', badge: 'sh', colorHex: '#475569', state: 'running', sessionName: 'deck_sub_2' },
      { label: 'Unknown Sub', state: 'running', sessionName: 'deck_sub_3' },
    ]);
    expect(items).toHaveLength(6);

    const tenRunning = buildNativeProActiveItems({
      visibleMainSessions: Array.from({ length: 10 }, (_, idx) => ({
        name: `deck_m_${idx}`,
        label: `Main ${idx + 1}`,
        agentType: 'claude-code-sdk',
      })),
      subSessions: [],
      runningMain: Array.from({ length: 10 }, (_, idx) => ({
        name: `deck_m_${idx}`,
        label: `Main ${idx + 1}`,
        agentType: 'claude-code-sdk',
      })),
      runningSubs: [],
      pendingQuestions: [{ sessionName: 'deck_m_9' }],
    });
    expect(tenRunning).toHaveLength(8);
    expect(tenRunning[0]).toMatchObject({ label: 'Main 10', state: 'waiting', sessionName: 'deck_m_9' });
  });

  it('merges non-terminal task-pair stages with abnormal priority, bounded detail, and startedAt sanitization', async () => {
    const longAuditDetail = '  Auditor rejected edge case  '.repeat(20);
    expect(longAuditDetail.length).toBeGreaterThan(500);

    const items = buildNativeProActiveItems({
      visibleMainSessions: [
        { name: 'deck_m1', label: 'Main Brain', project: 'Alpha', agentType: 'claude-code-sdk' },
      ],
      subSessions: [],
      runningMain: [
        { name: 'deck_m1', label: 'Main Brain', project: 'Alpha', agentType: 'claude-code-sdk' },
      ],
      runningSubs: [],
      pendingQuestions: [],
      activeTasks: [
        {
          taskId: 'tsk_done',
          title: 'Completed task',
          status: 'done',
          isTerminal: true,
          startedAt: 1_700_000_000_000,
        },
        {
          taskId: 'tsk_work',
          title: 'Working implementation',
          status: 'working',
          round: 1,
          liveSummary: 'Editing bridge',
          startedAt: 1_700_000_100_000,
          executorModel: 'claude-sonnet-4',
        },
        {
          taskId: 'tsk_audit',
          title: 'Audit verification',
          status: 'in_audit',
          round: 2,
          liveSummary: 'Checking boundaries',
          startedAt: 1_700_000_200_000,
          auditorModel: 'gpt-5-codex',
        },
        {
          taskId: 'tsk_rework',
          title: 'Rework edge case',
          status: 'rework',
          round: 3,
          lastAudit: { summary: longAuditDetail },
          createdAt: 1_700_000_300_000,
          executorModel: 'gemini-2.5-pro',
        },
        {
          taskId: 'tsk_blocked',
          title: 'Blocked decision',
          status: 'needs_input',
          round: 1,
          liveSummary: 'Needs API scope',
          startedAt: Number.NaN,
          brainSession: 'deck_m1',
        },
      ],
    });

    // Internal needs_input task pair stays running/working (never escalates as user waiting/abnormal).
    expect(items).toHaveLength(5);
    expect(items).toEqual([
      {
        label: 'Rework edge case',
        badge: 'ag',
        colorHex: '#2563eb',
        state: 'running',
        stage: 'rework',
        round: 3,
        startedAt: 1_700_000_300_000,
        detail: longAuditDetail.replace(/\s+/g, ' ').trim().slice(0, 120),
        isAbnormal: true,
        taskId: 'tsk_rework',
      },
      {
        label: 'Audit verification',
        badge: 'cx',
        colorHex: '#d97706',
        state: 'running',
        stage: 'auditing',
        round: 2,
        startedAt: 1_700_000_200_000,
        detail: 'Checking boundaries',
        taskId: 'tsk_audit',
      },
      {
        label: 'Working implementation',
        badge: 'cc',
        colorHex: '#7c3aed',
        state: 'running',
        stage: 'working',
        round: 1,
        startedAt: 1_700_000_100_000,
        detail: 'Editing bridge',
        taskId: 'tsk_work',
      },
      {
        label: 'Blocked decision',
        badge: 'cc',
        colorHex: '#7c3aed',
        state: 'running',
        stage: 'working',
        round: 1,
        detail: 'Needs API scope',
        taskId: 'tsk_blocked',
        sessionName: 'deck_m1',
      },
      {
        label: 'Main Brain',
        badge: 'cc',
        colorHex: '#7c3aed',
        state: 'running',
        detail: 'Blocked decision: Needs API scope',
        sessionName: 'deck_m1',
      },
    ]);
    expect(items[1]!.detail!.length).toBeLessThanOrEqual(120);

    const updateLiveActivity = vi.fn(async () => undefined);
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { updateLiveActivity } },
    });

    await updateNativeProLiveActivity({
      runningCount: 3,
      totalCount: 4,
      waitingCount: 1,
      completedCount: 5.7,
      activeItems: [
        {
          label: '  Long task title  ',
          state: 'running',
          stage: 'rework',
          round: 2,
          startedAt: -5,
          detail: '  repeated whitespace   '.repeat(30),
          isAbnormal: true,
          taskId: '  tsk_123  ',
          serverId: '  srv-1  ',
          sessionName: '  deck_m1  ',
        },
        {
          label: 'Invalid stage item',
          state: 'running',
          stage: 'bogus' as never,
          round: 0,
          startedAt: Number.NaN,
          detail: '   ',
          isAbnormal: false,
          taskId: '   ',
        },
      ],
      updatedAt: 999,
    });

    const sent = updateLiveActivity.mock.calls[0]![0] as {
      completedCount?: number;
      activeItems: Array<Record<string, unknown>>;
    };
    expect(sent.completedCount).toBe(5);
    expect(sent.activeItems).toEqual([
      {
        label: 'Long task title',
        state: 'running',
        stage: 'rework',
        round: 2,
        detail: 'repeated whitespace'.repeat(30).slice(0, 120).trimEnd()
          ? expect.any(String)
          : undefined,
        isAbnormal: true,
        taskId: 'tsk_123',
        serverId: 'srv-1',
        sessionName: 'deck_m1',
      },
      {
        label: 'Invalid stage item',
        state: 'running',
      },
    ]);
    expect((sent.activeItems[0]!.detail as string).length).toBeLessThanOrEqual(120);

    // Negative / NaN / Infinity completedCount inputs are stripped safely rather than coerced to 0
    await updateNativeProLiveActivity({
      runningCount: 1,
      waitingCount: 0,
      completedCount: -2,
      updatedAt: 1000,
    });
    expect('completedCount' in (updateLiveActivity.mock.calls[1]![0] as Record<string, unknown>)).toBe(false);

    await updateNativeProLiveActivity({
      runningCount: 1,
      waitingCount: 0,
      completedCount: Number.NaN,
      updatedAt: 1001,
    });
    expect('completedCount' in (updateLiveActivity.mock.calls[2]![0] as Record<string, unknown>)).toBe(false);
  });

  it('escalates blocked/needs_input flagged rework to priority 1, marks mixed pending questions abnormal, and scopes tasks/badges by serverId', () => {
    const mixedItems = buildNativeProActiveItems({
      selectedServerId: 'srv-1',
      visibleMainSessions: [
        { name: 'deck_app_brain', label: 'Alpha Brain', project: 'Alpha', agentType: 'claude-code-sdk' },
      ],
      subSessions: [
        { sessionName: 'deck_sub_exec', label: 'Exec', type: 'codex-sdk' },
      ],
      runningMain: [],
      runningSubs: [],
      globalBrains: [
        { serverId: 'srv-2', sessionName: 'deck_app_brain', agentType: 'codex-sdk' },
      ],
      pendingQuestions: [
        {
          sessionName: 'deck_sub_exec',
          questions: [{ header: 'Approve Migration', question: '  Confirm production DB rollout?  '.repeat(6) }],
        },
      ],
      activeTasks: [
        {
          serverId: 'srv-1',
          taskId: 'tsk_rework_normal',
          title: 'Normal rework task',
          status: 'rework',
          round: 2,
          executorModel: 'claude-sonnet-4',
          startedAt: 1_700_000_100_000,
        },
        {
          serverId: 'srv-1',
          taskId: 'tsk_rework_blocked',
          title: 'Blocked rework task',
          status: 'rework',
          flags: ['needs_input'],
          round: 3,
          liveSummary: 'Waiting on API key decision',
          startedAt: 1_700_000_200_000,
          brainSession: 'deck_app_brain',
        },
        {
          serverId: 'srv-1',
          taskId: 'tsk_working_audit',
          title: 'Background audit',
          status: 'in_audit',
          round: 1,
          auditorModel: 'gpt-5-codex',
          startedAt: 1_700_000_300_000,
        },
      ],
    }, { includeSubSessions: true });

    // Real pending question sorts ahead of rework; internal needs_input flag on rework stays rework (never waiting/blocked).
    expect(mixedItems).toEqual([
      {
        label: 'Exec',
        badge: 'cx',
        colorHex: '#d97706',
        state: 'waiting',
        stage: 'waiting',
        detail: 'Confirm production DB rollout? '.repeat(6).trim().slice(0, 120),
        isAbnormal: true,
        serverId: 'srv-1',
        sessionName: 'deck_sub_exec',
      },
      {
        label: 'Normal rework task',
        badge: 'cc',
        colorHex: '#7c3aed',
        state: 'running',
        stage: 'rework',
        round: 2,
        startedAt: 1_700_000_100_000,
        isAbnormal: true,
        taskId: 'tsk_rework_normal',
        serverId: 'srv-1',
      },
      {
        label: 'Blocked rework task',
        badge: 'cc',
        colorHex: '#7c3aed',
        state: 'running',
        stage: 'rework',
        round: 3,
        startedAt: 1_700_000_200_000,
        detail: 'Waiting on API key decision',
        isAbnormal: true,
        taskId: 'tsk_rework_blocked',
        serverId: 'srv-1',
        sessionName: 'deck_app_brain',
      },
      {
        label: 'Background audit',
        badge: 'cx',
        colorHex: '#d97706',
        state: 'running',
        stage: 'auditing',
        round: 1,
        startedAt: 1_700_000_300_000,
        taskId: 'tsk_working_audit',
        serverId: 'srv-1',
      },
    ]);
    expect(mixedItems[0]!.detail!.length).toBeLessThanOrEqual(120);

    // Server-scoped deduplication and badge lookup: identical taskId/title/brainSession on two servers
    // must keep both tasks and never apply srv-1 local session agentType ('cc') to srv-2/srv-3!
    const multiServerItems = buildNativeProActiveItems({
      selectedServerId: 'srv-1',
      visibleMainSessions: [
        { name: 'deck_app_brain', label: 'Alpha', project: 'Alpha', agentType: 'claude-code-sdk' },
      ],
      subSessions: [
        { sessionName: 'deck_auditor', label: 'Local Auditor', type: 'agy-sdk' },
      ],
      runningMain: [],
      runningSubs: [],
      pendingQuestions: [],
      globalBrains: [
        { serverId: 'srv-2', sessionName: 'deck_app_brain', agentType: 'codex-sdk' },
      ],
      activeTasks: [
        {
          serverId: 'srv-1',
          taskId: 'tsk_shared_id',
          title: 'Deploy shared task',
          status: 'working',
          brainSession: 'deck_app_brain',
          startedAt: 1_700_000_100_000,
        },
        {
          serverId: 'srv-2',
          taskId: 'tsk_shared_id',
          title: 'Deploy shared task',
          status: 'working',
          brainSession: 'deck_app_brain',
          startedAt: 1_700_000_200_000,
        },
        {
          serverId: 'srv-3',
          taskId: 'tsk_shared_id',
          title: 'Deploy shared task',
          status: 'in_audit',
          brainSession: 'deck_app_brain',
          auditor: 'deck_auditor',
          startedAt: 1_700_000_300_000,
        },
      ],
    });

    expect(multiServerItems).toEqual([
      {
        label: 'Deploy shared task',
        state: 'running',
        stage: 'auditing',
        startedAt: 1_700_000_300_000,
        taskId: 'tsk_shared_id',
        serverId: 'srv-3',
        sessionName: 'deck_app_brain',
      },
      {
        label: 'Deploy shared task',
        badge: 'cc',
        colorHex: '#7c3aed',
        state: 'running',
        stage: 'working',
        startedAt: 1_700_000_100_000,
        taskId: 'tsk_shared_id',
        serverId: 'srv-1',
        sessionName: 'deck_app_brain',
      },
      {
        label: 'Deploy shared task',
        badge: 'cx',
        colorHex: '#d97706',
        state: 'running',
        stage: 'working',
        startedAt: 1_700_000_200_000,
        taskId: 'tsk_shared_id',
        serverId: 'srv-2',
        sessionName: 'deck_app_brain',
      },
    ]);
  });

  it('subscribes proOpenTask alongside proOpenSession/proOpenVoice and resolves label targets cleanly', async () => {
    const listeners = new Map<string, (payload: Record<string, unknown>) => void>();
    const removed: string[] = [];
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          addListener: vi.fn(async (eventName: any, cb: (payload: Record<string, unknown>) => void) => {
            listeners.set(eventName, cb);
            return { remove: vi.fn(async () => { removed.push(eventName); }) };
          }),
        },
      },
    });

    const received: unknown[] = [];
    const unsubscribe = subscribeNativeProEvents((evt) => received.push(evt));
    await Promise.resolve();

    expect(Array.from(listeners.keys()).sort()).toEqual([
      'liveActivityPreferencesChanged',
      'proEntitlementChanged',
      'proOpenSession',
      'proOpenTask',
      'proOpenVoice',
    ]);

    listeners.get('proOpenTask')?.({ taskId: 'tsk_1', serverId: 'srv-2', sessionName: 'deck_b' });
    listeners.get('proOpenSession')?.({ label: 'Alpha Brain' });
    expect(received).toEqual([
      { event: 'proOpenTask', payload: { taskId: 'tsk_1', serverId: 'srv-2', sessionName: 'deck_b' } },
      { event: 'proOpenSession', payload: { label: 'Alpha Brain' } },
    ]);

    unsubscribe();
    await Promise.resolve();
    expect(removed).toHaveLength(5);

    const ctx = {
      servers: [{ id: 'srv-1', name: 'Mac Studio' }],
      mainSessions: [{ name: 'deck_alpha_brain', label: 'Alpha Brain', project: 'Alpha' }],
      subSessions: [{ sessionName: 'deck_sub_worker', label: 'Worker Sub' }],
    };
    expect(resolveProSessionLabelTarget('Alpha Brain', ctx)).toEqual({ serverId: null, sessionName: 'deck_alpha_brain' });
    expect(resolveProSessionLabelTarget('alpha', ctx)).toEqual({ serverId: null, sessionName: 'deck_alpha_brain' });
    expect(resolveProSessionLabelTarget('Worker Sub', ctx)).toEqual({ serverId: null, sessionName: 'deck_sub_worker' });
    expect(resolveProSessionLabelTarget('Mac Studio', ctx)).toEqual({ serverId: 'srv-1', sessionName: null });
    expect(resolveProSessionLabelTarget('unknown-label', ctx)).toBeNull();
    expect(resolveProSessionLabelTarget('   ', ctx)).toBeNull();
  });

  it('reads and subscribes to ActivityKit Live Activity push tokens fail-open', async () => {
    const laListeners: Array<(payload: Record<string, unknown>) => void> = [];
    const removeMock = vi.fn(async () => undefined);
    const getTokensMock = vi.fn(async () => ({
      updateToken: ` ${'a'.repeat(64)} `,
      pushToStartToken: '  ',
      bundleId: 'com.im.codes',
      locale: 'zh-CN',
    }));

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getLiveActivityPushTokens: getTokensMock,
          addListener: vi.fn(async (_evt: string, fn: (payload: Record<string, unknown>) => void) => {
            laListeners.push(fn);
            return { remove: removeMock };
          }),
        },
      },
    });

    expect(await getNativeProLiveActivityPushTokens()).toEqual({
      updateToken: 'a'.repeat(64),
      bundleId: 'com.im.codes',
      locale: 'zh-CN',
    });

    const events: unknown[] = [];
    const dispose = subscribeNativeProLiveActivityToken((tokens) => events.push(tokens));
    await Promise.resolve();
    expect(laListeners).toHaveLength(1);
    laListeners[0]?.({ pushToStartToken: 'b'.repeat(64), bundleId: 'app.imcodes' });
    laListeners[0]?.({ updateToken: '', pushToStartToken: null });
    laListeners[0]?.({ token: 'c'.repeat(64), tokenKind: 'pushToStart', valid: true, bundleId: 'com.im.codes' });
    laListeners[0]?.({ token: '', tokenKind: 'update', valid: false, invalidated: true, bundleId: 'com.im.codes' });
    expect(events).toEqual([
      { pushToStartToken: 'b'.repeat(64), bundleId: 'app.imcodes' },
      { updateTokenCleared: true, pushToStartTokenCleared: true },
      { pushToStartToken: 'c'.repeat(64), bundleId: 'com.im.codes' },
      { updateTokenCleared: true, bundleId: 'com.im.codes' },
    ]);

    dispose();
    await Promise.resolve();
    expect(removeMock).toHaveBeenCalledTimes(1);

    getTokensMock.mockRejectedValueOnce(new Error('native error'));
    expect(await getNativeProLiveActivityPushTokens()).toBeNull();

    // Unresolved native getter times out cleanly fail-open
    getTokensMock.mockImplementationOnce(() => new Promise(() => {}));
    expect(await getNativeProLiveActivityPushTokens(15)).toBeNull();
  });

  it('hides deck_sub_* sessions and sub-session questions by default while preserving Task Mode cards and executor badges', async () => {
    const items = buildNativeProActiveItems({
      selectedServerId: 'srv-1',
      visibleMainSessions: [
        { name: 'deck_m1', label: 'Main Brain', project: 'Alpha', agentType: 'claude-code-sdk' },
      ],
      subSessions: [
        { sessionName: 'deck_sub_exec', label: 'Exec Worker', type: 'codex-sdk', state: 'running' },
        { sessionName: 'deck_sub_perm', label: 'Perm Worker', type: 'agy-sdk', state: 'permission' },
      ],
      runningMain: [
        { name: 'deck_m1', label: 'Main Brain', project: 'Alpha', agentType: 'claude-code-sdk' },
      ],
      runningSubs: [
        { sessionName: 'deck_sub_exec', label: 'Exec Worker', type: 'codex-sdk', state: 'running' },
      ],
      pendingQuestions: [
        { sessionName: 'deck_sub_exec', questions: [{ question: 'Sub question?' }] },
      ],
      activeTasks: [
        {
          serverId: 'srv-1',
          taskId: 'tsk_pair_1',
          title: 'Active Task Pair',
          status: 'working',
          round: 1,
          executorLabel: 'deck_sub_exec',
        },
      ],
    });

    expect(items).toEqual([
      {
        label: 'Active Task Pair',
        badge: 'cx',
        colorHex: '#d97706',
        state: 'running',
        stage: 'working',
        round: 1,
        taskId: 'tsk_pair_1',
        serverId: 'srv-1',
      },
      {
        label: 'Main Brain',
        badge: 'cc',
        colorHex: '#7c3aed',
        state: 'running',
        serverId: 'srv-1',
        sessionName: 'deck_m1',
      },
    ]);

    // Safe fallback when native Pro plugin is absent, malformed, or throws: getter returns null (never overwrites opt-in)
    vi.unstubAllGlobals();
    expect(await getNativeProLiveActivityPreferences()).toBeNull();
    await expect(setNativeProLiveActivityPreferences(false)).resolves.toBeUndefined();

    const failingPlugin = {
      getLiveActivityPreferences: vi.fn(async () => { throw new Error('boom'); }),
      setLiveActivityPreferences: vi.fn(async () => { throw new Error('boom'); }),
    };
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: failingPlugin },
    });
    expect(await getNativeProLiveActivityPreferences()).toBeNull();
    await expect(setNativeProLiveActivityPreferences(false)).resolves.toBeUndefined();

    // Non-boolean / empty payloads from getter or event are rejected
    const malformedListeners = new Map<string, (raw: Record<string, unknown>) => void>();
    const setMock = vi.fn(async () => undefined);
    const malformedPlugin = {
      getLiveActivityPreferences: vi.fn(async () => ({} as { mainSessionsOnly?: boolean })),
      setLiveActivityPreferences: setMock,
      addListener: vi.fn(async (evt: string, fn: (raw: Record<string, unknown>) => void) => {
        malformedListeners.set(evt, fn);
        return { remove: vi.fn(async () => undefined) };
      }),
    };
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: malformedPlugin },
    });
    expect(await getNativeProLiveActivityPreferences()).toBeNull();

    const receivedPrefs: unknown[] = [];
    const unsub = subscribeNativeProEvents((ev) => receivedPrefs.push(ev));
    await Promise.resolve();
    malformedListeners.get('liveActivityPreferencesChanged')?.({});
    malformedListeners.get('liveActivityPreferencesChanged')?.({ mainSessionsOnly: 'true' });
    expect(receivedPrefs).toEqual([]);

    // Shared deduplication + failed write does NOT mark confirmed
    setMock.mockRejectedValueOnce(new Error('transient'));
    await setNativeProLiveActivityPreferences(false);
    expect(setMock).toHaveBeenCalledTimes(1);
    await setNativeProLiveActivityPreferences(false);
    expect(setMock).toHaveBeenCalledTimes(2);
    await setNativeProLiveActivityPreferences(false);
    expect(setMock).toHaveBeenCalledTimes(2);

    // Silent native setter contract (postNotification: false): rapid Web false->true writes followed
    // immediately by a real native user event (false) must deliver immediately (never swallowed)
    // and supersede queued/in-flight older setter writes.
    let resolveInFlightFalse: (() => void) | undefined;
    setMock.mockImplementationOnce(() => new Promise<void>((r) => { resolveInFlightFalse = r; }));
    const queuedFalse = setNativeProLiveActivityPreferences(true);
    await vi.waitFor(() => expect(resolveInFlightFalse).toBeTypeOf('function'));
    const queuedBackFalse = setNativeProLiveActivityPreferences(false);
    const queuedBackTrue = setNativeProLiveActivityPreferences(true);

    // Simulate real native user switching to false while `true` write is in-flight and `false`/`true` are queued
    malformedListeners.get('liveActivityPreferencesChanged')?.({ mainSessionsOnly: false });
    expect(receivedPrefs).toEqual([
      { event: 'liveActivityPreferencesChanged', payload: { mainSessionsOnly: false } },
    ]);
    // Handler marks native choice confirmed: queued stale writes are cancelled by seq, and
    // because an opposite `true` write was mid-flight, one corrective `false` write reconciles native.
    noteNativeProLiveActivityPreferenceConfirmed(false);
    resolveInFlightFalse!();
    await Promise.all([queuedFalse, queuedBackFalse, queuedBackTrue]);
    // Wait for corrective write queued behind the in-flight `true` write
    await setNativeProLiveActivityPreferences(false);
    expect(setMock.mock.calls.map((c) => c[0])).toEqual([
      { mainSessionsOnly: false }, // initial failed attempt
      { mainSessionsOnly: false }, // retry succeeded
      { mainSessionsOnly: true },  // in-flight when user tapped native false
      { mainSessionsOnly: false }, // corrective reconciliation after in-flight opposite write (queued stale true skipped!)
    ]);

    // When idle (no opposite write in flight), noteNativeProLiveActivityPreferenceConfirmed emits zero extra writes
    setMock.mockClear();
    malformedListeners.get('liveActivityPreferencesChanged')?.({ mainSessionsOnly: true });
    noteNativeProLiveActivityPreferenceConfirmed(true);
    await setNativeProLiveActivityPreferences(true);
    expect(setMock).not.toHaveBeenCalled();
    expect(receivedPrefs).toEqual([
      { event: 'liveActivityPreferencesChanged', payload: { mainSessionsOnly: false } },
      { event: 'liveActivityPreferencesChanged', payload: { mainSessionsOnly: true } },
    ]);
    unsub();

    // Shared projection parity: main permission, blocked task with idle main, cross-server same-name main/sub, known non-prefix sub
    const parityInputs = {
      selectedServerId: 'srv-1',
      visibleMainSessions: [
        { name: 'shared_name', label: 'Srv1 Main', agentType: 'claude-code-sdk', state: 'permission', serverId: 'srv-1' },
      ],
      subSessions: [
        { sessionName: 'shared_name', label: 'Srv2 Sub', type: 'codex-sdk', state: 'running', serverId: 'srv-2' },
        { sessionName: 'custom_non_prefix_sub', label: 'Custom Sub', type: 'agy-sdk', state: 'permission', serverId: 'srv-1' },
      ],
      runningMain: [],
      runningSubs: [
        { sessionName: 'shared_name', label: 'Srv2 Sub', type: 'codex-sdk', state: 'running', serverId: 'srv-2' },
      ],
      pendingQuestions: [
        { serverId: 'srv-1', sessionName: 'custom_non_prefix_sub', questions: [{ question: 'Non-prefix sub wait?' }] },
      ],
      activeTasks: [
        { serverId: 'srv-1', taskId: 'tsk_blocked_1', title: 'Blocked Card', status: 'blocked', round: 1, executorLabel: 'custom_non_prefix_sub' },
      ],
    };
    const defaultProj = buildLiveActivityProjection(parityInputs, { includeSubSessions: false });
    // Internal blocked task runs without increasing user waitingCount; only real permission main session counts as waiting.
    expect(defaultProj.runningCount).toBe(1);
    expect(defaultProj.waitingCount).toBe(1);
    expect(defaultProj.totalCount).toBe(2);
    expect(defaultProj.activeItems.map((i) => i.label)).toEqual(['Srv1 Main', 'Blocked Card']);
    expect(defaultProj.activeItems[1]?.badge).toBe('ag');

    const optInProj = buildLiveActivityProjection(parityInputs, { includeSubSessions: true });
    expect(optInProj.runningCount).toBe(1);
    expect(optInProj.waitingCount).toBe(2);
    expect(optInProj.totalCount).toBe(3);
  });

  it('preserves bounded detail and startedAt on main sessions and prioritizes imcodes_lang over OS and i18n locales', () => {
    const longDetail = 'Implementing   live\n\nsummary   updates   ' + 'x'.repeat(130);
    const items = buildNativeProActiveItems(
      {
        selectedServerId: 'srv-1',
        visibleMainSessions: [
          {
            name: 'deck_perm_main',
            label: 'Perm Main',
            agentType: 'claude-code-sdk',
            state: 'permission',
            detail: '  Approve\n  migration?  ',
            startedAt: 1_700_000_001_000,
          },
          {
            name: 'deck_run_main',
            label: 'Run Main',
            agentType: 'codex-sdk',
            state: 'running',
            detail: longDetail,
            startedAt: 1_700_000_002_000,
          },
        ],
        subSessions: [],
        runningMain: [
          {
            name: 'deck_run_main',
            label: 'Run Main',
            agentType: 'codex-sdk',
            state: 'running',
            detail: longDetail,
            startedAt: 1_700_000_002_000,
          },
        ],
        runningSubs: [],
        pendingQuestions: [],
      },
      { includeSubSessions: false },
    );

    expect(items).toEqual([
      {
        label: 'Perm Main',
        badge: 'cc',
        colorHex: '#7c3aed',
        state: 'waiting',
        stage: 'waiting',
        startedAt: 1_700_000_001_000,
        detail: 'Approve migration?',
        isAbnormal: true,
        serverId: 'srv-1',
        sessionName: 'deck_perm_main',
      },
      {
        label: 'Run Main',
        badge: 'cx',
        colorHex: '#d97706',
        state: 'running',
        startedAt: 1_700_000_002_000,
        detail: longDetail.replace(/\s+/g, ' ').trim().slice(0, 120),
        serverId: 'srv-1',
        sessionName: 'deck_run_main',
      },
    ]);
    expect(items[1]!.detail!.length).toBe(120);

    try {
      localStorage.removeItem('imcodes_lang');
      expect(resolveAppPreferredLiveActivityLocale({ osFallbackLocale: 'zh-CN', i18nLocale: 'en' })).toBe('zh-CN');
      expect(resolveAppPreferredLiveActivityLocale({ osFallbackLocale: '  ', i18nLocale: 'es' })).toBe('es');
      localStorage.setItem('imcodes_lang', 'ja');
      expect(resolveAppPreferredLiveActivityLocale({ osFallbackLocale: 'zh-CN', i18nLocale: 'en' })).toBe('ja');
      localStorage.setItem('imcodes_lang', '   ');
      expect(resolveAppPreferredLiveActivityLocale({ osFallbackLocale: 'ko', i18nLocale: 'en' })).toBe('ko');
    } finally {
      localStorage.removeItem('imcodes_lang');
    }
  });

  it('forwards optional locale in setNativeProLiveActivityPreferences and syncNativeProPreferredLocale while keeping single-arg calls unchanged', async () => {
    const setMock = vi.fn(async () => undefined);
    let currentMainOnly = false;
    const getMock = vi.fn(async () => ({ mainSessionsOnly: currentMainOnly }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getLiveActivityPreferences: getMock,
          setLiveActivityPreferences: setMock,
        },
      },
    });

    // Single-arg caller keeps exact `{ mainSessionsOnly }` payload with no extra `locale` field.
    await setNativeProLiveActivityPreferences(false);
    expect(setMock).toHaveBeenCalledTimes(1);
    expect(setMock).toHaveBeenNthCalledWith(1, { mainSessionsOnly: false });

    // syncNativeProPreferredLocale reads current native mainSessionsOnly and forwards explicit locale.
    await syncNativeProPreferredLocale('zh-CN');
    expect(setMock).toHaveBeenCalledTimes(2);
    expect(setMock).toHaveBeenNthCalledWith(2, { mainSessionsOnly: false, locale: 'zh-CN' });

    // Repeating same (mainSessionsOnly, locale) dedups; switching locale forwards immediately.
    await syncNativeProPreferredLocale('zh-CN');
    expect(setMock).toHaveBeenCalledTimes(2);

    await setNativeProLiveActivityPreferences(false, { locale: 'ja' });
    expect(setMock).toHaveBeenCalledTimes(3);
    expect(setMock).toHaveBeenNthCalledWith(3, { mainSessionsOnly: false, locale: 'ja' });

    // When plugin lacks getLiveActivityPreferences and no local preference is confirmed yet, syncNativeProPreferredLocale does not guess mainSessionsOnly.
    resetNativeProLiveActivitySyncForTesting();
    const setOnlyMock = vi.fn(async () => undefined);
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          setLiveActivityPreferences: setOnlyMock,
        },
      },
    });
    await syncNativeProPreferredLocale('ko');
    expect(setOnlyMock).not.toHaveBeenCalled();

    // When getter IS present at cold start, syncNativeProPreferredLocale uses getter's value (even false) rather than defaulting to true.
    resetNativeProLiveActivitySyncForTesting();
    currentMainOnly = false;
    setMock.mockClear();
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getLiveActivityPreferences: getMock,
          setLiveActivityPreferences: setMock,
        },
      },
    });
    try {
      localStorage.setItem('imcodes_lang', 'ko');
      await syncNativeProPreferredLocale();
      expect(setMock).toHaveBeenCalledTimes(1);
      expect(setMock).toHaveBeenCalledWith({ mainSessionsOnly: false, locale: 'ko' });
    } finally {
      localStorage.removeItem('imcodes_lang');
    }
  });

  it('preserves pending locale across single-arg bool writes and noteNativeProLiveActivityPreferenceConfirmed interleavings', async () => {
    let resolveInFlight: (() => void) | undefined;
    const setMock = vi.fn(async () => undefined);
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getLiveActivityPreferences: vi.fn(async () => ({ mainSessionsOnly: false })),
          setLiveActivityPreferences: setMock,
        },
      },
    });

    // Interleaving A: in-flight `{ mainSessionsOnly: false }`, then queued `syncNativeProPreferredLocale('ja')`
    // followed immediately by single-arg `setNativeProLiveActivityPreferences(true)` -> latest flush delivers `{ true, 'ja' }`.
    setMock.mockImplementationOnce(() => new Promise<void>((r) => { resolveInFlight = r; }));
    const initialWrite = setNativeProLiveActivityPreferences(false);
    await vi.waitFor(() => expect(resolveInFlight).toBeTypeOf('function'));
    const localeWrite = syncNativeProPreferredLocale('ja');
    const boolWrite = setNativeProLiveActivityPreferences(true);
    resolveInFlight!();
    await Promise.all([initialWrite, localeWrite, boolWrite]);

    expect(setMock.mock.calls.map((c) => c[0])).toEqual([
      { mainSessionsOnly: false },
      { mainSessionsOnly: true, locale: 'ja' },
    ]);

    // Interleaving B: queued locale with compatible `noteNativeProLiveActivityPreferenceConfirmed` must NOT cancel locale write.
    setMock.mockClear();
    resolveInFlight = undefined;
    setMock.mockImplementationOnce(() => new Promise<void>((r) => { resolveInFlight = r; }));
    const writeB1 = setNativeProLiveActivityPreferences(false);
    await vi.waitFor(() => expect(resolveInFlight).toBeTypeOf('function'));
    const writeLocaleKo = syncNativeProPreferredLocale('ko');
    noteNativeProLiveActivityPreferenceConfirmed(false);
    resolveInFlight!();
    await Promise.all([writeB1, writeLocaleKo]);

    expect(setMock.mock.calls.map((c) => c[0])).toEqual([
      { mainSessionsOnly: false },
      { mainSessionsOnly: false, locale: 'ko' },
    ]);

    // Interleaving C: active opposite boolean write (`true`) + queued locale (`'zh-CN'`) + native confirmation (`false`)
    // reconciles boolean AND keeps the unpersisted locale (`'zh-CN'`).
    setMock.mockClear();
    resolveInFlight = undefined;
    setMock.mockImplementationOnce(() => new Promise<void>((r) => { resolveInFlight = r; }));
    const writeTrue = setNativeProLiveActivityPreferences(true);
    await vi.waitFor(() => expect(resolveInFlight).toBeTypeOf('function'));
    const writeLocaleZh = syncNativeProPreferredLocale('zh-CN');
    noteNativeProLiveActivityPreferenceConfirmed(false);
    resolveInFlight!();
    await Promise.all([writeTrue, writeLocaleZh]);
    await setNativeProLiveActivityPreferences(false);

    expect(setMock.mock.calls.map((c) => c[0])).toEqual([
      { mainSessionsOnly: true },
      { mainSessionsOnly: false, locale: 'zh-CN' },
    ]);
  });

  it('ignores out-of-order deferred preference getter responses and plugin swaps in syncNativeProPreferredLocale', async () => {
    const deferredGetters: Array<(val: { mainSessionsOnly: boolean }) => void> = [];
    const setMock = vi.fn(async () => undefined);
    const pluginA = {
      getLiveActivityPreferences: vi.fn(() => new Promise<{ mainSessionsOnly: boolean }>((r) => { deferredGetters.push(r); })),
      setLiveActivityPreferences: setMock,
    };
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: pluginA },
    });

    // Launch slow 'ja' sync, then 'ko' sync; resolve 'ko' getter first and 'ja' getter second -> stale 'ja' dropped.
    const jaSync = syncNativeProPreferredLocale('ja');
    await vi.waitFor(() => expect(deferredGetters).toHaveLength(1));
    const koSync = syncNativeProPreferredLocale('ko');
    await vi.waitFor(() => expect(deferredGetters).toHaveLength(2));

    deferredGetters[1]!({ mainSessionsOnly: false });
    await koSync;
    deferredGetters[0]!({ mainSessionsOnly: false });
    await jaSync;

    expect(setMock.mock.calls.map((c) => c[0])).toEqual([
      { mainSessionsOnly: false, locale: 'ko' },
    ]);

    // Plugin swap while a deferred getter is in flight must drop the old plugin's stale write.
    resetNativeProLiveActivitySyncForTesting();
    const swappedGetters: Array<(val: { mainSessionsOnly: boolean }) => void> = [];
    const oldSetMock = vi.fn(async () => undefined);
    const newSetMock = vi.fn(async () => undefined);
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getLiveActivityPreferences: vi.fn(() => new Promise<{ mainSessionsOnly: boolean }>((r) => { swappedGetters.push(r); })),
          setLiveActivityPreferences: oldSetMock,
        },
      },
    });
    const pendingOld = syncNativeProPreferredLocale('ja');
    await vi.waitFor(() => expect(swappedGetters).toHaveLength(1));

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getLiveActivityPreferences: vi.fn(async () => ({ mainSessionsOnly: true })),
          setLiveActivityPreferences: newSetMock,
        },
      },
    });
    swappedGetters[0]!({ mainSessionsOnly: false });
    await pendingOld;

    expect(oldSetMock).not.toHaveBeenCalled();
    expect(newSetMock).not.toHaveBeenCalled();
  });

  it('reverts native state cleanly when boolean or locale returns to a prior confirmed value while an opposite write is in flight', async () => {
    // Case 1: single-arg boolean `false` (confirmed) -> `true` (in-flight) -> `false` (queued)
    let resolveInFlightTrue: (() => void) | undefined;
    const setBoolMock = vi.fn(async () => undefined);
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          setLiveActivityPreferences: setBoolMock,
        },
      },
    });

    await setNativeProLiveActivityPreferences(false);
    setBoolMock.mockImplementationOnce(() => new Promise<void>((r) => { resolveInFlightTrue = r; }));
    const inFlightTrue = setNativeProLiveActivityPreferences(true);
    await vi.waitFor(() => expect(resolveInFlightTrue).toBeTypeOf('function'));
    const revertFalse = setNativeProLiveActivityPreferences(false);
    resolveInFlightTrue!();
    await Promise.all([inFlightTrue, revertFalse]);

    expect(setBoolMock.mock.calls.map((c) => c[0])).toEqual([
      { mainSessionsOnly: false },
      { mainSessionsOnly: true },
      { mainSessionsOnly: false },
    ]);
    // Once reverted and settled, calling false again deduplicates cleanly.
    await setNativeProLiveActivityPreferences(false);
    expect(setBoolMock).toHaveBeenCalledTimes(3);

    // Case 2: locale `ja` (confirmed) -> `ko` (in-flight) -> `ja` (queued)
    resetNativeProLiveActivitySyncForTesting();
    let resolveInFlightKo: (() => void) | undefined;
    const setLocaleMock = vi.fn(async () => undefined);
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getLiveActivityPreferences: vi.fn(async () => ({ mainSessionsOnly: false })),
          setLiveActivityPreferences: setLocaleMock,
        },
      },
    });

    await syncNativeProPreferredLocale('ja');
    setLocaleMock.mockImplementationOnce(() => new Promise<void>((r) => { resolveInFlightKo = r; }));
    const inFlightKo = syncNativeProPreferredLocale('ko');
    await vi.waitFor(() => expect(resolveInFlightKo).toBeTypeOf('function'));
    const revertJa = syncNativeProPreferredLocale('ja');
    resolveInFlightKo!();
    await Promise.all([inFlightKo, revertJa]);

    expect(setLocaleMock.mock.calls.map((c) => c[0])).toEqual([
      { mainSessionsOnly: false, locale: 'ja' },
      { mainSessionsOnly: false, locale: 'ko' },
      { mainSessionsOnly: false, locale: 'ja' },
    ]);
    // Once reverted and settled, calling ja again deduplicates cleanly.
    await syncNativeProPreferredLocale('ja');
    expect(setLocaleMock).toHaveBeenCalledTimes(3);
  });

  it('formats user_prompt across locales and merges linked activeTasks progress within 120 chars', async () => {
    const { buildLiveActivityProjection } = await import('../../shared/live-activity.js');

    // user_prompt: zh / omitted-CJK / ja / en + clean truncation keeping closing quotes within 120 chars
    const zhProj = buildLiveActivityProjection({
      visibleMainSessions: [
        { name: 'deck_m1', project: 'Alpha', state: 'running', detail: '排查为什么灵动岛没有实时刷新', detailKind: 'user_prompt' },
      ],
      subSessions: [],
      runningMain: [
        { name: 'deck_m1', project: 'Alpha', state: 'running', detail: '排查为什么灵动岛没有实时刷新', detailKind: 'user_prompt' },
      ],
      runningSubs: [],
      pendingQuestions: [],
    });
    expect(zhProj.activeItems[0]?.detail).toBe('正在处理「排查为什么灵动岛没有实时刷新」');

    const jaProj = buildLiveActivityProjection({
      visibleMainSessions: [
        { name: 'deck_m1', project: 'Alpha', state: 'running', detail: 'ログを確認する', detailKind: 'user_prompt' },
      ],
      subSessions: [],
      runningMain: [
        { name: 'deck_m1', project: 'Alpha', state: 'running', detail: 'ログを確認する', detailKind: 'user_prompt' },
      ],
      runningSubs: [],
      pendingQuestions: [],
    }, { locale: 'ja-JP' });
    expect(jaProj.activeItems[0]?.detail).toBe('処理中「ログを確認する」');

    const longEnPrompt = 'Investigate push delay '.repeat(10).trim();
    const enProj = buildLiveActivityProjection({
      visibleMainSessions: [
        { name: 'deck_m1', project: 'Alpha', state: 'running', detail: longEnPrompt, detailKind: 'user_prompt' },
      ],
      subSessions: [],
      runningMain: [
        { name: 'deck_m1', project: 'Alpha', state: 'running', detail: longEnPrompt, detailKind: 'user_prompt' },
      ],
      runningSubs: [],
      pendingQuestions: [],
    }, { locale: 'en' });
    const enDetail = enProj.activeItems[0]?.detail ?? '';
    expect(enDetail.startsWith('Processing "')).toBe(true);
    expect(enDetail.endsWith('"')).toBe(true);
    expect(enDetail.length).toBeLessThanOrEqual(120);

    // Linked activeTasks matching (serverId, session.name) via brainSession merges highest-priority non-terminal task progress within 120 chars
    const mergedProj = buildLiveActivityProjection({
      selectedServerId: 'srv-1',
      visibleMainSessions: [
        { serverId: 'srv-1', name: 'deck_m1', project: 'Alpha', state: 'running', detail: '修复灵动岛状态', detailKind: 'user_prompt' },
      ],
      subSessions: [],
      runningMain: [
        { serverId: 'srv-1', name: 'deck_m1', project: 'Alpha', state: 'running', detail: '修复灵动岛状态', detailKind: 'user_prompt' },
      ],
      runningSubs: [],
      pendingQuestions: [],
      activeTasks: [
        { serverId: 'srv-1', taskId: 'tsk_done', title: 'Done task', status: 'done', liveSummary: 'Must not merge', brainSession: 'deck_m1' },
        { serverId: 'srv-2', taskId: 'tsk_other', title: 'Other server task', status: 'working', liveSummary: 'Must not cross servers', brainSession: 'deck_m1' },
        { serverId: 'srv-1', taskId: 'tsk_low', title: 'Low priority work', status: 'working', liveSummary: 'Background step', brainSession: 'deck_m1' },
        { serverId: 'srv-1', taskId: 'tsk_high', title: 'Audit sync fix', status: 'in_audit', liveSummary: 'Checking bridge tests', brainSession: 'deck_m1' },
      ],
    }, { locale: 'zh-CN' });
    const mergedMain = mergedProj.activeItems.find((item) => !item.taskId && item.sessionName === 'deck_m1');
    expect(mergedMain?.detail).toBe('正在处理「修复灵动岛状态」 · Audit sync fix: Checking bridge tests');

    // Very long main detail + long task progress remain readable for both parts and <= 120 chars
    const boundedProj = buildLiveActivityProjection({
      selectedServerId: 'srv-1',
      visibleMainSessions: [
        { serverId: 'srv-1', name: 'deck_m1', project: 'Alpha', state: 'running', detail: 'A'.repeat(100), detailKind: 'reply' },
      ],
      subSessions: [],
      runningMain: [
        { serverId: 'srv-1', name: 'deck_m1', project: 'Alpha', state: 'running', detail: 'A'.repeat(100), detailKind: 'reply' },
      ],
      runningSubs: [],
      pendingQuestions: [],
      activeTasks: [
        { serverId: 'srv-1', taskId: 'tsk_stage_only', title: 'Very long task title '.repeat(6).trim(), status: 'rework', brainSession: 'deck_m1' },
      ],
    });
    const boundedDetail = boundedProj.activeItems.find((item) => !item.taskId && item.sessionName === 'deck_m1')?.detail ?? '';
    expect(boundedDetail).toContain(' · ');
    expect(boundedDetail.length).toBeLessThanOrEqual(120);
  });

  it('preserves startedAt, question detail, and linked task progress on pendingQuestions main sessions (including foreground without tasks)', async () => {
    const { buildLiveActivityProjection } = await import('../../shared/live-activity.js');

    // Foreground (no activeTasks, includeKey=false): main pendingQuestion preserves startedAt and shows real question detail
    const fgProjection = buildLiveActivityProjection({
      selectedServerId: 'srv-1',
      visibleMainSessions: [
        {
          serverId: 'srv-1',
          name: 'deck_wait_main',
          label: 'Alpha',
          agentType: 'claude-code-sdk',
          state: 'permission',
          startedAt: 1_700_000_123_000,
          detail: 'Running tests',
          detailKind: 'reply',
        },
      ],
      subSessions: [],
      runningMain: [],
      runningSubs: [],
      pendingQuestions: [
        {
          serverId: 'srv-1',
          sessionName: 'deck_wait_main',
          questions: [{ question: 'Approve production deployment?' }],
        },
      ],
    });
    expect(fgProjection.activeItems).toEqual([
      {
        label: 'Alpha',
        badge: 'cc',
        colorHex: '#7c3aed',
        state: 'waiting',
        startedAt: 1_700_000_123_000,
        detail: 'Approve production deployment?',
        serverId: 'srv-1',
        sessionName: 'deck_wait_main',
      },
    ]);

    // When question text is blank, falls back to eligible main session detail and merges same-server activeTasks only
    const fallbackWithTask = buildLiveActivityProjection({
      selectedServerId: 'srv-1',
      visibleMainSessions: [
        {
          serverId: 'srv-1',
          name: 'deck_wait_main',
          label: 'Alpha',
          agentType: 'claude-code-sdk',
          state: 'running',
          startedAt: 1_700_000_555_000,
          detail: '排查为什么推送未触达',
          detailKind: 'user_prompt',
        },
      ],
      subSessions: [],
      runningMain: [
        {
          serverId: 'srv-1',
          name: 'deck_wait_main',
          label: 'Alpha',
          agentType: 'claude-code-sdk',
          state: 'running',
          startedAt: 1_700_000_555_000,
          detail: '排查为什么推送未触达',
          detailKind: 'user_prompt',
        },
      ],
      runningSubs: [],
      pendingQuestions: [
        { serverId: 'srv-1', sessionName: 'deck_wait_main', questions: [] },
      ],
      activeTasks: [
        { serverId: 'srv-2', taskId: 'tsk_other', title: 'Wrong server task', status: 'working', liveSummary: 'Ignore', brainSession: 'deck_wait_main' },
        { serverId: 'srv-1', taskId: 'tsk_local', title: 'Push Sync', status: 'working', liveSummary: 'Verifying APNs', brainSession: 'deck_wait_main' },
      ],
    }, { includeKey: true, locale: 'zh-CN' });

    const waitingMainItem = fallbackWithTask.activeItems.find((i) => !i.taskId && i.sessionName === 'deck_wait_main');
    expect(waitingMainItem).toMatchObject({
      state: 'waiting',
      startedAt: 1_700_000_555_000,
      detail: '正在处理「排查为什么推送未触达」 · Push Sync: Verifying APNs',
      serverId: 'srv-1',
      sessionName: 'deck_wait_main',
    });

    // Pure-path / pure-hash question/header on main session must scrub to empty, fall back cleanly
    // to eligible main detail, and NEVER leak raw path/hash into item.detail or attentionDetail.
    const noisyQuestionFallback = buildLiveActivityProjection({
      selectedServerId: 'srv-1',
      visibleMainSessions: [
        {
          serverId: 'srv-1',
          name: 'deck_wait_main',
          label: 'Alpha',
          agentType: 'claude-code-sdk',
          state: 'permission',
          startedAt: 1_700_000_777_000,
          detail: '检查推送同步',
          detailKind: 'user_prompt',
        },
      ],
      subSessions: [],
      runningMain: [],
      runningSubs: [],
      pendingQuestions: [
        {
          serverId: 'srv-1',
          sessionName: 'deck_wait_main',
          questions: [{ header: 'HEAD: 960cdeafdf61f4c67d87b34b6c8fbca533166b62', question: '/home/k/.imcodes/worktrees/imcodes/repo/secret.ts' }],
        },
      ],
    }, { includeKey: true, locale: 'zh-CN' });
    expect(noisyQuestionFallback.activeItems[0]).toMatchObject({
      state: 'waiting',
      startedAt: 1_700_000_777_000,
      detail: '正在处理「检查推送同步」',
    });
    expect(noisyQuestionFallback.attentionDetail).toBe('正在处理「检查推送同步」');

    // Pure-noise question with NO main detail must produce undefined detail & attentionDetail (zero raw path/hash)
    const noisyNoFallback = buildLiveActivityProjection({
      selectedServerId: 'srv-1',
      visibleMainSessions: [
        { serverId: 'srv-1', name: 'deck_wait_main', label: 'Alpha', agentType: 'claude-code-sdk', state: 'permission', startedAt: 1_700_000_888_000 },
      ],
      subSessions: [],
      runningMain: [],
      runningSubs: [],
      pendingQuestions: [
        {
          serverId: 'srv-1',
          sessionName: 'deck_wait_main',
          questions: [{ header: '960cdeafdf61f4c67d87b34b6c8fbca533166b62', question: '/home/k/.imcodes/secret.ts' }],
        },
      ],
    }, { includeKey: true });
    expect(noisyNoFallback.activeItems[0]?.detail).toBeUndefined();
    expect(noisyNoFallback.attentionDetail).toBeUndefined();
    expect(noisyNoFallback.activeItems[0]?.startedAt).toBe(1_700_000_888_000);
  });

  it('strictly scrubs pure paths/hashes/oversized JSON in tools and avoids lone UTF-16 surrogates across truncation boundaries', async () => {
    const {
      cleanStrictLiveActivityDetail,
      extractLiveActivityToolSummary,
      formatLiveActivityMainDetail,
    } = await import('../../shared/live-activity.js');

    const hasLoneSurrogate = (s: string): boolean => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

    expect(cleanStrictLiveActivityDetail('/home/k/.imcodes/worktrees/imcodes/repo/secret.ts')).toBeUndefined();
    expect(cleanStrictLiveActivityDetail('960cdeafdf61f4c67d87b34b6c8fbca533166b62')).toBeUndefined();
    expect(cleanStrictLiveActivityDetail('HEAD: abc1234567')).toBeUndefined();

    // Pure-path or hash candidate falls back cleanly to toolName (or undefined without toolName)
    expect(extractLiveActivityToolSummary({
      tool: 'Read',
      input: { file_path: '/home/k/.imcodes/secret.ts' },
    })).toBe('Read');
    expect(extractLiveActivityToolSummary({
      tool: 'Bash',
      input: { command: '960cdeafdf61f4c67d87b34b6c8fbca533166b62' },
    })).toBe('Bash');
    expect(extractLiveActivityToolSummary({
      detail: '/home/k/.imcodes/only-path.ts',
    })).toBeUndefined();

    // Oversized (>8192) or malformed JSON must NEVER leak raw JSON slices
    const hugeJson = `{"payload":"${'x'.repeat(9000)}"}`;
    expect(extractLiveActivityToolSummary({ tool: 'WebFetch', input: hugeJson })).toBe('WebFetch');
    expect(extractLiveActivityToolSummary({ input: '{"broken_json_no_closing": 123' })).toBeUndefined();
    expect(extractLiveActivityToolSummary({ tool: 'Bash', input: `["${'y'.repeat(9000)}"]` })).toBe('Bash');

    // Emoji ('🚀' is 2 UTF-16 code units) spanning exact boundary offsets (119/120, user_prompt quotes, merged separator)
    const exact119 = `${'a'.repeat(119)}🚀tail`;
    const cleanBounded = cleanStrictLiveActivityDetail(exact119)!;
    expect(cleanBounded.length).toBeLessThanOrEqual(120);
    expect(hasLoneSurrogate(cleanBounded)).toBe(false);

    const emojiPrompt = formatLiveActivityMainDetail(`${'x'.repeat(100)}🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀`, 'user_prompt', undefined, 'en')!;
    expect(emojiPrompt.length).toBeLessThanOrEqual(120);
    expect(emojiPrompt.endsWith('"')).toBe(true);
    expect(hasLoneSurrogate(emojiPrompt)).toBe(false);

    const emojiMerged = formatLiveActivityMainDetail(
      `${'x'.repeat(70)}🚀🚀🚀🚀🚀🚀🚀`,
      'reply',
      `${'T'.repeat(55)}🚀🚀🚀🚀🚀🚀`,
      'zh-CN',
    )!;
    expect(emojiMerged.length).toBeLessThanOrEqual(120);
    expect(emojiMerged).toContain(' · ');
    expect(hasLoneSurrogate(emojiMerged)).toBe(false);

    // Defensive version-skew guard: legacy/stale callers emitting detailKind: 'tool' drop rawDetail while preserving task status
    expect(formatLiveActivityMainDetail('Bash: npm test', 'tool', undefined, 'en')).toBeUndefined();
    expect(formatLiveActivityMainDetail('Edit: src/app.tsx', 'tool', 'Fix crash (working)', 'en')).toBe('Fix crash (working)');
  });

  it('reclaims UNUserNotificationCenter delegate in AppDelegate.swift and passes explicit empty Capacitor options through cleanly', async () => {
    const { readFileSync } = await import('node:fs');
    const { dirname, resolve } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const appDelegate = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../ios/App/App/AppDelegate.swift'),
      'utf8',
    );

    expect(appDelegate).toContain('ensureNotificationCenterDelegate()');
    expect(appDelegate).toContain('forwardCapacitorWillPresent(notification)');
    expect(appDelegate).toContain('forwardCapacitorDidReceive(response)');
    expect(appDelegate).toContain('return capacitorOptions ?? [.banner, .sound, .badge]');
    expect(appDelegate).not.toMatch(/!capacitorOptions\.isEmpty/);
    expect(appDelegate).toContain('static let voiceReplyActionId = "IMCODES_VOICE_REPLY"');
    expect(appDelegate).toContain('IMCodesProLifecycle.shared.dispatchVoiceReply(');
    expect(appDelegate).toContain('IMCodesProLifecycle.shared.onApproveInteractiveQuestion =');

    // Verify 3-way resolution contract: proHandled, explicit [], non-empty, nil fallback
    const resolveOpts = (proHandled: boolean, capacitorOptions: string[] | null): string[] => {
      if (proHandled) return ['sound', 'badge'];
      return capacitorOptions ?? ['banner', 'sound', 'badge'];
    };
    expect(resolveOpts(true, [])).toEqual(['sound', 'badge']);
    expect(resolveOpts(false, [])).toEqual([]);
    expect(resolveOpts(false, ['banner', 'sound'])).toEqual(['banner', 'sound']);
    expect(resolveOpts(false, null)).toEqual(['banner', 'sound', 'badge']);
  });

  it('populates, sanitizes, and isolates serverName across activeItems without cross-server leakage', async () => {
    const {
      buildLiveActivityProjection,
      MAX_LIVE_ACTIVITY_SERVER_NAME_LENGTH,
      sanitizeLiveActivityItem,
    } = await import('../../shared/live-activity.js');

    const hasLoneSurrogate = (s: string): boolean => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

    // 1. Direct item sanitization: trims whitespace, caps <= 32 UTF-16 units without splitting surrogates, omits blanks
    const longEmojiName = `  ${'S'.repeat(31)}🚀Tail  `;
    const cleanItem = sanitizeLiveActivityItem({
      label: 'Alpha',
      state: 'running',
      serverId: 'srv-1',
      serverName: longEmojiName,
    });
    expect(cleanItem.serverName).toBe('S'.repeat(31));
    expect(cleanItem.serverName!.length).toBeLessThanOrEqual(MAX_LIVE_ACTIVITY_SERVER_NAME_LENGTH);
    expect(hasLoneSurrogate(cleanItem.serverName!)).toBe(false);

    const blankItem = sanitizeLiveActivityItem({
      label: 'Beta',
      state: 'waiting',
      serverName: '   \n\t  ',
    });
    expect('serverName' in blankItem).toBe(false);

    // 2. Projection populates serverName for tasks, pendingQuestions (main/sub/fallback), permission & running sessions
    const proj = buildLiveActivityProjection(
      {
        selectedServerId: 'srv-a',
        servers: [
          { id: 'srv-a', name: '  Mac Studio  ' },
          { id: 'srv-b', name: 'Build   Linux' },
        ],
        visibleMainSessions: [
          { serverId: 'srv-a', name: 'deck_perm_main', label: 'Perm Main', agentType: 'claude-code-sdk', state: 'permission' },
          { serverId: 'srv-a', name: 'deck_q_main', label: 'Q Main', agentType: 'codex-sdk', state: 'idle' },
          { serverId: 'srv-b', name: 'deck_run_main', label: 'Run Main', agentType: 'agy-sdk', state: 'running' },
          { name: 'deck_unscoped', label: 'Unscoped', agentType: 'codex-sdk', state: 'running' },
        ],
        subSessions: [
          { serverId: 'srv-b', sessionName: 'deck_sub_perm', label: 'Sub Perm', type: 'codex-sdk', state: 'permission' },
          { serverId: 'srv-a', sessionName: 'deck_sub_q', label: 'Sub Q', type: 'claude-code-sdk', state: 'idle' },
          { serverId: 'srv-b', sessionName: 'deck_sub_run', label: 'Sub Run', type: 'agy-sdk', state: 'running' },
        ],
        runningMain: [
          { serverId: 'srv-b', name: 'deck_run_main', label: 'Run Main', agentType: 'agy-sdk', state: 'running' },
          { name: 'deck_unscoped', label: 'Unscoped', agentType: 'codex-sdk', state: 'running' },
        ],
        runningSubs: [
          { serverId: 'srv-b', sessionName: 'deck_sub_run', label: 'Sub Run', type: 'agy-sdk', state: 'running' },
        ],
        pendingQuestions: [
          { serverId: 'srv-a', sessionName: 'deck_q_main', questions: [{ question: 'Pick env?' }] },
          { serverId: 'srv-a', sessionName: 'deck_sub_q', questions: [{ question: 'Retry build?' }] },
          { serverId: 'srv-unknown', sessionName: 'deck_unknown', questions: [{ header: 'Unknown Server', question: 'Confirm?' }] },
        ],
        activeTasks: [
          { serverId: 'srv-b', serverName: 'Explicit Task Box', taskId: 'tsk_1', title: 'Task One', status: 'rework', round: 2 },
        ],
      },
      { includeSubSessions: true },
    );

    const bySessionOrTask = (key: string) => proj.activeItems.find((i) => i.taskId === key || i.sessionName === key);
    expect(bySessionOrTask('deck_q_main')?.serverName).toBe('Mac Studio');
    expect(bySessionOrTask('deck_sub_q')?.serverName).toBe('Mac Studio');
    expect(bySessionOrTask('deck_perm_main')?.serverName).toBe('Mac Studio');
    expect(bySessionOrTask('deck_sub_perm')?.serverName).toBe('Build Linux');
    expect(bySessionOrTask('tsk_1')?.serverName).toBe('Explicit Task Box');
    expect(bySessionOrTask('deck_run_main')?.serverName).toBe('Build Linux');
    // Unscoped item inherits selectedServerId ('srv-a') consistently with serverId attribution
    expect(bySessionOrTask('deck_unscoped')).toMatchObject({ serverId: 'srv-a', serverName: 'Mac Studio' });
    // Unknown serverId never borrows another server's name
    expect('serverName' in (bySessionOrTask('deck_unknown') ?? {})).toBe(false);

    // Without selectedServerId and without explicit serverId, never borrows a server name from servers map
    const noSelectionProj = buildLiveActivityProjection({
      servers: [{ id: 'srv-a', name: 'Mac Studio' }],
      visibleMainSessions: [{ name: 'deck_only', label: 'Only', state: 'running' }],
      subSessions: [],
      runningMain: [{ name: 'deck_only', label: 'Only', state: 'running' }],
      runningSubs: [],
      pendingQuestions: [],
    });
    expect('serverName' in noSelectionProj.activeItems[0]!).toBe(false);

    // 3. Forwarded cleanly through updateNativeProLiveActivity
    const { updateNativeProLiveActivity } = await import('../src/pro-extension.js');
    const updateLiveActivity = vi.fn(async () => undefined);
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { updateLiveActivity } },
    });
    await updateNativeProLiveActivity({
      runningCount: 1,
      waitingCount: 0,
      activeItems: [
        { label: 'Prod Task', state: 'running', serverId: 'srv-a', serverName: '  Mac   Studio  ' },
        { label: 'Blank Server', state: 'running', serverName: '   ' },
      ],
      updatedAt: 1234,
    });
    const forwarded = updateLiveActivity.mock.calls[0]![0] as { activeItems: Array<Record<string, unknown>> };
    expect(forwarded.activeItems).toEqual([
      { label: 'Prod Task', state: 'running', serverId: 'srv-a', serverName: 'Mac Studio' },
      { label: 'Blank Server', state: 'running' },
    ]);
  });

  it('never populates urgentPrompt from rework, blocked, awaiting_brain_decision, or paused tasks while keeping real questions and permission prompts', async () => {
    const { buildLiveActivityProjection } = await import('../../shared/live-activity.js');

    const reworkOnly = buildLiveActivityProjection({
      selectedServerId: 'srv-a',
      servers: [{ id: 'srv-a', name: 'Mac Studio' }],
      visibleMainSessions: [],
      subSessions: [],
      runningMain: [],
      runningSubs: [],
      pendingQuestions: [],
      activeTasks: [
        {
          serverId: 'srv-a',
          taskId: 'tsk_rwk',
          title: 'Fix RD Unlock',
          status: 'rework',
          round: 2,
          liveSummary: 'Round 2 REWORK in progress',
          lastAudit: { verb: 'REWORK', p0: 1, p1: 0, blocking: 'P0', summary: 'Found race condition' },
        },
      ],
    }, { includeKey: true });
    expect(reworkOnly.activeItems[0]).toMatchObject({
      taskId: 'tsk_rwk',
      state: 'running',
      stage: 'rework',
      round: 2,
      detail: 'Round 2 REWORK in progress',
      isAbnormal: true,
    });
    expect(reworkOnly.urgentPrompt).toBeUndefined();

    const internalOnly = buildLiveActivityProjection({
      selectedServerId: 'srv-a',
      servers: [{ id: 'srv-a', name: 'Mac Studio' }],
      visibleMainSessions: [],
      subSessions: [],
      runningMain: [],
      runningSubs: [],
      pendingQuestions: [],
      activeTasks: [
        { serverId: 'srv-a', taskId: 'tsk_dec', title: 'Brain Wait', status: 'awaiting_brain_decision', liveSummary: 'Waiting on Brain', needsAttention: true },
        { serverId: 'srv-a', taskId: 'tsk_blk', title: 'Blocked', status: 'blocked', liveSummary: 'Blocked internally', needsAttention: true },
        { serverId: 'srv-a', taskId: 'tsk_pau', title: 'Paused', status: 'paused', liveSummary: 'Manually paused' },
      ],
    });
    expect(internalOnly.urgentPrompt).toBeUndefined();

    const reworkWithQuestion = buildLiveActivityProjection({
      selectedServerId: 'srv-a',
      servers: [{ id: 'srv-a', name: 'Mac Studio' }],
      visibleMainSessions: [
        { serverId: 'srv-a', name: 'deck_q_main', label: 'Ask Session', agentType: 'claude-code-sdk', state: 'permission' },
      ],
      subSessions: [],
      runningMain: [],
      runningSubs: [],
      pendingQuestions: [
        { serverId: 'srv-a', sessionName: 'deck_q_main', questions: [{ header: 'Deploy', question: 'Proceed with deploy?' }] },
      ],
      activeTasks: [
        {
          serverId: 'srv-a',
          taskId: 'tsk_rwk',
          title: 'Fix RD Unlock',
          status: 'rework',
          round: 2,
          liveSummary: 'Round 2 REWORK in progress',
        },
      ],
    }, { includeKey: true });
    expect(reworkWithQuestion.urgentPrompt).toBe('Proceed with deploy?');

    const permissionOnly = buildLiveActivityProjection({
      selectedServerId: 'srv-a',
      visibleMainSessions: [
        { serverId: 'srv-a', name: 'deck_perm', label: 'Perm', agentType: 'claude-code-sdk', state: 'permission', detail: 'Allow Bash?', detailKind: 'user_prompt' },
      ],
      subSessions: [],
      runningMain: [],
      runningSubs: [],
      pendingQuestions: [],
    }, { locale: 'en' });
    expect(permissionOnly.urgentPrompt).toBe('Processing "Allow Bash?"');

    // A Brain session in `permission` without its own prompt detail MUST NOT borrow linked rework task progress into urgentPrompt.
    const permissionLinkedToRework = buildLiveActivityProjection({
      selectedServerId: 'srv-a',
      visibleMainSessions: [
        { serverId: 'srv-a', name: 'deck_brain_rwk', label: 'Brain', agentType: 'claude-code-sdk', state: 'permission' },
      ],
      subSessions: [],
      runningMain: [],
      runningSubs: [],
      pendingQuestions: [],
      activeTasks: [
        {
          serverId: 'srv-a',
          taskId: 'tsk_rwk_linked',
          title: 'Rework Task',
          status: 'rework',
          round: 2,
          brainSession: 'deck_brain_rwk',
          liveSummary: 'Auditing found a P0 race',
        },
      ],
    });
    expect(permissionLinkedToRework.urgentPrompt).toBeUndefined();

    // Ordinary runningMain with reply detail (with or without rework tasks) keeps detail on activeItems
    // and MUST NEVER populate urgentPrompt.
    const runningMainWithReply = buildLiveActivityProjection({
      selectedServerId: 'srv-a',
      visibleMainSessions: [
        { serverId: 'srv-a', name: 'deck_run_only', label: 'Runner', agentType: 'codex-sdk', state: 'running', detail: 'Checking test results', detailKind: 'reply' },
      ],
      subSessions: [],
      runningMain: [
        { serverId: 'srv-a', name: 'deck_run_only', label: 'Runner', agentType: 'codex-sdk', state: 'running', detail: 'Checking test results', detailKind: 'reply' },
      ],
      runningSubs: [],
      pendingQuestions: [],
      activeTasks: [
        { serverId: 'srv-a', taskId: 'tsk_rwk_run', title: 'Fix Bug', status: 'rework', round: 1, liveSummary: 'Retrying' },
      ],
    }, { includeKey: true });
    expect(runningMainWithReply.urgentPrompt).toBeUndefined();
    expect(runningMainWithReply.activeItems.find((i) => i.sessionName === 'deck_run_only')?.detail).toBe('Checking test results');
  });

  it('guards mid-switch unhydrated state, retains cross-server active Brains without duplication, and sets suppressCompletionAlert only on server switch', async () => {
    const {
      buildLiveActivityProjection,
      mergeCrossServerActiveBrains,
      shouldSuppressLiveActivityCompletionAlert,
    } = await import('../../shared/live-activity.js');
    const {
      shouldSkipNativeProLiveActivityUpdate,
      updateNativeProLiveActivity,
    } = await import('../src/pro-extension.js');

    // 1. Mid-switch hydration guard
    expect(shouldSkipNativeProLiveActivityUpdate('srv-b', false)).toBe(true);
    expect(shouldSkipNativeProLiveActivityUpdate('srv-b', true)).toBe(false);
    expect(shouldSkipNativeProLiveActivityUpdate(null, false)).toBe(false);
    expect(shouldSkipNativeProLiveActivityUpdate('   ', false)).toBe(false);

    // 2. Cross-server active/permission Brain retention when switching to idle Server B
    const globalBrains = [
      {
        serverId: 'srv-a',
        serverName: 'Alpha Box',
        sessionName: 'deck_alpha_brain',
        label: 'Alpha Brain',
        projectName: 'Alpha',
        agentType: 'claude-code-sdk',
        state: 'running',
      },
      {
        serverId: 'srv-c',
        serverName: 'Gamma Box',
        sessionName: 'deck_gamma_brain',
        label: 'Gamma Brain',
        projectName: 'Gamma',
        agentType: 'codex-sdk',
        state: 'permission',
      },
      {
        serverId: 'srv-d',
        serverName: 'Idle Box',
        sessionName: 'deck_idle_brain',
        label: 'Idle Brain',
        projectName: 'Idle',
        agentType: 'codex-sdk',
        state: 'idle',
      },
      {
        serverId: 'srv-a',
        serverName: 'Alpha Box',
        sessionName: 'deck_incog_brain',
        label: 'Secret Brain',
        projectName: 'Secret',
        agentType: 'claude-code-sdk',
        state: 'running',
      },
      {
        serverId: 'srv-b',
        serverName: 'Beta Box',
        sessionName: 'deck_beta_local',
        label: 'Beta Local',
        projectName: 'Beta',
        agentType: 'claude-code-sdk',
        state: 'running', // Stale global snapshot says running while selected server local state is idle!
      },
    ];

    const mergedOnServerB = mergeCrossServerActiveBrains({
      selectedServerId: 'srv-b',
      selectedMainSessions: [
        { name: 'deck_beta_local', label: 'Beta Local', project: 'Beta', agentType: 'claude-code-sdk', state: 'idle' },
      ],
      globalBrains,
      getBrainDetail: (serverId, sessionName) => (
        serverId === 'srv-a' && sessionName === 'deck_alpha_brain' ? 'Running cross-server build' : undefined
      ),
      isIncognitoSession: (serverId, sessionName) => serverId === 'srv-a' && sessionName === 'deck_incog_brain',
    });

    // Must not duplicate (srv-b, deck_beta_local), must keep local idle state, must skip idle & incognito brains
    expect(mergedOnServerB.map((s) => `${s.serverId}:${s.name}:${s.state}`)).toEqual([
      'srv-b:deck_beta_local:idle',
      'srv-a:deck_alpha_brain:running',
      'srv-c:deck_gamma_brain:permission',
    ]);

    const projOnServerB = buildLiveActivityProjection({
      selectedServerId: 'srv-b',
      visibleMainSessions: mergedOnServerB,
      subSessions: [],
      runningMain: mergedOnServerB.filter((s) => s.state === 'running'),
      runningSubs: [],
      pendingQuestions: [],
      globalBrains,
      serverNamesById: { 'srv-b': 'Beta Box' },
    });
    expect(projOnServerB.runningCount).toBe(1);
    expect(projOnServerB.waitingCount).toBe(1);
    expect(projOnServerB.activeItems).toEqual([
      {
        label: 'Gamma Brain',
        badge: 'cx',
        colorHex: '#d97706',
        state: 'waiting',
        stage: 'waiting',
        isAbnormal: true,
        serverId: 'srv-c',
        serverName: 'Gamma Box',
        sessionName: 'deck_gamma_brain',
      },
      {
        label: 'Alpha Brain',
        badge: 'cc',
        colorHex: '#7c3aed',
        state: 'running',
        detail: 'Running cross-server build',
        serverId: 'srv-a',
        serverName: 'Alpha Box',
        sessionName: 'deck_alpha_brain',
      },
    ]);

    // Deduplication check when selectedMainSessions already contains explicit serverId entries
    const dedupMerged = mergeCrossServerActiveBrains({
      selectedServerId: 'srv-b',
      selectedMainSessions: [
        { serverId: 'srv-a', name: 'deck_alpha_brain', label: 'Alpha Fresh', agentType: 'claude-code-sdk', state: 'idle' },
      ],
      globalBrains: [
        { serverId: 'srv-a', serverName: 'Alpha Box', sessionName: 'deck_alpha_brain', label: 'Alpha Brain', agentType: 'claude-code-sdk', state: 'running' },
      ],
    });
    expect(dedupMerged).toHaveLength(1);
    expect(dedupMerged[0]).toMatchObject({ serverId: 'srv-a', name: 'deck_alpha_brain', state: 'idle' });

    // 3. suppressCompletionAlert boundaries:
    // a) Initial app startup (null -> srv-a with 0 active) stays clean
    expect(shouldSuppressLiveActivityCompletionAlert(null, {
      serverId: 'srv-a',
      runningCount: 0,
      waitingCount: 0,
      activeItems: [],
    })).toBe(false);
    expect(shouldSuppressLiveActivityCompletionAlert(
      { serverId: null, runningCount: 0, waitingCount: 0, activeItems: [] },
      { serverId: 'srv-a', runningCount: 0, waitingCount: 0, activeItems: [] },
    )).toBe(false);

    // b) Server A (regular non-brain session running) -> idle Server B sets suppressCompletionAlert: true
    expect(shouldSuppressLiveActivityCompletionAlert(
      {
        serverId: 'srv-a',
        runningCount: 1,
        waitingCount: 0,
        activeItems: [{ serverId: 'srv-a' }],
      },
      {
        serverId: 'srv-b',
        runningCount: 0,
        waitingCount: 0,
        activeItems: [],
      },
    )).toBe(true);

    // c) Same-server real completion (Server A active -> Server A idle) MUST NOT suppress
    expect(shouldSuppressLiveActivityCompletionAlert(
      {
        serverId: 'srv-a',
        runningCount: 1,
        waitingCount: 0,
        activeItems: [{ serverId: 'srv-a' }],
      },
      {
        serverId: 'srv-a',
        runningCount: 0,
        waitingCount: 0,
        activeItems: [],
      },
    )).toBe(false);

    // d) Switching Server A -> Server B while cross-server Brain stays active does NOT suppress;
    //    subsequent genuine completion of Server A's Brain while on Server B does NOT suppress either
    expect(shouldSuppressLiveActivityCompletionAlert(
      { serverId: 'srv-a', runningCount: 1, waitingCount: 0, activeItems: [{ serverId: 'srv-a' }] },
      { serverId: 'srv-b', runningCount: 1, waitingCount: 0, activeItems: [{ serverId: 'srv-a' }] },
    )).toBe(false);
    expect(shouldSuppressLiveActivityCompletionAlert(
      { serverId: 'srv-b', runningCount: 1, waitingCount: 0, activeItems: [{ serverId: 'srv-a' }] },
      { serverId: 'srv-b', runningCount: 0, waitingCount: 0, activeItems: [] },
    )).toBe(false);

    // e) Switching Server A (where only Server C's cross-server Brain was active) -> Server B idle when Server C actually completes
    expect(shouldSuppressLiveActivityCompletionAlert(
      { serverId: 'srv-a', runningCount: 1, waitingCount: 0, activeItems: [{ serverId: 'srv-c' }] },
      { serverId: 'srv-b', runningCount: 0, waitingCount: 0, activeItems: [] },
    )).toBe(false);

    // 4. updateNativeProLiveActivity forwards suppressCompletionAlert only when true
    const updateLiveActivity = vi.fn(async () => undefined);
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { updateLiveActivity } },
    });
    await updateNativeProLiveActivity({
      runningCount: 0,
      waitingCount: 0,
      activeItems: [],
      suppressCompletionAlert: true,
      updatedAt: 2001,
    });
    expect(updateLiveActivity).toHaveBeenLastCalledWith({
      runningCount: 0,
      waitingCount: 0,
      activeItems: [],
      suppressCompletionAlert: true,
      updatedAt: 2001,
    });

    await updateNativeProLiveActivity({
      runningCount: 0,
      waitingCount: 0,
      activeItems: [],
      suppressCompletionAlert: false,
      updatedAt: 2002,
    });
    const lastPayload = updateLiveActivity.mock.calls[1]![0] as Record<string, unknown>;
    expect('suppressCompletionAlert' in lastPayload).toBe(false);

    // 5. Trims, clamps, and forwards focusedServerId / focusedSessionName while omitting blank values
    await updateNativeProLiveActivity({
      runningCount: 1,
      waitingCount: 0,
      activeItems: [],
      focusedServerId: '  srv-focus  ',
      focusedSessionName: '  deck_focus_main  ',
      updatedAt: 2003,
    });
    expect(updateLiveActivity).toHaveBeenLastCalledWith({
      runningCount: 1,
      waitingCount: 0,
      activeItems: [],
      focusedServerId: 'srv-focus',
      focusedSessionName: 'deck_focus_main',
      updatedAt: 2003,
    });

    await updateNativeProLiveActivity({
      runningCount: 1,
      waitingCount: 0,
      activeItems: [],
      focusedServerId: '   ',
      focusedSessionName: '',
      updatedAt: 2004,
    });
    const blankFocusPayload = updateLiveActivity.mock.calls[3]![0] as Record<string, unknown>;
    expect('focusedServerId' in blankFocusPayload).toBe(false);
    expect('focusedSessionName' in blankFocusPayload).toBe(false);

    const overlong = 'x'.repeat(200);
    await updateNativeProLiveActivity({
      runningCount: 1,
      waitingCount: 0,
      activeItems: [],
      focusedServerId: overlong,
      focusedSessionName: `  ${overlong}  `,
      updatedAt: 2005,
    });
    const clampedFocusPayload = updateLiveActivity.mock.calls[4]![0] as {
      focusedServerId?: string;
      focusedSessionName?: string;
    };
    expect(clampedFocusPayload.focusedServerId?.length).toBe(160);
    expect(clampedFocusPayload.focusedSessionName?.length).toBe(160);
  });
});

describe('summarizeTaskSummaryViaNativePro', () => {
  beforeEach(() => {
    resetNativeProTaskSummaryCacheForTesting();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    resetNativeProTaskSummaryCacheForTesting();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('fails open with cleaned fallback when native Pro or summarizeTaskSummary is absent', async () => {
    expect(isNativeProTaskSummarySupported()).toBe(false);
    const res1 = await summarizeTaskSummaryViaNativePro({
      taskId: 'tsk_1',
      title: 'Fix CI',
      rawText: 'Round 2 HEAD 7552e94b1b4f473876fca4979d901a99ee9dad76 Working tree clean; Fixed race condition',
    });
    expect(res1).toEqual({ summary: 'Fixed race condition', summarized: false });

    vi.stubGlobal('Capacitor', { isNativePlatform: () => true, Plugins: { ImcodesPro: {} } });
    expect(isNativeProTaskSummarySupported()).toBe(false);
    const res2 = await summarizeTaskSummaryViaNativePro({
      taskId: 'tsk_1',
      title: 'Fix CI',
      rawText: '第一轮审计 1009cbd43601f145a402b1e14c2fbf72eb6f2a6a。3项验收通过。',
    });
    expect(res2).toEqual({ summary: '3项验收通过。', summarized: false });
  });

  it('caches positive results by content fingerprint, deduplicates in-flight requests, and re-summarizes on change', async () => {
    let resolvePending: ((v: { summary?: string; summarized?: boolean }) => void) | null = null;
    const summarizeTaskSummary = vi.fn(async ({ rawText }: { rawText: string }) => {
      if (rawText.includes('slow-inflight') && !resolvePending) {
        return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
          resolvePending = resolve;
        });
      }
      return { summary: `Concise: ${rawText}`, summarized: true };
    });
    const summarizeLiveOverview = vi.fn(async () => ({ summary: 'Unstarved overview', summarized: true }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { summarizeTaskSummary, summarizeLiveOverview } },
    });

    expect(isNativeProTaskSummarySupported()).toBe(true);

    // Single-flight deduplication for concurrent identical calls
    const baseArgs = {
      taskId: 'tsk_cache',
      title: 'Cache test',
      rawText: 'slow-inflight details',
      status: 'in_audit',
      round: 1,
      locale: 'en-US',
    };
    const p1 = summarizeTaskSummaryViaNativePro(baseArgs);
    const p2 = summarizeTaskSummaryViaNativePro(baseArgs);
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(1);
    resolvePending!({ summary: 'Concise AI summary', summarized: true });
    expect(await p1).toEqual({ summary: 'Concise AI summary', summarized: true });
    expect(await p2).toEqual({ summary: 'Concise AI summary', summarized: true });

    // Cached repeat call & synchronous cache peek do NOT call plugin again
    expect(getCachedNativeProTaskSummary(baseArgs)).toBe('Concise AI summary');
    expect(await summarizeTaskSummaryViaNativePro(baseArgs)).toEqual({
      summary: 'Concise AI summary',
      summarized: true,
    });
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(1);

    // Changing round or rawText invalidates fingerprint and calls plugin again
    const nextRound = await summarizeTaskSummaryViaNativePro({ ...baseArgs, round: 2 });
    expect(nextRound).toEqual({ summary: 'Concise: slow-inflight details', summarized: true });
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(2);
  });

  it('bounds concurrency to 2 and does not positively cache failed or unsummarized responses', async () => {
    let active = 0;
    let maxActive = 0;
    const resolvers: Array<() => void> = [];
    const summarizeTaskSummary = vi.fn(async ({ taskId, rawText }: { taskId: string; rawText: string }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => resolvers.push(resolve));
      active -= 1;
      if (taskId === 'tsk_fail') return { summary: '', summarized: false };
      if (taskId === 'tsk_throw') throw new Error('model busy');
      return { summary: `AI:${rawText}`, summarized: true };
    });
    const summarizeLiveOverview = vi.fn(async () => ({ summary: 'Unstarved overview', summarized: true }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { summarizeTaskSummary, summarizeLiveOverview } },
    });

    const pending = [
      summarizeTaskSummaryViaNativePro({ taskId: 'tsk_a', title: 'A', rawText: 'Alpha task details' }),
      summarizeTaskSummaryViaNativePro({ taskId: 'tsk_b', title: 'B', rawText: 'Beta task details' }),
      summarizeTaskSummaryViaNativePro({ taskId: 'tsk_fail', title: 'C', rawText: 'Round 1 HEAD a1b2c3d4e5f6 clean, C text' }),
      summarizeTaskSummaryViaNativePro({ taskId: 'tsk_throw', title: 'D', rawText: 'Delta fallback text' }),
      summarizeTaskSummaryViaNativePro({ taskId: 'tsk_e', title: 'E', rawText: 'Epsilon text' }),
    ];

    // Wait for first 2 slots to enter
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    expect(maxActive).toBe(2);
    for (let i = 0; i < 5; i += 1) {
      await vi.waitFor(() => expect(resolvers.length).toBeGreaterThan(i));
      resolvers[i]!();
    }
    const results = await Promise.all(pending);
    expect(maxActive).toBe(2);
    expect(results[0]).toEqual({ summary: 'AI:Alpha task details', summarized: true });
    expect(results[2]).toEqual({ summary: 'C text', summarized: false });
    expect(results[3]).toEqual({ summary: 'Delta fallback text', summarized: false });
    expect(results[4]).toEqual({ summary: 'AI:Epsilon text', summarized: true });
    expect(getCachedNativeProTaskSummary({ taskId: 'tsk_fail', title: 'C', rawText: 'Round 1 HEAD a1b2c3d4e5f6 clean, C text' })).toBeNull();
    expect(getCachedNativeProTaskSummary({ taskId: 'tsk_throw', title: 'D', rawText: 'Delta fallback text' })).toBeNull();

    // Evicts oldest LRU entries beyond 128 without unbounded growth
    const lruPlugin = vi.fn(async ({ rawText }: { rawText: string }) => ({ summary: `S:${rawText}`, summarized: true }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { summarizeTaskSummary: lruPlugin } },
    });
    for (let i = 0; i < 130; i += 1) {
      await summarizeTaskSummaryViaNativePro({ taskId: `tsk_lru_${i}`, title: 'T', rawText: `Raw ${i}` });
    }
    expect(getCachedNativeProTaskSummary({ taskId: 'tsk_lru_0', title: 'T', rawText: 'Raw 0' })).toBeNull();
    expect(getCachedNativeProTaskSummary({ taskId: 'tsk_lru_129', title: 'T', rawText: 'Raw 129' })).toBe('S:Raw 129');
  });

  it('keeps native concurrency bound after JS 8s timeout, bounds wait queue, and isolates scope resets', async () => {
    vi.useFakeTimers();
    const pendingResolvers: Array<(v: { summary?: string; summarized?: boolean }) => void> = [];
    const summarizeTaskSummary = vi.fn(({ rawText }: { rawText: string }) => {
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        pendingResolvers.push(resolve);
      });
    });
    const summarizeLiveOverview = vi.fn(async () => ({ summary: 'Unstarved overview', summarized: true }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { summarizeTaskSummary, summarizeLiveOverview } },
    });

    // 2 hung native calls + 1 queued call
    const p1 = summarizeTaskSummaryViaNativePro({ taskId: 'tsk_hang_1', title: 'T1', rawText: 'First hung text' });
    const p2 = summarizeTaskSummaryViaNativePro({ taskId: 'tsk_hang_2', title: 'T2', rawText: 'Second hung text' });
    const p3 = summarizeTaskSummaryViaNativePro({ taskId: 'tsk_wait_3', title: 'T3', rawText: 'Queued fallback text' });

    expect(summarizeTaskSummary).toHaveBeenCalledTimes(2);

    // Advance past 8000ms timeout: all three return cleaned fallback, and p3 NEVER started a 3rd native call.
    await vi.advanceTimersByTimeAsync(8000);
    expect(await p1).toEqual({ summary: 'First hung text', summarized: false });
    expect(await p2).toEqual({ summary: 'Second hung text', summarized: false });
    expect(await p3).toEqual({ summary: 'Queued fallback text', summarized: false });
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(2);

    // Even after JS timeout, the 2 real native calls remain unsettled, so a 4th call must NOT start a 3rd native call.
    const p4 = summarizeTaskSummaryViaNativePro({ taskId: 'tsk_wait_4', title: 'T4', rawText: 'Fourth blocked text' });
    await vi.advanceTimersByTimeAsync(8000);
    expect(await p4).toEqual({ summary: 'Fourth blocked text', summarized: false });
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(2);

    // Once one old native call settles, a new call acquires the freed slot cleanly.
    pendingResolvers[0]!({ summary: 'Late settle 1', summarized: true });
    await Promise.resolve();
    await Promise.resolve();

    const p5 = summarizeTaskSummaryViaNativePro({ taskId: 'tsk_free_5', title: 'T5', rawText: 'Fifth active text' });
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(3);
    pendingResolvers[2]!({ summary: 'AI:Fifth active text', summarized: true });
    expect(await p5).toEqual({ summary: 'AI:Fifth active text', summarized: true });

    // Clean up second old native call before testing queue cap & reset isolation.
    pendingResolvers[1]!({ summary: 'Late settle 2', summarized: true });
    await Promise.resolve();

    // Queue overflow + reset isolation
    const queuedPromises: Array<Promise<{ summary: string; summarized: boolean }>> = [];
    const oldHang1 = summarizeTaskSummaryViaNativePro({ taskId: 'tsk_q_1', title: 'Q1', rawText: 'Q1 text' });
    const oldHang2 = summarizeTaskSummaryViaNativePro({ taskId: 'tsk_q_2', title: 'Q2', rawText: 'Q2 text' });
    for (let i = 0; i < 16; i += 1) {
      queuedPromises.push(summarizeTaskSummaryViaNativePro({ taskId: `tsk_queued_${i}`, title: 'Q', rawText: `Queued ${i}` }));
    }
    // 19th concurrent item exceeds queue cap (16) and fails open immediately without invoking plugin.
    const overflow = await summarizeTaskSummaryViaNativePro({ taskId: 'tsk_overflow', title: 'O', rawText: 'Overflow text' });
    expect(overflow).toEqual({ summary: 'Overflow text', summarized: false });
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(5); // 3 earlier + 2 new hung

    // Live overview has its own non-starvable lane and still runs immediately while card queue is saturated!
    expect(await summarizeLiveOverviewViaNativePro([{ label: 'Active', state: 'working' }], 'en')).toEqual({
      summary: 'Unstarved overview',
      summarized: true,
    });
    expect(summarizeLiveOverview).toHaveBeenCalledTimes(1);

    // Reset scope while 2 old calls are unsettled and 16 are queued: queued resolve fail-open immediately without calling plugin.
    resetNativeProTaskSummaryCacheForTesting();
    expect(await Promise.all(queuedPromises)).toEqual(
      Array.from({ length: 16 }, (_, i) => ({ summary: `Queued ${i}`, summarized: false })),
    );
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(5);

    // Settling old-epoch native calls must NOT corrupt the fresh scope's slot count (max 2 still holds).
    const new1 = summarizeTaskSummaryViaNativePro({ taskId: 'tsk_new_1', title: 'N1', rawText: 'New 1' });
    const new2 = summarizeTaskSummaryViaNativePro({ taskId: 'tsk_new_2', title: 'N2', rawText: 'New 2' });
    const new3 = summarizeTaskSummaryViaNativePro({ taskId: 'tsk_new_3', title: 'N3', rawText: 'New 3' });
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(7);

    // Settle oldHang1 and oldHang2 (indices 3 and 4): new3 MUST stay queued because new1 & new2 still hold both new-scope slots!
    pendingResolvers[3]!({ summary: 'Old 1', summarized: true });
    pendingResolvers[4]!({ summary: 'Old 2', summarized: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(7);

    // Settle new1 -> now new3 enters (call #8), then settle new2 & new3.
    pendingResolvers[5]!({ summary: 'AI:New 1', summarized: true });
    await vi.waitFor(() => expect(summarizeTaskSummary).toHaveBeenCalledTimes(8));
    pendingResolvers[6]!({ summary: 'AI:New 2', summarized: true });
    pendingResolvers[7]!({ summary: 'AI:New 3', summarized: true });
    expect(await oldHang1).toEqual({ summary: 'Q1 text', summarized: false });
    expect(await oldHang2).toEqual({ summary: 'Q2 text', summarized: false });
    expect(await new1).toEqual({ summary: 'AI:New 1', summarized: true });
    expect(await new2).toEqual({ summary: 'AI:New 2', summarized: true });
    expect(await new3).toEqual({ summary: 'AI:New 3', summarized: true });

    // Cancelling a queued request via AbortSignal removes it from waitQueue before invoking native and avoids failure cooldown
    const blockers = [
      summarizeTaskSummaryViaNativePro({ taskId: 'tsk_blk_1', title: 'B1', rawText: 'Blocker 1' }),
      summarizeTaskSummaryViaNativePro({ taskId: 'tsk_blk_2', title: 'B2', rawText: 'Blocker 2' }),
    ];
    const ac = new AbortController();
    const abortedQueued = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_aborted_q', title: 'AQ', rawText: 'Aborted queued text' },
      { signal: ac.signal },
    );
    ac.abort();
    expect(await abortedQueued).toEqual({ summary: 'Aborted queued text', summarized: false });

    // Re-requesting the same fingerprint right after abort still succeeds (no 30s cooldown written)
    const retriedAfterAbort = summarizeTaskSummaryViaNativePro({
      taskId: 'tsk_aborted_q',
      title: 'AQ',
      rawText: 'Aborted queued text',
    });
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(10); // 8 earlier + 2 blockers only
    pendingResolvers[8]!({ summary: 'AI:Blocker 1', summarized: true });
    pendingResolvers[9]!({ summary: 'AI:Blocker 2', summarized: true });
    await vi.advanceTimersByTimeAsync(1);
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(11);
    pendingResolvers[10]!({ summary: 'AI:Aborted retry OK', summarized: true });
    expect(await blockers[0]).toEqual({ summary: 'AI:Blocker 1', summarized: true });
    expect(await blockers[1]).toEqual({ summary: 'AI:Blocker 2', summarized: true });
    expect(await retriedAfterAbort).toEqual({ summary: 'AI:Aborted retry OK', summarized: true });
  });

  it('keeps same-fingerprint single-flight active past 8s timeout and 30s cooldown until native call settles', async () => {
    vi.useFakeTimers();
    let resolveHung: ((v: { summary?: string; summarized?: boolean }) => void) | null = null;
    const summarizeTaskSummary = vi.fn(({ taskId }: { taskId: string }) => {
      if (taskId === 'tsk_single_hung' && !resolveHung) {
        return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
          resolveHung = resolve;
        });
      }
      return Promise.resolve({ summary: `AI:${taskId}`, summarized: true });
    });
    const summarizeLiveOverview = vi.fn(async () => ({ summary: 'Unstarved overview', summarized: true }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { summarizeTaskSummary, summarizeLiveOverview } },
    });

    const hungArgs = {
      taskId: 'tsk_single_hung',
      title: 'Single hung',
      rawText: 'Hung native request text',
      status: 'working',
      round: 1,
      locale: 'en-US',
    };

    const p1 = summarizeTaskSummaryViaNativePro(hungArgs);
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(1);

    // 8s UI timeout falls back cleanly without removing same-key native single-flight.
    await vi.advanceTimersByTimeAsync(8000);
    expect(await p1).toEqual({ summary: 'Hung native request text', summarized: false });

    // Advance past 30s cooldown while the hung native promise is still unsettled:
    // re-requesting the exact same key must NOT start a second native call.
    await vi.advanceTimersByTimeAsync(30_001);
    const pSamePastCooldown = await summarizeTaskSummaryViaNativePro(hungArgs);
    expect(pSamePastCooldown).toEqual({ summary: 'Hung native request text', summarized: false });
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(1);

    // Meanwhile the second concurrency slot remains free for a different key.
    const pOther = await summarizeTaskSummaryViaNativePro({
      taskId: 'tsk_other_slot',
      title: 'Other',
      rawText: 'Second slot text',
    });
    expect(pOther).toEqual({ summary: 'AI:tsk_other_slot', summarized: true });
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(2);

    // Once the hung native call finally settles, the same key can be re-requested cleanly.
    resolveHung!({ summary: 'Late unused summary', summarized: true });
    await Promise.resolve();
    await Promise.resolve();
    const pAfterSettle = await summarizeTaskSummaryViaNativePro(hungArgs);
    expect(pAfterSettle).toEqual({ summary: 'AI:tsk_single_hung', summarized: true });
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(3);
  });

  it('supports getNativeProStatus, openNativeProTrialGuide, summarizeLiveOverviewViaNativePro, and unlocked/active entitlement payloads', async () => {
    expect(resolveProUnlockedFromPayload({ unlocked: true })).toBe(true);
    expect(resolveProUnlockedFromPayload({ active: true })).toBe(true);
    expect(resolveProUnlockedFromPayload({ unlocked: false, active: true })).toBe(false);
    expect(resolveProUnlockedFromPayload(null)).toBe(false);

    // 1. Legacy plugin missing getProStatus fails closed (verified: false) and falls back from openTrialGuide -> openPaywall
    const legacyPaywall = vi.fn(async () => ({ unlocked: false }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          openPaywall: legacyPaywall,
        },
      },
    });
    expect(await getNativeProStatus()).toEqual({ unlocked: false, isTrialEligible: false, verified: false });
    expect(await openNativeProTrialGuide('zh-CN')).toEqual({ unlocked: false });
    expect(legacyPaywall).toHaveBeenCalledWith({ reason: 'trial_onboarding' });
    expect(isNativeProLiveOverviewSupported()).toBe(false);
    expect(getCachedNativeProLiveOverview([{ label: 'Worker', state: 'running' }], 'zh-CN')).toBeNull();
    expect(await summarizeLiveOverviewViaNativePro([{ label: 'Worker', state: 'running' }], 'zh-CN')).toEqual({
      summary: '',
      summarized: false,
    });

    // applyProEntitlementEvent must not infer verified:true from false events or non-Pro from empty payload
    const initialUnverified = { unlocked: false, isTrialEligible: false, verified: false };
    expect(applyProEntitlementEvent(initialUnverified, {})).toBe(initialUnverified);
    expect(applyProEntitlementEvent(initialUnverified, { unlocked: false })).toEqual({
      unlocked: false,
      isTrialEligible: false,
      verified: false,
    });
    expect(applyProEntitlementEvent(initialUnverified, { active: false })).toEqual({
      unlocked: false,
      isTrialEligible: false,
      verified: false,
    });
    expect(applyProEntitlementEvent(initialUnverified, { unlocked: true })).toEqual({
      unlocked: true,
      isTrialEligible: false,
      verified: false,
    });

    // 2. Plugin returning verified=false or omitting verified fails closed (verified=false)
    const getProStatus = vi.fn(async () => ({ unlocked: false, verified: false, isTrialEligible: true }));
    const openTrialGuide = vi.fn(async () => ({ unlocked: false, dismissed: true }));
    const summarizeLiveOverview = vi.fn(async ({ items, locale }: { items: Array<{ round?: number; isAbnormal?: boolean }>; locale?: string }) => ({
      summary: `${locale ?? 'en'}: ${items.length} active (r=${items[0]?.round ?? 0}, ab=${Boolean(items[0]?.isAbnormal)})`,
      summarized: true,
    }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus,
          openTrialGuide,
          summarizeLiveOverview,
        },
      },
    });
    resetNativeProTaskSummaryCacheForTesting();

    expect(await getNativeProStatus()).toEqual({
      unlocked: false,
      isTrialEligible: true,
      verified: false,
    });

    getProStatus.mockResolvedValueOnce({
      unlocked: false,
      isTrialEligible: true,
    });
    expect(await getNativeProStatus()).toEqual({
      unlocked: false,
      isTrialEligible: true,
      verified: false,
    });

    // Verified without explicit unlocked/active boolean fails closed
    getProStatus.mockResolvedValueOnce({
      verified: true,
      isTrialEligible: true,
    } as unknown as { unlocked?: boolean; verified?: boolean; isTrialEligible?: boolean });
    expect(await getNativeProStatus()).toEqual({ unlocked: false, isTrialEligible: false, verified: false });

    getProStatus.mockResolvedValueOnce({
      unlocked: 'yes',
      verified: true,
    } as unknown as { unlocked?: boolean; verified?: boolean });
    expect(await getNativeProStatus()).toEqual({ unlocked: false, isTrialEligible: false, verified: false });

    expect(
      applyProEntitlementEvent(
        { unlocked: false, isTrialEligible: false, verified: false },
        { verified: true },
      ),
    ).toEqual({ unlocked: false, isTrialEligible: false, verified: false });

    getProStatus.mockResolvedValueOnce({
      unlocked: false,
      isTrialEligible: true,
      trialPeriodLabel: '14-day trial',
      verified: true,
    });
    expect(await getNativeProStatus()).toEqual({
      unlocked: false,
      isTrialEligible: true,
      trialPeriodLabel: '14-day trial',
      verified: true,
    });

    getProStatus.mockRejectedValueOnce(new Error('storekit unavailable'));
    expect(await getNativeProStatus()).toEqual({ unlocked: false, isTrialEligible: false, verified: false });

    expect(await openNativeProTrialGuide('ja')).toEqual({ unlocked: false, dismissed: true });
    expect(openTrialGuide).toHaveBeenCalledWith({ locale: 'ja' });

    // 3. summarizeLiveOverviewViaNativePro caches by full meaningful fields (including round & isAbnormal) + locale
    const round1Item = {
      taskId: 't1',
      sessionName: 'deck_m1',
      label: 'Main',
      state: 'running' as const,
      stage: 'rework' as const,
      round: 1,
      detail: 'Fix bug',
      isAbnormal: false,
    };
    const round2Item = { ...round1Item, round: 2 };
    const abnormalItem = { ...round2Item, isAbnormal: true };
    expect(buildLiveOverviewFingerprint([round1Item], 'en')).not.toBe(
      buildLiveOverviewFingerprint([round1Item], 'zh-CN'),
    );
    expect(buildLiveOverviewFingerprint([round1Item], 'en')).not.toBe(
      buildLiveOverviewFingerprint([round2Item], 'en'),
    );
    expect(buildLiveOverviewFingerprint([round2Item], 'en')).not.toBe(
      buildLiveOverviewFingerprint([abnormalItem], 'en'),
    );

    expect(isNativeProLiveOverviewSupported()).toBe(true);
    expect(getCachedNativeProLiveOverview([round1Item], 'en')).toBeNull();
    expect(await summarizeLiveOverviewViaNativePro([round1Item], 'en')).toEqual({
      summary: 'en: 1 active (r=1, ab=false)',
      summarized: true,
    });
    expect(getCachedNativeProLiveOverview([round1Item], 'en')).toBe('en: 1 active (r=1, ab=false)');
    expect(await summarizeLiveOverviewViaNativePro([round1Item], 'en')).toEqual({
      summary: 'en: 1 active (r=1, ab=false)',
      summarized: true,
    });
    expect(summarizeLiveOverview).toHaveBeenCalledTimes(1);

    // Changing only round triggers a fresh native summary despite identical stage & detail
    expect(await summarizeLiveOverviewViaNativePro([round2Item], 'en')).toEqual({
      summary: 'en: 1 active (r=2, ab=false)',
      summarized: true,
    });
    expect(summarizeLiveOverview).toHaveBeenCalledTimes(2);

    // Changing only isAbnormal triggers a fresh native summary despite identical stage, round, & detail
    expect(await summarizeLiveOverviewViaNativePro([abnormalItem], 'en')).toEqual({
      summary: 'en: 1 active (r=2, ab=true)',
      summarized: true,
    });
    expect(summarizeLiveOverview).toHaveBeenCalledTimes(3);

    summarizeLiveOverview.mockRejectedValueOnce(new Error('ai busy'));
    expect(
      await summarizeLiveOverviewViaNativePro([{ label: 'Worker 2', state: 'waiting' }], 'fr'),
    ).toEqual({ summary: '', summarized: false });

    // Timeout fallback for summarizeLiveOverviewViaNativePro
    vi.useFakeTimers();
    summarizeLiveOverview.mockImplementationOnce(() => new Promise(() => {}));
    const timedOut = summarizeLiveOverviewViaNativePro([{ label: 'Hung', state: 'running' }], 'de');
    await vi.advanceTimersByTimeAsync(8000);
    await expect(timedOut).resolves.toEqual({ summary: '', summarized: false });
    vi.useRealTimers();

    // Optional maxSummaryCharacters hint forwards cleanly without changing fingerprint callers
    await expect(
      summarizeLiveOverviewViaNativePro([{ label: 'Expanded', state: 'running' }], 'en', { maxSummaryCharacters: 280 }),
    ).resolves.toEqual({
      summary: 'en: 1 active (r=0, ab=false)',
      summarized: true,
    });
    expect(summarizeLiveOverview).toHaveBeenLastCalledWith({
      items: [{ label: 'Expanded', state: 'running' }],
      locale: 'en',
      maxSummaryCharacters: 280,
    });
  });

  it('keeps awaiting_brain_decision and task-pair blocked/needs_input out of waitingCount and waiting alerts while preserving rework stage and real ask.question alerts', async () => {
    const { normalizeLiveActivityTaskState } = await import('../../shared/live-activity.js');

    for (const tc of [
      { status: 'awaiting_brain_decision', flags: [], needsAttention: true },
      { status: 'blocked', flags: [], needsAttention: true },
      { status: 'needs_input', flags: [], needsAttention: false },
      { status: 'needs_decision', flags: ['blocked'], needsAttention: true },
      { status: 'working', flags: ['blocked'], needsAttention: false },
      { status: 'working', flags: ['executor_silent'], needsAttention: true },
    ]) {
      expect(normalizeLiveActivityTaskState(tc)).toEqual({
        state: 'running',
        stage: 'working',
        isAbnormal: false,
        priority: 4,
      });
    }

    for (const tc of [
      { status: 'rework', flags: ['needs_input'], needsAttention: true },
      { status: 'rework', flags: ['executor_silent'], needsAttention: true },
    ]) {
      expect(normalizeLiveActivityTaskState(tc)).toEqual({
        state: 'running',
        stage: 'rework',
        isAbnormal: true,
        priority: 2,
      });
    }

    const projection = buildLiveActivityProjection({
      selectedServerId: 'srv-a',
      visibleMainSessions: [],
      subSessions: [],
      runningMain: [],
      runningSubs: [],
      pendingQuestions: [],
      activeTasks: [
        { serverId: 'srv-a', taskId: 'tsk_dec', title: 'Awaiting Merge', status: 'awaiting_brain_decision', needsAttention: true },
        { serverId: 'srv-a', taskId: 'tsk_blk', title: 'Internal Blocker', status: 'blocked', flags: ['blocked'], needsAttention: true },
        { serverId: 'srv-a', taskId: 'tsk_ni', title: 'Needs Input', status: 'needs_input', flags: ['needs_input'], needsAttention: true },
      ],
    }, { includeKey: true });

    expect(projection.waitingCount).toBe(0);
    expect(projection.runningCount).toBe(3);
    expect(projection.attentionItem).toBeUndefined();
    expect(projection.urgentPrompt).toBeUndefined();
    for (const id of ['tsk_dec', 'tsk_blk', 'tsk_ni']) {
      const item = projection.activeItems.find((entry) => entry.taskId === id);
      expect(item).toMatchObject({ state: 'running', stage: 'working' });
      expect(item?.isAbnormal).toBeUndefined();
    }

    // Real user question still populates waitingCount=1, attentionItem, and urgentPrompt even alongside awaiting_brain_decision
    const withRealQuestion = buildLiveActivityProjection({
      selectedServerId: 'srv-a',
      visibleMainSessions: [{ serverId: 'srv-a', name: 'deck_m_brain', label: 'Main Brain', agentType: 'codex-sdk', state: 'permission' }],
      subSessions: [],
      runningMain: [],
      runningSubs: [],
      pendingQuestions: [{ serverId: 'srv-a', sessionName: 'deck_m_brain', questions: [{ question: 'Proceed with user prompt?' }] }],
      activeTasks: [
        { serverId: 'srv-a', taskId: 'tsk_dec', title: 'Awaiting Merge', status: 'awaiting_brain_decision', needsAttention: true },
      ],
    }, { includeKey: true });
    expect(withRealQuestion.waitingCount).toBe(1);
    expect(withRealQuestion.urgentPrompt).toBe('Proceed with user prompt?');
    expect(withRealQuestion.attentionItem).toMatchObject({ state: 'waiting', stage: 'waiting', sessionName: 'deck_m_brain' });
  });

  it('schedules high priority ahead of queued low priority in serial pool, evicts low tail when full, and skips cooldown on aborted low requests', async () => {
    vi.useFakeTimers();
    const invokeOrder: string[] = [];
    const pendingByTask = new Map<string, (v: { summary?: string; summarized?: boolean }) => void>();
    const summarizeTaskSummary = vi.fn(({ taskId }: { taskId: string }) => {
      invokeOrder.push(taskId);
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        pendingByTask.set(taskId, resolve);
      });
    });
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { summarizeTaskSummary } },
    });

    // 1. Hold 1-slot serial pool with active low-priority call, queue 2 low waiters then 2 high waiters
    const lowActive = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_low_active', title: 'L0', rawText: 'Low active' },
      { serial: true, priority: 'low' },
    );
    const lowW1 = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_low_w1', title: 'L1', rawText: 'Low w1' },
      { serial: true, priority: 'low' },
    );
    const lowW2 = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_low_w2', title: 'L2', rawText: 'Low w2' },
      { serial: true, priority: 'low' },
    );
    const highW1 = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_high_w1', title: 'H1', rawText: 'High w1' },
      { serial: true, priority: 'high' },
    );
    const highW2 = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_high_w2', title: 'H2', rawText: 'High w2' },
      { serial: true, priority: 'high' },
    );
    expect(invokeOrder).toEqual(['tsk_low_active']);

    pendingByTask.get('tsk_low_active')!({ summary: 'AI:L0', summarized: true });
    await vi.waitFor(() => expect(pendingByTask.has('tsk_high_w1')).toBe(true));
    pendingByTask.get('tsk_high_w1')!({ summary: 'AI:H1', summarized: true });
    await vi.waitFor(() => expect(pendingByTask.has('tsk_high_w2')).toBe(true));
    pendingByTask.get('tsk_high_w2')!({ summary: 'AI:H2', summarized: true });
    await vi.waitFor(() => expect(pendingByTask.has('tsk_low_w1')).toBe(true));
    pendingByTask.get('tsk_low_w1')!({ summary: 'AI:L1', summarized: true });
    await vi.waitFor(() => expect(pendingByTask.has('tsk_low_w2')).toBe(true));
    pendingByTask.get('tsk_low_w2')!({ summary: 'AI:L2', summarized: true });

    expect(await Promise.all([lowActive, lowW1, lowW2, highW1, highW2])).toEqual([
      { summary: 'AI:L0', summarized: true },
      { summary: 'AI:L1', summarized: true },
      { summary: 'AI:L2', summarized: true },
      { summary: 'AI:H1', summarized: true },
      { summary: 'AI:H2', summarized: true },
    ]);
    expect(invokeOrder).toEqual(['tsk_low_active', 'tsk_high_w1', 'tsk_high_w2', 'tsk_low_w1', 'tsk_low_w2']);

    // 2. When waitQueue is full (16) with low-priority items, a high-priority item evicts the tail low waiter without cooldown
    invokeOrder.length = 0;
    pendingByTask.clear();
    const capActive = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_cap_active', title: 'CA', rawText: 'Cap active' },
      { serial: true, priority: 'low' },
    );
    const capWaiters = Array.from({ length: 16 }, (_, i) => summarizeTaskSummaryViaNativePro(
      { taskId: `tsk_cap_low_${i}`, title: `CL${i}`, rawText: `Cap low ${i}` },
      { serial: true, priority: 'low' },
    ));
    const highEvictor = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_high_evictor', title: 'HE', rawText: 'High evictor' },
      { serial: true, priority: 'high' },
    );
    expect(await capWaiters[15]).toEqual({ summary: 'Cap low 15', summarized: false });

    pendingByTask.get('tsk_cap_active')!({ summary: 'AI:CA', summarized: true });
    await vi.waitFor(() => expect(pendingByTask.has('tsk_high_evictor')).toBe(true));
    pendingByTask.get('tsk_high_evictor')!({ summary: 'AI:HE', summarized: true });
    expect(await capActive).toEqual({ summary: 'AI:CA', summarized: true });
    expect(await highEvictor).toEqual({ summary: 'AI:HE', summarized: true });

    for (let i = 0; i < 15; i += 1) {
      await vi.waitFor(() => expect(pendingByTask.has(`tsk_cap_low_${i}`)).toBe(true));
      pendingByTask.get(`tsk_cap_low_${i}`)!({ summary: `AI:CL${i}`, summarized: true });
      expect(await capWaiters[i]).toEqual({ summary: `AI:CL${i}`, summarized: true });
    }

    // Evicted low waiter #15 did NOT enter cooldown and can immediately run when retried
    const retryEvicted = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_cap_low_15', title: 'CL15', rawText: 'Cap low 15' },
      { serial: true, priority: 'low' },
    );
    await vi.waitFor(() => expect(pendingByTask.has('tsk_cap_low_15')).toBe(true));
    pendingByTask.get('tsk_cap_low_15')!({ summary: 'AI:CL15', summarized: true });
    expect(await retryEvicted).toEqual({ summary: 'AI:CL15', summarized: true });

    // 3. Aborting an in-flight low-priority call that settles with summarized: false does NOT trigger 30s cooldown
    const acInFlight = new AbortController();
    const abortedInFlight = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_abort_inflight_low', title: 'AIL', rawText: 'Aborted in-flight low' },
      { serial: true, priority: 'low', signal: acInFlight.signal },
    );
    await vi.waitFor(() => expect(pendingByTask.has('tsk_abort_inflight_low')).toBe(true));
    acInFlight.abort();
    pendingByTask.get('tsk_abort_inflight_low')!({ summarized: false });
    expect(await abortedInFlight).toEqual({ summary: 'Aborted in-flight low', summarized: false });

    const retryAfterInFlightAbort = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_abort_inflight_low', title: 'AIL', rawText: 'Aborted in-flight low' },
      { serial: true, priority: 'low' },
    );
    await vi.waitFor(() => expect(summarizeTaskSummary.mock.calls.filter(([a]) => (a as { taskId: string }).taskId === 'tsk_abort_inflight_low')).toHaveLength(2));
    pendingByTask.get('tsk_abort_inflight_low')!({ summary: 'AI:Recovered', summarized: true });
    expect(await retryAfterInFlightAbort).toEqual({ summary: 'AI:Recovered', summarized: true });

    // 4a. Waiting behind a slow in-flight low call (5s) does NOT truncate high-priority execution timeout budget (full 8s after slot grant).
    const slowLow = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_slow_low', title: 'SL', rawText: 'Slow low text' },
      { serial: true, priority: 'low' },
    );
    const highBehindSlow = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_high_behind_slow', title: 'HBS', rawText: 'High behind slow' },
      { serial: true, priority: 'high' },
    );
    await vi.advanceTimersByTimeAsync(5000);
    // Still unresolved: highBehindSlow has NOT overlapped into native (single-slot mutual exclusion).
    expect(pendingByTask.has('tsk_high_behind_slow')).toBe(false);
    pendingByTask.get('tsk_slow_low')!({ summary: 'AI:Slow low', summarized: true });
    expect(await slowLow).toEqual({ summary: 'AI:Slow low', summarized: true });

    // High immediately acquires slot and gets a fresh 8s execution budget (survives 5s more -> t=10s > initial 8s).
    await vi.waitFor(() => expect(pendingByTask.has('tsk_high_behind_slow')).toBe(true));
    await vi.advanceTimersByTimeAsync(5000);
    pendingByTask.get('tsk_high_behind_slow')!({ summary: 'AI:High full budget', summarized: true });
    expect(await highBehindSlow).toEqual({ summary: 'AI:High full budget', summarized: true });

    // 4b. If a hung low call forces a bounded high waiter (no waitForSlotUntilAborted) to reject at 8s, the high key is NOT cooled down for 30s.
    const hungLow = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_hung_low', title: 'HL', rawText: 'Hung low text' },
      { serial: true, priority: 'low' },
    );
    const rejectedHigh = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_rejected_high', title: 'RH', rawText: 'Rejected high text' },
      { serial: true, priority: 'high' },
    );
    await vi.advanceTimersByTimeAsync(8000);
    expect(await hungLow).toEqual({ summary: 'Hung low text', summarized: false });
    expect(await rejectedHigh).toEqual({ summary: 'Rejected high text', summarized: false });
    pendingByTask.get('tsk_hung_low')!({ summarized: false });
    await Promise.resolve();
    await Promise.resolve();
    const retryRejectedHigh = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_rejected_high', title: 'RH', rawText: 'Rejected high text' },
      { serial: true, priority: 'high' },
    );
    await vi.waitFor(() => expect(pendingByTask.has('tsk_rejected_high')).toBe(true));
    pendingByTask.get('tsk_rejected_high')!({ summary: 'AI:High immediate retry', summarized: true });
    expect(await retryRejectedHigh).toEqual({ summary: 'AI:High immediate retry', summarized: true });

    // 4c. Cancellable high waiter with waitForSlotUntilAborted remains queued past 8s, auto-acquires when slow low call settles at 10s,
    // and still dequeues immediately if its AbortSignal fires.
    const hungLow2 = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_hung_low_2', title: 'HL2', rawText: 'Hung low 2 text' },
      { serial: true, priority: 'low' },
    );
    const persistHighAc = new AbortController();
    const persistHigh = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_persist_high', title: 'PH', rawText: 'Persistent high text' },
      { serial: true, priority: 'high', signal: persistHighAc.signal, waitForSlotUntilAborted: true },
    );
    const abortHighAc = new AbortController();
    const abortHigh = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_abort_persist_high', title: 'APH', rawText: 'Aborted persistent high' },
      { serial: true, priority: 'high', signal: abortHighAc.signal, waitForSlotUntilAborted: true },
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await hungLow2).toEqual({ summary: 'Hung low 2 text', summarized: false });
    expect(pendingByTask.has('tsk_persist_high')).toBe(false);
    abortHighAc.abort();
    expect(await abortHigh).toEqual({ summary: 'Aborted persistent high', summarized: false });

    pendingByTask.get('tsk_hung_low_2')!({ summarized: false });
    await vi.waitFor(() => expect(pendingByTask.has('tsk_persist_high')).toBe(true));
    expect(pendingByTask.has('tsk_abort_persist_high')).toBe(false);
    pendingByTask.get('tsk_persist_high')!({ summary: 'AI:Persist high settled', summarized: true });
    expect(await persistHigh).toEqual({ summary: 'AI:Persist high settled', summarized: true });
  });

  it('notifies subscribers on cache writes and prewarms silently with low priority and dedupe', async () => {
    const summarizeTaskSummary = vi.fn(async (args: { taskId: string; rawText: string }) => ({
      summary: `AI:${args.taskId}:${args.rawText}`,
      summarized: true,
    }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true })),
          summarizeTaskSummary,
        },
      },
    });

    const events: number[] = [];
    const unsubscribe = subscribeNativeProTaskSummaryCache(() => {
      events.push(Date.now());
    });

    const args = {
      taskId: 'tsk_prewarm_1',
      title: 'Fix auth retry',
      rawText: 'Round 1 REWORK at HEAD 0123456789abcdef0123456789abcdef01234567. Missing session check.',
      status: 'rework',
      round: 1,
      locale: 'en-US',
    };
    prewarmNativeProTaskSummary(args);
    prewarmNativeProTaskSummary(args);

    await vi.waitFor(() => expect(events.length).toBe(1));
    expect(summarizeTaskSummary).toHaveBeenCalledTimes(1);
    expect(getCachedNativeProTaskSummary(args)).toBe(`AI:tsk_prewarm_1:${args.rawText}`);

    unsubscribe();
    prewarmNativeProTaskSummary({ ...args, round: 2, rawText: 'Round 2 PASS' });
    await vi.waitFor(() => expect(summarizeTaskSummary).toHaveBeenCalledTimes(2));
    expect(events.length).toBe(1);
  });

  it('tracks cached Pro unlock fail-closed and invalidates on entitlement change event', async () => {
    const getProStatus = vi.fn(async () => ({ unlocked: false, verified: false }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus,
          summarizeTaskSummary: vi.fn(),
        },
      },
    });

    expect(await isNativeProUnlocked()).toBe(false);
    expect(await isNativeProUnlocked()).toBe(false);
    expect(getProStatus).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, {
      detail: { unlocked: true, active: true },
    }));
    expect(await isNativeProUnlocked()).toBe(true);

    window.dispatchEvent(new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, {
      detail: { unlocked: false, active: false },
    }));
    expect(await isNativeProUnlocked()).toBe(false);
  });

  it('discards stale getProStatus() unlocked=true response when lock event arrived while pending', async () => {
    let resolvePendingStatus: ((val: { unlocked: boolean; verified: boolean }) => void) | null = null;
    const summarizeTaskSummary = vi.fn(async () => ({ summary: 'AI:should-not-run', summarized: true }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(
            () => new Promise<{ unlocked: boolean; verified: boolean }>((resolve) => {
              resolvePendingStatus = resolve;
            }),
          ),
          summarizeTaskSummary,
        },
      },
    });

    const pendingUnlockCheck = isNativeProUnlocked();
    expect(resolvePendingStatus).not.toBeNull();
    window.dispatchEvent(new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, {
      detail: { unlocked: false, active: false },
    }));
    resolvePendingStatus!({ unlocked: true, verified: true });

    expect(await pendingUnlockCheck).toBe(false);
    expect(await isNativeProUnlocked()).toBe(false);
    prewarmNativeProTaskSummary({
      taskId: 'tsk_stale_race',
      title: 'Stale Race',
      rawText: 'Should be rejected after lock event',
      status: 'rework',
      round: 1,
      locale: 'en-US',
    });
    await Promise.resolve();
    expect(summarizeTaskSummary).not.toHaveBeenCalled();
  });

  it('prewarms with high priority ahead of queued low-priority calls and retries after cooldown expires', async () => {
    vi.useFakeTimers();
    const callOrder: string[] = [];
    const resolvers = new Map<string, (res: { summary?: string; summarized?: boolean }) => void>();
    let failPrewarmOnce = true;

    const summarizeTaskSummary = vi.fn((args: { taskId: string; rawText: string }) => {
      callOrder.push(args.taskId);
      if (args.taskId === 'tsk_pw_retry' && failPrewarmOnce) {
        failPrewarmOnce = false;
        return Promise.resolve({ summarized: false });
      }
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        resolvers.set(args.taskId, resolve);
      });
    });

    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true })),
          summarizeTaskSummary,
        },
      },
    });
    expect(await isNativeProUnlocked()).toBe(true);

    // Active low + queued low -> high-priority prewarm jumps ahead of queued low.
    const activeLow = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_active_low', title: 'Active', rawText: 'Active low job' },
      { serial: true, priority: 'low' },
    );
    const queuedLow = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_queued_low', title: 'Queued', rawText: 'Queued low job' },
      { serial: true, priority: 'low' },
    );
    const prewarmHighArgs = {
      taskId: 'tsk_pw_high',
      title: 'Rework',
      rawText: 'Rework high priority summary',
      status: 'rework',
      round: 1,
      locale: 'en-US',
    };
    prewarmNativeProTaskSummary(prewarmHighArgs);

    await vi.waitFor(() => expect(callOrder).toEqual(['tsk_active_low']));
    resolvers.get('tsk_active_low')!({ summary: 'AI:low1', summarized: true });
    expect(await activeLow).toEqual({ summary: 'AI:low1', summarized: true });

    await vi.waitFor(() => expect(callOrder).toEqual(['tsk_active_low', 'tsk_pw_high']));
    resolvers.get('tsk_pw_high')!({ summary: 'AI:high-prewarm', summarized: true });
    await vi.waitFor(() => expect(getCachedNativeProTaskSummary(prewarmHighArgs)).toBe('AI:high-prewarm'));

    await vi.waitFor(() => expect(callOrder).toEqual(['tsk_active_low', 'tsk_pw_high', 'tsk_queued_low']));
    resolvers.get('tsk_queued_low')!({ summary: 'AI:low2', summarized: true });
    expect(await queuedLow).toEqual({ summary: 'AI:low2', summarized: true });

    // Failed prewarm enters cooldown cleanly without permanent blacklist and succeeds after 30s.
    const retryArgs = {
      taskId: 'tsk_pw_retry',
      title: 'Retry',
      rawText: 'Transient failure text',
      status: 'rework',
      round: 1,
      locale: 'en-US',
    };
    prewarmNativeProTaskSummary(retryArgs);
    await vi.waitFor(() => expect(callOrder.filter((id) => id === 'tsk_pw_retry')).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(10_000);
    prewarmNativeProTaskSummary(retryArgs);
    expect(callOrder.filter((id) => id === 'tsk_pw_retry')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(21_000);
    prewarmNativeProTaskSummary(retryArgs);
    await vi.waitFor(() => expect(callOrder.filter((id) => id === 'tsk_pw_retry')).toHaveLength(2));
    resolvers.get('tsk_pw_retry')!({ summary: 'AI:recovered-after-cooldown', summarized: true });
    await vi.waitFor(() => expect(getCachedNativeProTaskSummary(retryArgs)).toBe('AI:recovered-after-cooldown'));
  });

  it('aborts queued prewarm when Pro is revoked mid-wait while holding running physical slot until settle, and fails closed on unknown status', async () => {
    const calls: string[] = [];
    const resolvers = new Map<string, (res: { summary?: string; summarized?: boolean }) => void>();
    const summarizeTaskSummary = vi.fn((args: { taskId: string }) => {
      calls.push(args.taskId);
      return new Promise<{ summary?: string; summarized?: boolean }>((resolve) => {
        resolvers.set(args.taskId, resolve);
      });
    });

    // 1. Unknown/unexplicit entitlement (`{ verified: true }`) fails closed even when called directly.
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(async () => ({ verified: true })),
          summarizeTaskSummary,
        },
      },
    });
    prewarmNativeProTaskSummary({
      taskId: 'tsk_unknown_status',
      title: 'Unknown',
      rawText: 'Unknown status must fail closed',
      status: 'rework',
      round: 1,
      locale: 'en-US',
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(summarizeTaskSummary).not.toHaveBeenCalled();

    // 2. Unlocked -> A holds serial slot, B queues, Pro revoked mid-wait, A settles -> only A invoked native!
    resetNativeProTaskSummaryCacheForTesting();
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        ImcodesPro: {
          getProStatus: vi.fn(async () => ({ unlocked: true, verified: true })),
          summarizeTaskSummary,
        },
      },
    });
    expect(await isNativeProUnlocked()).toBe(true);

    const argsA = {
      taskId: 'tsk_slot_A',
      title: 'Slot A',
      rawText: 'Task A holds serial slot',
      status: 'rework',
      round: 1,
      locale: 'en-US',
    };
    const argsB = {
      taskId: 'tsk_queued_B',
      title: 'Queued B',
      rawText: 'Task B queued behind A',
      status: 'rework',
      round: 1,
      locale: 'en-US',
    };

    prewarmNativeProTaskSummary(argsA);
    await vi.waitFor(() => expect(calls).toEqual(['tsk_slot_A']));

    prewarmNativeProTaskSummary(argsB);
    await Promise.resolve();

    // Revoke Pro while B is waiting on A's occupied serial slot.
    window.dispatchEvent(new CustomEvent(PRO_ENTITLEMENT_CHANGED_EVENT, {
      detail: { unlocked: false, active: false },
    }));

    // Physical slot remains held by A until A settles (non-prewarm serial caller cannot overlap A).
    const serialCheckC = summarizeTaskSummaryViaNativePro(
      { taskId: 'tsk_after_C', title: 'After C', rawText: 'Task C waits for A' },
      { serial: true },
    );
    await Promise.resolve();
    expect(calls).toEqual(['tsk_slot_A']);

    // Release A -> B was aborted on revocation and NEVER invokes native; C acquires slot cleanly.
    resolvers.get('tsk_slot_A')!({ summary: 'AI:slot-A', summarized: true });
    await vi.waitFor(() => expect(calls).toEqual(['tsk_slot_A', 'tsk_after_C']));
    resolvers.get('tsk_after_C')!({ summary: 'AI:after-C', summarized: true });
    expect(await serialCheckC).toEqual({ summary: 'AI:after-C', summarized: true });
    expect(calls).not.toContain('tsk_queued_B');
    expect(getCachedNativeProTaskSummary(argsB)).toBeNull();
  });

  it('classifies queued, paused, and dependency-waiting tasks as stage=queued without counting them as running, waiting, or abnormal', async () => {
    const {
      LIVE_ACTIVITY_STAGE_QUEUED,
      VALID_LIVE_ACTIVITY_STAGES,
      findFirstNonQueuedLiveActivityItem,
      normalizeLiveActivityStage,
      normalizeLiveActivityTaskState,
      sanitizeLiveActivityItem,
    } = await import('../../shared/live-activity.js');

    expect(LIVE_ACTIVITY_STAGE_QUEUED).toBe('queued');
    expect(VALID_LIVE_ACTIVITY_STAGES.has('queued')).toBe(true);
    expect(normalizeLiveActivityStage('queued')).toBe('queued');
    expect(sanitizeLiveActivityItem({ label: 'Dep', state: 'waiting', stage: 'queued' })).toMatchObject({
      label: 'Dep',
      state: 'waiting',
      stage: 'queued',
    });

    const retainedStages = [
      'in_audit',
      'awaiting_audit',
      'rework',
      'blocked',
      'needs_input',
      'needs_decision',
      'awaiting_brain_decision',
      'passed',
      'working',
    ];
    const pauseReasons = [
      { manual: true },
      { dependsOn: ['tsk_up'] },
      { hiddenDependencyCount: 1 },
    ];
    const queuedCases = [
      { status: 'queued', flags: [], needsAttention: false },
      { status: 'queued', flags: ['waiting_for_capacity'], needsAttention: true },
      { status: 'queued', flags: [], needsAttention: false, scheduling: { dependsOn: ['tsk_up'] } },
      { status: 'paused', flags: [], needsAttention: false },
      { status: 'working', flags: [], needsAttention: false, scheduling: { hiddenDependencyCount: 2 } },
      ...retainedStages.flatMap((status) => pauseReasons.map((scheduling) => ({
        status,
        flags: status === 'blocked' ? ['blocked'] : [],
        needsAttention: status === 'rework' || status === 'blocked',
        scheduling,
      }))),
    ];
    for (const tc of queuedCases) {
      expect(normalizeLiveActivityTaskState(tc)).toEqual({
        state: 'waiting',
        stage: 'queued',
        isAbnormal: false,
        priority: 5,
      });
    }

    // Resumed task (manual: false, empty dependsOn) classifies normally again.
    expect(normalizeLiveActivityTaskState({
      status: 'in_audit',
      flags: [],
      needsAttention: false,
      scheduling: { manual: false, dependsOn: [] },
    })).toEqual({
      state: 'running',
      stage: 'auditing',
      isAbnormal: false,
      priority: 3,
    });

    // Internal needs_input flags on queued tasks stay stage=queued and never escalate to waiting/abnormal alerts.
    expect(
      normalizeLiveActivityTaskState({ status: 'queued', flags: ['needs_input'], needsAttention: true }),
    ).toEqual({
      state: 'waiting',
      stage: 'queued',
      isAbnormal: false,
      priority: 5,
    });

    const projection = buildLiveActivityProjection({
      selectedServerId: 'srv-a',
      visibleMainSessions: [],
      subSessions: [],
      runningMain: [],
      runningSubs: [],
      pendingQuestions: [],
      activeTasks: [
        {
          serverId: 'srv-a',
          taskId: 'tsk_dep_wait',
          title: 'Deploy after auth',
          status: 'queued',
          createdAt: 1_000,
          scheduling: { dependsOn: ['tsk_work'] },
        },
        {
          serverId: 'srv-a',
          taskId: 'tsk_paused_manual',
          title: 'Paused migration',
          status: 'paused',
          createdAt: 2_000,
          scheduling: { manual: true },
        },
        {
          serverId: 'srv-a',
          taskId: 'tsk_paused_in_audit',
          title: 'Paused in audit',
          status: 'in_audit',
          createdAt: 3_000,
          scheduling: { manual: true },
        },
        {
          serverId: 'srv-a',
          taskId: 'tsk_work',
          title: 'Upstream auth fix',
          status: 'working',
          startedAt: 50_000,
          createdAt: 40_000,
        },
      ],
    }, { includeKey: true });

    expect(projection.runningCount).toBe(1);
    expect(projection.waitingCount).toBe(0);
    expect(projection.totalCount).toBe(4);
    expect(projection.attentionItem).toBeUndefined();
    expect(projection.oldestActiveStartedAt).toBe(50_000);
    expect(projection.activeItems.map((i) => ({ id: i.taskId, state: i.state, stage: i.stage, abnormal: i.isAbnormal }))).toEqual([
      { id: 'tsk_work', state: 'running', stage: 'working', abnormal: undefined },
      { id: 'tsk_dep_wait', state: 'waiting', stage: 'queued', abnormal: undefined },
      { id: 'tsk_paused_manual', state: 'waiting', stage: 'queued', abnormal: undefined },
      { id: 'tsk_paused_in_audit', state: 'waiting', stage: 'queued', abnormal: undefined },
    ]);

    const pausedOnlyProjection = buildLiveActivityProjection({
      selectedServerId: 'srv-a',
      visibleMainSessions: [],
      subSessions: [],
      runningMain: [],
      runningSubs: [],
      pendingQuestions: [],
      activeTasks: [
        {
          serverId: 'srv-a',
          taskId: 'tsk_paused_in_audit_only',
          title: 'Paused audit only',
          status: 'in_audit',
          createdAt: 3_000,
          scheduling: { manual: true },
        },
      ],
    }, { includeKey: true });
    expect(pausedOnlyProjection.runningCount).toBe(0);
    expect(pausedOnlyProjection.waitingCount).toBe(0);
    expect(pausedOnlyProjection.activeItems.map((i) => ({ id: i.taskId, stage: i.stage, abnormal: i.isAbnormal }))).toEqual([
      { id: 'tsk_paused_in_audit_only', stage: 'queued', abnormal: undefined },
    ]);
    expect(findFirstNonQueuedLiveActivityItem(pausedOnlyProjection.activeItems)).toBeUndefined();
  });

  it('excludes suppressedAuto, auto-created pair, and clone sub-session questions/permission states from waitingCount and urgentPrompt even with includeSubSessions=true', () => {
    const projection = buildLiveActivityProjection(
      {
        selectedServerId: 'srv-a',
        servers: [{ id: 'srv-a', name: 'Mac Studio' }],
        visibleMainSessions: [
          { serverId: 'srv-a', name: 'deck_m_brain', label: 'Main Brain', agentType: 'codex-sdk', state: 'idle' },
        ],
        subSessions: [
          {
            serverId: 'srv-a',
            sessionName: 'deck_sub_pair_auto_1',
            label: 'Auto Pair Exec',
            type: 'codex-sdk',
            state: 'permission',
          },
          {
            serverId: 'srv-a',
            sessionName: 'deck_sub_custom_pair',
            label: 'Pair Created Exec',
            type: 'claude-code-sdk',
            state: 'permission',
            pairCreatedMetadata: { autoCreated: true },
          },
          {
            serverId: 'srv-a',
            sessionName: 'deck_sub_reused_w',
            label: 'Suppressed Auto Sub',
            type: 'codex-sdk',
            state: 'running',
            suppressedAuto: true,
          },
          {
            serverId: 'srv-a',
            sessionName: 'deck_sub_clone_1',
            label: 'Exec Clone',
            type: 'codex-sdk',
            state: 'permission',
            executionCloneMetadata: { kind: 'execution_clone' },
          },
          {
            serverId: 'srv-a',
            sessionName: 'deck_sub_manual',
            label: 'Manual Sub',
            type: 'claude-code-sdk',
            state: 'running',
          },
        ],
        runningMain: [],
        runningSubs: [
          {
            serverId: 'srv-a',
            sessionName: 'deck_sub_reused_w',
            label: 'Suppressed Auto Sub',
            type: 'codex-sdk',
            state: 'running',
            suppressedAuto: true,
          },
        ],
        pendingQuestions: [
          {
            serverId: 'srv-a',
            sessionName: 'deck_sub_pair_auto_1',
            questions: [{ question: 'Internal pair question?' }],
          },
          {
            serverId: 'srv-a',
            sessionName: 'deck_sub_custom_pair',
            questions: [{ question: 'Pair metadata question?' }],
          },
          {
            serverId: 'srv-a',
            sessionName: 'deck_sub_reused_w',
            suppressedAuto: true,
            questions: [{ question: 'Reused worker internal prompt?' }],
          },
          {
            serverId: 'srv-a',
            sessionName: 'deck_sub_manual',
            questions: [{ question: 'Manual sub user question?' }],
          },
        ],
        activeTasks: [],
      },
      { includeKey: true, includeSubSessions: true },
    );

    expect(projection.waitingCount).toBe(1);
    expect(projection.urgentPrompt).toBe('Manual sub user question?');
    expect(projection.activeItems.filter((item) => item.state === 'waiting').map((item) => item.sessionName)).toEqual([
      'deck_sub_manual',
    ]);
    expect(projection.activeItems.find((item) => item.sessionName === 'deck_sub_reused_w')).toMatchObject({
      state: 'running',
      sessionName: 'deck_sub_reused_w',
    });

    // When only internal sub-sessions exist (no manual sub or main question), waitingCount=0 and urgentPrompt=undefined
    const internalOnly = buildLiveActivityProjection(
      {
        selectedServerId: 'srv-a',
        visibleMainSessions: [],
        subSessions: [
          {
            serverId: 'srv-a',
            sessionName: 'deck_sub_pair_auto_1',
            label: 'Auto Pair Exec',
            type: 'codex-sdk',
            state: 'permission',
            suppressedAuto: true,
          },
        ],
        runningMain: [],
        runningSubs: [],
        pendingQuestions: [
          {
            serverId: 'srv-a',
            sessionName: 'deck_sub_pair_auto_1',
            suppressedAuto: true,
            questions: [{ question: 'Internal only?' }],
          },
        ],
        activeTasks: [],
      },
      { includeKey: true, includeSubSessions: true },
    );
    expect(internalOnly.waitingCount).toBe(0);
    expect(internalOnly.urgentPrompt).toBeUndefined();
    expect(internalOnly.attentionItem).toBeUndefined();
  });

  it('suppresses Live Activity completion banners per push preferences and queued-only server switches', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const {
      shouldSuppressLiveActivityCompletionAlert,
      shouldSuppressLiveActivityCompletionForPreferences,
    } = await import('../src/pro-extension.js');
    const {
      DEFAULT_PUSH_NOTIFICATION_TYPES,
      LIVE_ACTIVITY_STAGE_QUEUED,
      LIVE_ACTIVITY_STAGE_WORKING,
      PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
      PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE,
    } = await import('../../shared/push-notifications.js');

    // 1. Server-switch helper treats next.activeItems containing only queued items as idle
    expect(shouldSuppressLiveActivityCompletionAlert(
      { serverId: 'srv-a', runningCount: 1, waitingCount: 0, activeItems: [{ serverId: 'srv-a', stage: LIVE_ACTIVITY_STAGE_WORKING }] },
      { serverId: 'srv-b', runningCount: 0, waitingCount: 0, activeItems: [{ serverId: 'srv-b', stage: LIVE_ACTIVITY_STAGE_QUEUED }] },
    )).toBe(true);
    expect(shouldSuppressLiveActivityCompletionAlert(
      { serverId: 'srv-a', runningCount: 1, waitingCount: 0, activeItems: [{ serverId: 'srv-a', stage: LIVE_ACTIVITY_STAGE_WORKING }] },
      { serverId: 'srv-b', runningCount: 0, waitingCount: 0, activeItems: [{ serverId: 'srv-b', stage: LIVE_ACTIVITY_STAGE_WORKING }] },
    )).toBe(false);

    // 2. Default quiet preferences suppress completion unconditionally (incl. prev === null, session idle, task pair, queued)
    expect(shouldSuppressLiveActivityCompletionForPreferences({
      prev: null,
      next: { serverId: 'srv-a', runningCount: 0, waitingCount: 0, activeItems: [] },
      allowedNotificationTypes: DEFAULT_PUSH_NOTIFICATION_TYPES,
    })).toBe(true);
    expect(shouldSuppressLiveActivityCompletionForPreferences({
      prev: { serverId: 'srv-a', runningCount: 1, waitingCount: 0, activeItems: [{ serverId: 'srv-a', stage: LIVE_ACTIVITY_STAGE_WORKING }] },
      next: { serverId: 'srv-a', runningCount: 0, waitingCount: 0, activeItems: [] },
      allowedNotificationTypes: DEFAULT_PUSH_NOTIFICATION_TYPES,
    })).toBe(true);
    expect(shouldSuppressLiveActivityCompletionForPreferences({
      prev: { serverId: 'srv-a', runningCount: 1, waitingCount: 0, activeItems: [{ serverId: 'srv-a', taskId: 'tsk_1', stage: LIVE_ACTIVITY_STAGE_WORKING }] },
      next: { serverId: 'srv-a', runningCount: 0, waitingCount: 0, activeItems: [{ serverId: 'srv-a', stage: LIVE_ACTIVITY_STAGE_QUEUED }] },
      allowedNotificationTypes: DEFAULT_PUSH_NOTIFICATION_TYPES,
    })).toBe(true);

    // 3. Only task_pair_done enabled: session idle still suppressed, active task pair allowed
    const taskPairOnly = [PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE];
    expect(shouldSuppressLiveActivityCompletionForPreferences({
      prev: null,
      next: { serverId: 'srv-a', runningCount: 0, waitingCount: 0, activeItems: [] },
      allowedNotificationTypes: taskPairOnly,
    })).toBe(true);
    expect(shouldSuppressLiveActivityCompletionForPreferences({
      prev: { serverId: 'srv-a', runningCount: 1, waitingCount: 0, activeItems: [{ serverId: 'srv-a', stage: LIVE_ACTIVITY_STAGE_WORKING }] },
      next: { serverId: 'srv-a', runningCount: 0, waitingCount: 0, activeItems: [] },
      allowedNotificationTypes: taskPairOnly,
    })).toBe(true);
    expect(shouldSuppressLiveActivityCompletionForPreferences({
      prev: { serverId: 'srv-a', runningCount: 0, waitingCount: 0, activeItems: [{ serverId: 'srv-a', taskId: 'tsk_1', stage: LIVE_ACTIVITY_STAGE_QUEUED }] },
      next: { serverId: 'srv-a', runningCount: 0, waitingCount: 0, activeItems: [] },
      allowedNotificationTypes: taskPairOnly,
    })).toBe(true);
    expect(shouldSuppressLiveActivityCompletionForPreferences({
      prev: { serverId: 'srv-a', runningCount: 1, waitingCount: 0, activeItems: [{ serverId: 'srv-a', taskId: '   ', stage: LIVE_ACTIVITY_STAGE_WORKING }] },
      next: { serverId: 'srv-a', runningCount: 0, waitingCount: 0, activeItems: [] },
      allowedNotificationTypes: taskPairOnly,
    })).toBe(true);
    expect(shouldSuppressLiveActivityCompletionForPreferences({
      prev: { serverId: 'srv-a', runningCount: 1, waitingCount: 0, activeItems: [{ serverId: 'srv-a', taskId: 'tsk_1', stage: LIVE_ACTIVITY_STAGE_WORKING }] },
      next: { serverId: 'srv-a', runningCount: 0, waitingCount: 0, activeItems: [] },
      allowedNotificationTypes: taskPairOnly,
    })).toBe(false);
    expect(shouldSuppressLiveActivityCompletionForPreferences({
      prev: null,
      next: { serverId: 'srv-a', runningCount: 0, waitingCount: 0, activeItems: [] },
      allowedNotificationTypes: taskPairOnly,
      pushEventType: PUSH_NOTIFICATION_TYPE_TASK_PAIR_DONE,
    })).toBe(false);
    expect(shouldSuppressLiveActivityCompletionForPreferences({
      prev: null,
      next: { serverId: 'srv-a', runningCount: 0, waitingCount: 0, activeItems: [] },
      allowedNotificationTypes: taskPairOnly,
      pushEventType: PUSH_NOTIFICATION_TYPE_TASK_COMPLETE,
    })).toBe(true);
    // Server switch remains suppressed even when task_pair_done is enabled
    expect(shouldSuppressLiveActivityCompletionForPreferences({
      prev: { serverId: 'srv-a', runningCount: 1, waitingCount: 0, activeItems: [{ serverId: 'srv-a', taskId: 'tsk_1', stage: LIVE_ACTIVITY_STAGE_WORKING }] },
      next: { serverId: 'srv-b', runningCount: 0, waitingCount: 0, activeItems: [{ serverId: 'srv-b', stage: LIVE_ACTIVITY_STAGE_QUEUED }] },
      allowedNotificationTypes: taskPairOnly,
    })).toBe(true);

    // 4. Explicit task_complete opt-in allows same-server completion, still suppresses server switch
    const sessionCompleteAllowed = [...DEFAULT_PUSH_NOTIFICATION_TYPES, PUSH_NOTIFICATION_TYPE_TASK_COMPLETE];
    expect(shouldSuppressLiveActivityCompletionForPreferences({
      prev: { serverId: 'srv-a', runningCount: 1, waitingCount: 0, activeItems: [{ serverId: 'srv-a', stage: LIVE_ACTIVITY_STAGE_WORKING }] },
      next: { serverId: 'srv-a', runningCount: 0, waitingCount: 0, activeItems: [] },
      allowedNotificationTypes: sessionCompleteAllowed,
    })).toBe(false);
    expect(shouldSuppressLiveActivityCompletionForPreferences({
      prev: { serverId: 'srv-a', runningCount: 1, waitingCount: 0, activeItems: [{ serverId: 'srv-a', stage: LIVE_ACTIVITY_STAGE_WORKING }] },
      next: { serverId: 'srv-b', runningCount: 0, waitingCount: 0, activeItems: [] },
      allowedNotificationTypes: sessionCompleteAllowed,
    })).toBe(true);

    // 5. web/src/app.tsx wires shouldSuppressLiveActivityCompletionForPreferences and includes suppressCompletionAlert in snapshotKey
    const appSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'app.tsx'), 'utf8');
    expect(appSrc).toContain('shouldSuppressLiveActivityCompletionForPreferences({');
    expect(appSrc).toContain('allowedNotificationTypes: pushPreferences');
    expect(appSrc).toMatch(/snapshotKey\s*=\s*JSON\.stringify\([\s\S]*?suppressCompletionAlert[\s\S]*?activeItems\]\)/);
  });

  it('dismissNativeProResolvedAsk invokes optional plugin method, validates required fields, and fails soft', async () => {
    const dismissSpy = vi.fn(async () => undefined);
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: { dismissResolvedAsk: dismissSpy } },
    };

    // Missing toolUseId & eventId -> no-op.
    await dismissNativeProResolvedAsk({ serverId: 'srv-a', sessionName: 'deck_main_brain' });
    expect(dismissSpy).not.toHaveBeenCalled();

    // Valid call forwards normalized payload.
    await dismissNativeProResolvedAsk({
      serverId: ' srv-a ',
      sessionName: ' deck_main_brain ',
      toolUseId: ' toolu_1 ',
      eventId: ' evt_1 ',
      resolvedAt: 12345,
    });
    expect(dismissSpy).toHaveBeenCalledWith({
      serverId: 'srv-a',
      sessionName: 'deck_main_brain',
      toolUseId: 'toolu_1',
      eventId: 'evt_1',
      resolvedAt: 12345,
    });

    // Hash-only call forwards `questionEventIdHash` without requiring inline eventId/toolUseId.
    dismissSpy.mockClear();
    await dismissNativeProResolvedAsk({
      serverId: 'srv-a',
      sessionName: 'deck_main_brain',
      questionEventIdHash: ' qevt_1234567890abcdef1234567890abcdef ',
      resolvedAt: 12346,
    });
    expect(dismissSpy).toHaveBeenCalledWith({
      serverId: 'srv-a',
      sessionName: 'deck_main_brain',
      questionEventIdHash: 'qevt_1234567890abcdef1234567890abcdef',
      resolvedAt: 12346,
    });

    // Throwing plugin fails soft.
    dismissSpy.mockRejectedValueOnce(new Error('plugin error'));
    await expect(
      dismissNativeProResolvedAsk({ serverId: 'srv-a', sessionName: 'deck_main_brain', toolUseId: 'toolu_2' }),
    ).resolves.toBeUndefined();

    // Missing optional method -> silent no-op.
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { ImcodesPro: {} },
    };
    await expect(
      dismissNativeProResolvedAsk({ serverId: 'srv-a', sessionName: 'deck_main_brain', toolUseId: 'toolu_3' }),
    ).resolves.toBeUndefined();
  });
});
