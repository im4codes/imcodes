import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { announceSubSession, buildSubSessionSyncPayload, sendSubSessionSync } from '../../src/daemon/subsession-sync.js';
import { savePresets } from '../../src/daemon/cc-presets.js';
import { handleWebCommand, switchSessionModelNow } from '../../src/daemon/command-handler.js';
import type { ServerLink } from '../../src/daemon/server-link.js';
import { SUBSESSION_SYNC_BATCH_MAX_ITEMS, SUBSESSION_SYNC_BATCH_MSG } from '../../shared/scale-limits.js';
import { getTransportQueueStore, resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import { recipientFromSessionRecord } from '../../src/daemon/transport-resend-queue.js';
import {
  clearSupervisionHeartbeatProjectionsForTests,
  setSupervisionHeartbeatProjection,
} from '../../src/daemon/supervision-heartbeat-projection.js';
import { getSession, listSessions, removeSession, upsertSession } from '../../src/store/session-store.js';

describe('subsession-sync transport queue projection', () => {
  beforeEach(() => {
    resetTransportQueueStoreForTests();
    clearSupervisionHeartbeatProjectionsForTests();
    for (const session of listSessions()) removeSession(session.name);
  });

  it('emits committed SQLite queue snapshot fields instead of legacy queue options', async () => {
    upsertSession({
      name: 'deck_sub_queue',
      projectName: 'demo',
      role: 'w1',
      agentType: 'qwen',
      runtimeType: 'transport',
      providerId: 'qwen',
      providerSessionId: 'provider-sub',
      parentSession: 'deck_demo_brain',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const committed = getTransportQueueStore().enqueue({
      sessionName: 'deck_sub_queue',
      clientMessageId: 'sqlite-msg',
      commandId: 'sqlite-cmd',
      text: 'from sqlite authority',
      now: Date.now(),
      recipient: recipientFromSessionRecord(getSession('deck_sub_queue')),
    });

    const payload = await buildSubSessionSyncPayload('queue', undefined, {
      transportQueue: {
        pendingMessages: ['legacy text'],
        pendingEntries: [{ clientMessageId: 'legacy-msg', text: 'legacy text' }],
        pendingVersion: 99,
      },
    });

    expect(payload).toEqual(expect.objectContaining({
      type: 'subsession.sync',
      id: 'queue',
      queueEpoch: committed.queueEpoch,
      queueAuthorityId: committed.queueAuthorityId,
      pendingMessageVersion: committed.pendingMessageVersion,
      pendingMessageEntries: [
        expect.objectContaining({ clientMessageId: 'sqlite-msg', text: 'from sqlite authority' }),
      ],
      failedMessageEntries: [],
      queueSnapshot: expect.objectContaining({
        type: 'transport.queue.snapshot',
        source: 'subsession_sync',
        pendingMessageVersion: committed.pendingMessageVersion,
      }),
    }));
    expect(payload?.transportPendingMessages).toBeUndefined();
    expect(payload?.transportPendingMessageEntries).toBeUndefined();
    expect(payload?.pendingCount).toBe(1);
  });

  it('replays the current heartbeat schedule with a fresh daemon timestamp', async () => {
    upsertSession({
      name: 'deck_sub_countdown', projectName: 'demo', role: 'w1', agentType: 'codex-sdk',
      runtimeType: 'transport', providerId: 'codex-sdk', providerSessionId: 'provider-sub',
      parentSession: 'deck_demo_brain', state: 'idle', restarts: 0, restartTimestamps: [],
      createdAt: Date.now(), updatedAt: Date.now(),
    });
    setSupervisionHeartbeatProjection('deck_sub_countdown', {
      state: 'armed', kind: 'implementation', nextHeartbeatAt: 20_000, updatedAt: 1_000,
    });
    const before = Date.now();
    const payload = await buildSubSessionSyncPayload('countdown');
    expect(payload?.supervisionHeartbeat).toMatchObject({
      state: 'armed', kind: 'implementation', nextHeartbeatAt: 20_000,
      updatedAt: expect.any(Number),
    });
    expect((payload?.supervisionHeartbeat as { updatedAt: number }).updatedAt).toBeGreaterThanOrEqual(before);
  });

  it('hydrates quotaLabel and quotaMeta for grok-sdk sub-sessions', async () => {
    const futureReset = Math.floor(Date.now() / 1000) + 18 * 86_400;
    upsertSession({
      name: 'deck_sub_groktest',
      projectName: 'demo',
      role: 'w1',
      agentType: 'grok-sdk',
      runtimeType: 'transport',
      providerId: 'grok-sdk',
      providerSessionId: 'provider-sub-grok',
      parentSession: 'deck_demo_brain',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      quotaLabel: '31d 0% 18d16h',
      quotaMeta: {
        primary: { windowDurationMins: 44640, usedPercent: 0, resetsAt: futureReset },
      },
    });

    const payload = await buildSubSessionSyncPayload('groktest');
    expect(payload?.sessionType).toBe('grok-sdk');
    expect(payload?.quotaLabel).toBe('31d 0% 18d16h');
    expect(payload?.quotaMeta).toEqual({
      primary: { windowDurationMins: 44640, usedPercent: 0, resetsAt: futureReset },
    });
  });

  it('omits expired persisted quotaMeta and quotaLabel during subsession.sync while preserving quotaUsageLabel', async () => {
    const expiredReset = Math.floor(Date.now() / 1000) - 86_400 * 30;
    upsertSession({
      name: 'deck_sub_expiredquota',
      projectName: 'demo',
      role: 'w1',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      providerSessionId: 'provider-sub-expired',
      parentSession: 'deck_demo_brain',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      quotaLabel: '7d 100% 1d22h 11/20 21:54',
      quotaUsageLabel: '4/5',
      quotaMeta: {
        primary: { windowDurationMins: 10_080, usedPercent: 100, resetsAt: expiredReset },
      },
    });

    const payload = await buildSubSessionSyncPayload('expiredquota');
    expect(payload).not.toHaveProperty('quotaLabel');
    expect(payload).not.toHaveProperty('quotaMeta');
    expect(payload?.quotaUsageLabel).toBe('4/5');
  });

  it('does not let an expired disk-restored live quota cache override active or omitted fields in subsession.sync', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    upsertSession({
      name: 'deck_sub_claudeexpiredcache',
      projectName: 'demo',
      role: 'w1',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      providerId: 'claude-code-sdk',
      providerSessionId: 'provider-sub-claude',
      parentSession: 'deck_demo_brain',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      quotaLabel: '7d 33% 5d00h',
      quotaMeta: {
        secondary: { windowDurationMins: 10_080, usedPercent: 33, resetsAt: nowSec + 5 * 86_400 },
      },
    });

    const payload = await buildSubSessionSyncPayload('claudeexpiredcache', undefined, {
      sharedCache: {
        claudeUsageQuotaChecked: true,
        claudeUsageQuota: {
          quotaLabel: '7d 99% 10/1 00:00',
          quotaMeta: {
            secondary: { windowDurationMins: 10_080, usedPercent: 99, resetsAt: nowSec - 60 },
          },
          fetchedAt: Date.now(),
        },
      },
    });
    expect(payload?.quotaLabel).toBe('7d 33% 5d00h');
    expect(payload?.quotaMeta).toEqual({
      secondary: { windowDurationMins: 10_080, usedPercent: 33, resetsAt: nowSec + 5 * 86_400 },
    });
  });

  it('batches handleWebCommand subsession.rebuild_all when supportsSyncBatch is true and falls back cleanly when omitted', async () => {
    const subs = Array.from({ length: SUBSESSION_SYNC_BATCH_MAX_ITEMS + 12 }, (_, i) => ({
      id: `batch_sub_${i}`,
      type: 'qwen',
      runtimeType: 'transport' as const,
      providerId: 'qwen',
      providerSessionId: `prov-${i}`,
      cwd: '/tmp/batch-demo',
      label: `worker-${i}`,
      parentSession: 'deck_demo_brain',
    }));

    const batchFrames: Array<Record<string, unknown>> = [];
    handleWebCommand(
      { type: 'subsession.rebuild_all', subSessions: subs, supportsSyncBatch: true },
      { send: (m: Record<string, unknown>) => batchFrames.push(m) } as unknown as ServerLink,
    );
    await vi.waitFor(() => {
      const total = batchFrames
        .filter((f) => f.type === SUBSESSION_SYNC_BATCH_MSG)
        .reduce((n, f) => n + ((f.items as unknown[])?.length ?? 0), 0);
      expect(total).toBe(subs.length);
    });
    const batchOnly = batchFrames.filter((f) => f.type === SUBSESSION_SYNC_BATCH_MSG);
    expect(batchOnly).toHaveLength(2);
    expect((batchOnly[0]!.items as unknown[]).length).toBe(SUBSESSION_SYNC_BATCH_MAX_ITEMS);
    expect((batchOnly[1]!.items as unknown[]).length).toBe(12);

    // Legacy servers that omit supportsSyncBatch must continue receiving individual `subsession.sync` frames.
    const legacyFrames: Array<Record<string, unknown>> = [];
    const legacySubs = subs.slice(0, 4);
    handleWebCommand(
      { type: 'subsession.rebuild_all', subSessions: legacySubs },
      { send: (m: Record<string, unknown>) => legacyFrames.push(m) } as unknown as ServerLink,
    );
    await vi.waitFor(() => {
      expect(legacyFrames.filter((f) => f.type === 'subsession.sync')).toHaveLength(4);
    });
    expect(legacyFrames.some((f) => f.type === SUBSESSION_SYNC_BATCH_MSG)).toBe(false);
  });

  it('drops stale subsession sync payloads whose runtimeEpoch rotated while building', async () => {
    upsertSession({
      name: 'deck_sub_rotate',
      projectName: 'demo',
      role: 'w1',
      agentType: 'qwen',
      runtimeType: 'transport',
      providerId: 'qwen',
      providerSessionId: 'prov-old',
      sessionInstanceId: 'inst-1',
      runtimeEpoch: 'ep-old',
      parentSession: 'deck_demo_brain',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const slowSharedCache = {
      presetModels: new Map<string, Promise<string[] | undefined>>(),
      claudeRuntimeConfig: new Promise<Record<string, unknown>>((resolve) => {
        setTimeout(() => resolve({}), 25);
      }),
    };
    const buildPromise = buildSubSessionSyncPayload('rotate', { agentType: 'claude-code-sdk' }, { sharedCache: slowSharedCache as never });

    // Rotate runtimeEpoch mid-build
    const current = getSession('deck_sub_rotate')!;
    upsertSession({
      ...current,
      agentType: 'claude-code',
      runtimeEpoch: 'ep-new',
    });

    await expect(buildPromise).resolves.toBeNull();
  });

  it('syncs incognito model switches with scrubbed identities, gates on supportsIncognitoSessions, and keeps announceSubSession disabled', async () => {
    upsertSession({
      name: 'deck_sub_incmodel',
      projectName: 'demo',
      role: 'w1',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      providerSessionId: 'secret-provider-session',
      ccSessionId: 'secret-cc-session',
      geminiSessionId: 'secret-gem-session',
      parentSession: 'deck_demo_brain',
      state: 'idle',
      incognito: true,
      requestedModel: 'gpt-6.2-sol',
      activeModel: 'gpt-6.2-sol',
      modelDisplay: 'gpt-6.2-sol',
      codexAvailableModels: ['gpt-6.2-sol', 'gpt-6.2-astra'],
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const payload = await buildSubSessionSyncPayload('incmodel');
    expect(payload).toMatchObject({
      type: 'subsession.sync',
      id: 'incmodel',
      incognito: true,
      sessionType: 'codex-sdk',
      requestedModel: 'gpt-6.2-sol',
      activeModel: 'gpt-6.2-sol',
      modelDisplay: 'gpt-6.2-sol',
      codexAvailableModels: ['gpt-6.2-sol', 'gpt-6.2-astra'],
      ccSessionId: null,
      geminiSessionId: null,
      providerSessionId: null,
    });

    // announceSubSession must still fail closed for incognito
    const announced: unknown[] = [];
    await expect(announceSubSession({ send: (m) => announced.push(m) }, 'incmodel')).resolves.toBe('failed');
    expect(announced).toEqual([]);

    // Version skew: older server without incognito support must NOT receive incognito sync
    const oldFrames: unknown[] = [];
    await sendSubSessionSync(
      { send: (m) => oldFrames.push(m), supportsIncognitoSessions: () => false },
      'incmodel',
    );
    expect(oldFrames).toEqual([]);

    // Live model switch updates and syncs updated model on supporting server
    const newFrames: Array<Record<string, unknown>> = [];
    const switchResult = await switchSessionModelNow(
      'deck_sub_incmodel',
      'gpt-6.2-astra',
      undefined,
      { send: (m: Record<string, unknown>) => newFrames.push(m), supportsIncognitoSessions: () => true } as unknown as ServerLink,
    );
    expect(switchResult).toMatchObject({ ok: true, model: 'gpt-6.2-astra' });
    await vi.waitFor(() => {
      expect(newFrames.some((f) => f.type === 'subsession.sync' && f.activeModel === 'gpt-6.2-astra')).toBe(true);
    });
    const synced = newFrames.find((f) => f.type === 'subsession.sync' && f.activeModel === 'gpt-6.2-astra');
    expect(synced).toMatchObject({
      type: 'subsession.sync',
      id: 'incmodel',
      incognito: true,
      requestedModel: 'gpt-6.2-astra',
      activeModel: 'gpt-6.2-astra',
      modelDisplay: 'gpt-6.2-astra',
      ccSessionId: null,
      geminiSessionId: null,
      providerSessionId: null,
    });
  });

  it('validates and syncs incognito BYOK codex-sdk (ccPreset) model switches with preset catalog and scrubbed identities', async () => {
    const prevImcodesHome = process.env.IMCODES_HOME;
    const tempHome = mkdtempSync(join(tmpdir(), 'subsession-sync-byok-'));
    process.env.IMCODES_HOME = tempHome;
    try {
      await savePresets([
        {
          name: 'byok-codex',
          authType: 'openai',
          env: {
            OPENAI_BASE_URL: 'https://byok.example.invalid/v1',
            OPENAI_API_KEY: 'sk-byok-test',
          },
          defaultModel: 'gpt-6.2-sol',
          availableModels: ['gpt-6.2-sol', 'gpt-6.2-astra', 'custom-astra-pro'],
          contextWindow: 258_000,
        },
      ]);

      upsertSession({
        name: 'deck_sub_incbyok',
        projectName: 'demo',
        role: 'w1',
        agentType: 'codex-sdk',
        runtimeType: 'transport',
        providerId: 'codex-sdk',
        providerSessionId: 'secret-byok-provider-sid',
        ccSessionId: 'secret-byok-cc-sid',
        geminiSessionId: 'secret-byok-gem-sid',
        ccPreset: 'byok-codex',
        parentSession: 'deck_demo_brain',
        state: 'idle',
        incognito: true,
        requestedModel: 'gpt-6.2-sol',
        activeModel: 'gpt-6.2-sol',
        modelDisplay: 'gpt-6.2-sol',
        restarts: 0,
        restartTimestamps: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      const initialPayload = await buildSubSessionSyncPayload('incbyok');
      expect(initialPayload).toMatchObject({
        type: 'subsession.sync',
        id: 'incbyok',
        incognito: true,
        ccPresetId: 'byok-codex',
        codexAvailableModels: ['gpt-6.2-sol', 'gpt-6.2-astra', 'custom-astra-pro'],
        requestedModel: 'gpt-6.2-sol',
        activeModel: 'gpt-6.2-sol',
        modelDisplay: 'gpt-6.2-sol',
        ccSessionId: null,
        geminiSessionId: null,
        providerSessionId: null,
      });

      const sentFrames: Array<Record<string, unknown>> = [];
      const link = {
        send: (m: Record<string, unknown>) => sentFrames.push(m),
        supportsIncognitoSessions: () => true,
      } as unknown as ServerLink;

      // Rejects models absent from BYOK preset catalog (proving ccPreset validation runs)
      const rejected = await switchSessionModelNow('deck_sub_incbyok', 'not-in-byok-preset', undefined, link);
      expect(rejected).toMatchObject({
        ok: false,
        availableModels: ['gpt-6.2-sol', 'gpt-6.2-astra', 'custom-astra-pro'],
      });
      expect(sentFrames.some((f) => f.type === 'subsession.sync')).toBe(false);

      // Switches to a non-default BYOK preset model and emits one scrubbed incognito subsession.sync
      const switched = await switchSessionModelNow('deck_sub_incbyok', 'custom-astra-pro', undefined, link);
      expect(switched).toMatchObject({ ok: true, model: 'custom-astra-pro' });
      await vi.waitFor(() => {
        expect(sentFrames.some((f) => f.type === 'subsession.sync' && f.activeModel === 'custom-astra-pro')).toBe(true);
      });
      const synced = sentFrames.find((f) => f.type === 'subsession.sync' && f.activeModel === 'custom-astra-pro');
      expect(synced).toMatchObject({
        type: 'subsession.sync',
        id: 'incbyok',
        incognito: true,
        ccPresetId: 'byok-codex',
        codexAvailableModels: ['gpt-6.2-sol', 'gpt-6.2-astra', 'custom-astra-pro'],
        requestedModel: 'custom-astra-pro',
        activeModel: 'custom-astra-pro',
        modelDisplay: 'custom-astra-pro',
        ccSessionId: null,
        geminiSessionId: null,
        providerSessionId: null,
      });
    } finally {
      await savePresets([]).catch(() => {});
      if (prevImcodesHome === undefined) delete process.env.IMCODES_HOME;
      else process.env.IMCODES_HOME = prevImcodesHome;
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('preserves newer versioned transportConfig across unversioned and stale subsession.rebuild_all while initializing unversioned empty records', async () => {
    upsertSession({
      name: 'deck_sub_rebv',
      projectName: 'demo',
      role: 'w1',
      agentType: 'qwen',
      runtimeType: 'transport',
      providerId: 'qwen',
      providerSessionId: 'prov-rebv',
      parentSession: 'deck_demo_brain',
      state: 'idle',
      transportConfig: { customFlag: 'initial' },
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const sentFrames: Array<Record<string, unknown>> = [];
    const link = {
      send: (m: Record<string, unknown>) => sentFrames.push(m),
      supportsIncognitoSessions: () => true,
    } as unknown as ServerLink;

    // 1. Versioned update applies newer config at version 1002.
    handleWebCommand(
      {
        type: 'subsession.update_transport_config',
        sessionName: 'deck_sub_rebv',
        transportConfig: { customFlag: 'newer-v1002' },
        configVersion: 1002,
      },
      link,
    );
    await vi.waitFor(() => {
      expect(getSession('deck_sub_rebv')?.transportConfigVersion).toBe(1002);
    });
    expect(getSession('deck_sub_rebv')?.transportConfig).toEqual({ customFlag: 'newer-v1002' });

    // 2. Real subsession.rebuild_all from a reconnect carrying old REST config without version
    //    must preserve newer-v1002 and initialize unversioned empty record cleanly.
    sentFrames.length = 0;
    handleWebCommand(
      {
        type: 'subsession.rebuild_all',
        subSessions: [
          {
            id: 'rebv',
            type: 'qwen',
            runtimeType: 'transport',
            providerId: 'qwen',
            providerSessionId: 'prov-rebv',
            cwd: '/tmp/demo',
            parentSession: 'deck_demo_brain',
            transportConfig: { customFlag: 'stale-unversioned' },
          },
          {
            id: 'rebinit',
            type: 'qwen',
            runtimeType: 'transport',
            providerId: 'qwen',
            providerSessionId: 'prov-rebinit',
            cwd: '/tmp/demo',
            parentSession: 'deck_demo_brain',
            transportConfig: { customFlag: 'initialized-from-legacy' },
          },
        ],
      },
      link,
    );
    await vi.waitFor(() => {
      expect(sentFrames.some((f) => f.type === 'subsession.sync' && f.id === 'rebinit')).toBe(true);
      expect(sentFrames.some((f) => f.type === 'subsession.sync' && f.id === 'rebv')).toBe(true);
    });
    expect(getSession('deck_sub_rebv')?.transportConfig).toEqual({ customFlag: 'newer-v1002' });
    expect(getSession('deck_sub_rebv')?.transportConfigVersion).toBe(1002);
    expect(getSession('deck_sub_rebinit')?.transportConfig).toEqual({ customFlag: 'initialized-from-legacy' });
    expect(getSession('deck_sub_rebinit')?.transportConfigVersion).toBeUndefined();
    const rebvSync = sentFrames.find((f) => f.type === 'subsession.sync' && f.id === 'rebv');
    expect(rebvSync?.transportConfig).toEqual({ customFlag: 'newer-v1002' });
    expect(rebvSync?.transportConfigVersion).toBe(1002);

    // 3. Stale explicit version (< 1002) also preserves newer-v1002.
    handleWebCommand(
      {
        type: 'subsession.rebuild_all',
        subSessions: [
          {
            id: 'rebv',
            type: 'qwen',
            runtimeType: 'transport',
            providerId: 'qwen',
            providerSessionId: 'prov-rebv',
            cwd: '/tmp/demo',
            parentSession: 'deck_demo_brain',
            transportConfig: { customFlag: 'stale-v1001' },
            transportConfigVersion: 1001,
          },
        ],
      },
      link,
    );
    await vi.waitFor(() => {
      expect(sentFrames.filter((f) => f.type === 'subsession.sync' && f.id === 'rebv')).toHaveLength(2);
    });
    expect(getSession('deck_sub_rebv')?.transportConfig).toEqual({ customFlag: 'newer-v1002' });
    expect(getSession('deck_sub_rebv')?.transportConfigVersion).toBe(1002);
  });

  it('projects unrecoverable AGY sessions as error without querying transport runtimes for non-AGY or resumable sessions', async () => {
    upsertSession({
      name: 'deck_sub_agy_broken',
      projectName: 'demo',
      role: 'w1',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      providerId: 'agy-sdk',
      parentSession: 'deck_demo_brain',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    upsertSession({
      name: 'deck_sub_agy_resumable',
      projectName: 'demo',
      role: 'w2',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      providerId: 'agy-sdk',
      providerResumeId: 'conv-123',
      parentSession: 'deck_demo_brain',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const brokenPayload = await buildSubSessionSyncPayload('agy_broken');
    const resumablePayload = await buildSubSessionSyncPayload('agy_resumable');
    expect(brokenPayload?.state).toBe('error');
    expect(resumablePayload?.state).toBe('idle');
  });

  it('binds subsession quotaPruned strictly to the selected snapshot (persisted fallback vs fresh complete runtime)', async () => {
    const codexRuntimeMod = await import('../../src/agent/codex-runtime-config.js');
    const nowSec = Math.floor(Date.now() / 1000);
    const active5h = nowSec + 3 * 3600;
    const active7d = nowSec + 5 * 86_400;
    const expired5h = nowSec - 120;

    upsertSession({
      name: 'deck_sub_codex_pruned',
      projectName: 'demo',
      role: 'w1',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      parentSession: 'deck_demo_brain',
      state: 'idle',
      quotaLabel: '7d 28% 5d00h',
      quotaMeta: {
        secondary: { usedPercent: 28, windowDurationMins: 10_080, resetsAt: active7d },
      },
      quotaPruned: true,
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    upsertSession({
      name: 'deck_sub_codex_override',
      projectName: 'demo',
      role: 'w2',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      parentSession: 'deck_demo_brain',
      state: 'idle',
      quotaLabel: '5h 80% 0m · 7d 28% 5d00h',
      quotaMeta: {
        primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: expired5h },
        secondary: { usedPercent: 28, windowDurationMins: 10_080, resetsAt: active7d },
      },
      quotaPruned: true,
      restarts: 0,
      restartTimestamps: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const spy = vi.spyOn(codexRuntimeMod, 'getCodexRuntimeConfig').mockResolvedValue({});
    try {
      const fallbackPayload = await buildSubSessionSyncPayload('codex_pruned');
      expect((fallbackPayload as Record<string, unknown>)?.quotaPruned).toBe(true);

      spy.mockResolvedValue({
        quotaLabel: '5h 10% 3h00m · 7d 35% 5d00h',
        quotaMeta: {
          primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: active5h },
          secondary: { usedPercent: 35, windowDurationMins: 10_080, resetsAt: active7d },
        },
      });
      const freshPayload = await buildSubSessionSyncPayload('codex_override');
      expect((freshPayload as Record<string, unknown>)?.quotaPruned).toBeUndefined();
      expect((freshPayload as Record<string, unknown>)?.quotaLabel).toContain('7d 35%');
    } finally {
      spy.mockRestore();
    }
  });
});
