// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { noteLiveIdleSignal } from '../src/timeline-running.js';
import { TerminalDiffRegistry } from '../src/terminal-diff-registry.js';
import {
  doesShareCancelFailureMatchScope,
  notifyShareCancelFailure,
  setShareCancelActiveContextGetter,
  SHARE_CANCEL_FAILED_EVENT,
  trackShareCancelCommand,
  type ShareCancelFailure,
} from '../src/share-cancel-feedback.js';
import { resolveGlobalVoiceActiveTarget } from '../src/pc-voice-active-target.js';
import type { TimelineEvent } from '../src/types.js';

const APP_TSX_PATH = path.resolve(__dirname, '../src/app.tsx');
const CONTROLLED_NODES_PATH = path.resolve(__dirname, '../src/components/ControlledNodesPanel.tsx');

describe('app.tsx cross-server / cross-relay P1/P2 isolation regressions', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('noteLiveIdleSignal isolates same-named sessions across servers/relays/accounts via sessionKey (P1-04)', () => {
    const liveIdle = new Set<string>();
    const idleEvent: TimelineEvent = {
      eventId: 'ev-idle-1',
      sessionId: 'deck_cd_brain',
      ts: 1000,
      seq: 1,
      epoch: 1,
      type: 'session.state',
      payload: { state: 'idle' },
    };

    const keyA = 'user-a\0srv-1\0deck_cd_brain';
    const keyB = 'user-a\0srv-2\0deck_cd_brain';
    const keyRelayB = 'user-a\0https://relay-b.example\0srv-1\0deck_cd_brain';

    expect(noteLiveIdleSignal(liveIdle, idleEvent, keyA)).toBe(false);
    // Duplicate idle on same scope IS suppressed
    expect(noteLiveIdleSignal(liveIdle, idleEvent, keyA)).toBe(true);
    // Same-named session on another server or external relay MUST NOT be suppressed
    expect(noteLiveIdleSignal(liveIdle, idleEvent, keyB)).toBe(false);
    expect(noteLiveIdleSignal(liveIdle, idleEvent, keyRelayB)).toBe(false);
  });

  it('TerminalDiffRegistry.clear removes all scoped handlers on account reset (P1-11)', () => {
    const registry = new TerminalDiffRegistry();
    let callsA = 0;
    let callsB = 0;
    registry.register('srv-1\0deck_cd_brain', () => { callsA += 1; });
    registry.register('https://relay-b.example\0srv-1\0deck_cd_brain', () => { callsB += 1; });
    expect(registry.size('srv-1\0deck_cd_brain')).toBe(1);
    registry.clear();
    registry.dispatch('srv-1\0deck_cd_brain', { sessionName: 'deck_cd_brain' } as never);
    registry.dispatch('https://relay-b.example\0srv-1\0deck_cd_brain', { sessionName: 'deck_cd_brain' } as never);
    expect(callsA).toBe(0);
    expect(callsB).toBe(0);
  });

  it('SHARE_CANCEL_FAILED_EVENT carries serverId, externalRelayOrigin, and shareTargetKey (P1-06)', () => {
    const received: ShareCancelFailure[] = [];
    const listener = (e: Event) => {
      received.push((e as CustomEvent<ShareCancelFailure>).detail);
    };
    window.addEventListener(SHARE_CANCEL_FAILED_EVENT, listener);
    try {
      notifyShareCancelFailure({
        reason: 'share-rate-limited',
        session: 'deck_cd_brain',
        serverId: 'srv-1',
        externalRelayOrigin: 'https://relay-a.example',
        shareTargetKey: 'share-1',
      });
    } finally {
      window.removeEventListener(SHARE_CANCEL_FAILED_EVENT, listener);
    }
    expect(received).toEqual([
      {
        reason: 'share-rate-limited',
        session: 'deck_cd_brain',
        serverId: 'srv-1',
        externalRelayOrigin: 'https://relay-a.example',
        shareTargetKey: 'share-1',
      },
    ]);
  });

  it('resolveGlobalVoiceActiveTarget keeps relayOrigin and accountUserId distinct for colliding serverIds', () => {
    const baseParams = {
      authenticated: true,
      selectedServerId: 'srv-same',
      serverName: 'DevBox',
      manualDashboard: false,
      activeSession: 'deck_cd_brain',
      focusedSubId: null,
      openSubIds: new Set<string>(),
      sessions: [{ name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'claude-code', state: 'idle' as const }],
      subSessions: [],
      pendingQuestions: [],
      getTimelineEvents: () => [],
    };
    const primaryTarget = resolveGlobalVoiceActiveTarget({
      ...baseParams,
      relayOrigin: undefined,
      accountUserId: 'user-a',
    });
    const relayTarget = resolveGlobalVoiceActiveTarget({
      ...baseParams,
      relayOrigin: 'https://relay-b.example',
      accountUserId: undefined,
    });
    expect(primaryTarget?.accountUserId).toBe('user-a');
    expect(primaryTarget?.relayOrigin).toBeUndefined();
    expect(relayTarget?.relayOrigin).toBe('https://relay-b.example');
    expect(relayTarget?.accountUserId).toBeUndefined();
  });

  it('app.tsx wires 4-tuple PC voice params, RD resolveHostWs, CronManager/SubSessionBar/SubSessionWindow relay props, and scoped registries with no bare fallbacks', () => {
    const src = readFileSync(APP_TSX_PATH, 'utf8');
    // PC voice 4-tuple pass-through & identity
    expect(src).toContain('relayOrigin: activeAggregateRelayUrl ?? undefined');
    expect(src).toContain('accountUserId: activeAggregateRelayUrl ? undefined : (auth?.userId ?? undefined)');
    expect(src).toContain('${payload.relayOrigin ?? \'\'}|${payload.accountUserId ?? \'\'}|${payload.serverId}|${payload.sessionName}');
    // RemoteDesktopWorkspace resolveHostWs wired
    expect(src).toContain('resolveHostWs={(machine) => getCurrentBoundWs(machine.serverId, {');
    // Wrapped active server diff/history applyers wired to SubSessionBar & pinned panels
    expect(src).toContain('onDiff: registerActiveServerDiffApplyer');
    expect(src).toContain('onDiff={registerActiveServerDiffApplyer}');
    // No bare fallback in terminal.diff or terminal.history dispatch
    expect(src).not.toContain('historyApplyersRef.current.get(msg.sessionName)');
    expect(src).not.toContain('chatScrollFnsRef.current.get(name)');
    expect(src).not.toContain('termFitFnsRef.current.get(activeSession)');
    expect(src).not.toContain('termFocusFnsRef.current.get(activeSession)');
    // Logout clears rcc_maximized_subs_ and scoped push target keys
    expect(src).toContain("k.startsWith('rcc_maximized_subs_')");
    expect(src).toContain("k.startsWith('rcc_push_target_')");
    expect(src).toContain("k.startsWith('rcc_push_quote_')");
    expect(src).toContain("k.startsWith('rcc_push_intent_')");
    // Explicit null primary relay must not fall back to activeAggregateRelayUrlRef (P0 #4)
    expect(src).toContain('externalRelayOrigin !== undefined ? externalRelayOrigin : activeAggregateRelayUrlRef.current');
    // Global events validate relay/account/server scope (P0 #6)
    expect(src).toContain('if (detail.serverId !== undefined && detail.serverId !== selectedServerIdRef.current) return;');
    expect(src).toContain('externalRelayOrigin: eventRelayOrigin');
    const nodesSrc = readFileSync(CONTROLLED_NODES_PATH, 'utf8');
    expect(nodesSrc).toContain("if (typeof detail.externalRelayOrigin === 'string' && detail.externalRelayOrigin.trim()) return;");
    expect(nodesSrc).toContain('if (currentAccountUserId && incomingAccount !== currentAccountUserId) return;');
    // Immutable legacy owner record + scoped tabOrder/pinnedTabs refs & sorts (Round 3 P0 #2)
    expect(src).toContain("const LEGACY_SESSION_PREF_OWNER_STORAGE_KEY = 'rcc_legacy_session_pref_owner_v1';");
    expect(src).toContain('tabOrderRef.current = scopedTabOrder;');
    expect(src).toContain('pinnedTabsRef.current = scopedPinnedTabs;');
    expect(src).toContain('sortSessionsByTabOrder(visibleMainSessions, scopedTabOrder, scopedPinnedTabs)');
    expect(src).toContain('takeTrackedShareCancelScope(msg.commandId)');
    // TaskPairStatusPanel producers snapshot owning target scope at render time (Round 4 P0 #1)
    const panelSrc = readFileSync(path.resolve(__dirname, '../src/components/TaskPairStatusPanel.tsx'), 'utf8');
    expect(panelSrc).toContain('const panelScopeSnapshot = useMemo(() => {');
    expect(panelSrc).toContain('...(panelScopeSnapshot.serverId ? { serverId: panelScopeSnapshot.serverId } : {}),');
    expect(panelSrc).toContain('panelScopeSnapshot.externalRelayOrigin !== undefined');
    // AppToast captures source target tuple at creation, prunes on switch, and validates on click (Round 4 P0 #1)
    expect(src).toContain('serverId: targetServerId ?? null,');
    expect(src).toContain('if (t.externalRelayOrigin === undefined || t.accountUserId === undefined) return;');
    expect(src).toContain("setToasts((prev) => prev.filter((toast) => !toast.sessionName && toast.kind !== 'idle' && !toast.openRepoLatest));");
  });

  it('drops Share A late cancel refusal at dispatch boundary after switching to Share B on the same account/server/session (Round 3 P0 #1)', () => {
    let activeShare = 'share-A';
    const unregister = setShareCancelActiveContextGetter(() => ({
      serverId: 'srv-1',
      externalRelayOrigin: null,
      accountUserId: 'user-a',
      shareTargetKey: activeShare,
    }));
    const received: ShareCancelFailure[] = [];
    const listener = (e: Event) => {
      received.push((e as CustomEvent<ShareCancelFailure>).detail);
    };
    window.addEventListener(SHARE_CANCEL_FAILED_EVENT, listener);
    try {
      trackShareCancelCommand('cmd-share-a', {
        session: 'deck_cd_brain',
        serverId: 'srv-1',
        externalRelayOrigin: null,
        accountUserId: 'user-a',
      });
      // Switch to Share B before Share A's HTTP/WS refusal arrives
      activeShare = 'share-B';
      notifyShareCancelFailure({
        commandId: 'cmd-share-a',
        reason: 'share-dispatch-changed',
        activeDispatchId: 'd-old',
        session: 'deck_cd_brain',
      });
      // MUST NOT dispatch onto window at all so Share B's stopRequested stays active
      expect(received).toHaveLength(0);
    } finally {
      unregister();
      window.removeEventListener(SHARE_CANCEL_FAILED_EVENT, listener);
    }
  });

  it('share-cancel-feedback fails closed on missing scope and preserves tracked initiation scope across server switch (P0 #1)', () => {
    const received: ShareCancelFailure[] = [];
    const listener = (e: Event) => {
      received.push((e as CustomEvent<ShareCancelFailure>).detail);
    };
    const unregister = setShareCancelActiveContextGetter(() => ({
      serverId: 'srv-a',
      externalRelayOrigin: null,
      accountUserId: 'user-a',
      shareTargetKey: 'share-a',
    }));
    window.addEventListener(SHARE_CANCEL_FAILED_EVENT, listener);
    try {
      // Missing scope MUST fail closed (never match active target)
      expect(doesShareCancelFailureMatchScope(
        { reason: 'share-dispatch-changed', session: 'deck_cd_brain' },
        { serverId: 'srv-b', externalRelayOrigin: null, accountUserId: 'user-a', shareTargetKey: 'share-a' },
      )).toBe(false);

      // Track command on srv-a (captures full initiation scope incl. shareTargetKey)
      trackShareCancelCommand('cmd-srv-a', {
        session: 'deck_cd_brain',
        serverId: 'srv-a',
        externalRelayOrigin: null,
        accountUserId: 'user-a',
      });

      // Late HTTP refusal after switching to srv-b MUST preserve srv-a scope and NOT match srv-b
      notifyShareCancelFailure({
        commandId: 'cmd-srv-a',
        reason: 'share-dispatch-changed',
        activeDispatchId: 'd-stale',
        session: 'deck_cd_brain',
      });
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        serverId: 'srv-a',
        externalRelayOrigin: null,
        accountUserId: 'user-a',
        shareTargetKey: 'share-a',
      });
      expect(doesShareCancelFailureMatchScope(received[0]!, {
        serverId: 'srv-b',
        externalRelayOrigin: null,
        accountUserId: 'user-a',
        shareTargetKey: 'share-a',
      })).toBe(false);
      expect(doesShareCancelFailureMatchScope(received[0]!, {
        serverId: 'srv-a',
        externalRelayOrigin: null,
        accountUserId: 'user-a',
        shareTargetKey: 'share-a',
      })).toBe(true);
    } finally {
      unregister();
      window.removeEventListener(SHARE_CANCEL_FAILED_EVENT, listener);
    }
  });
});
