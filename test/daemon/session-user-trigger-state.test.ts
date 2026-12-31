import { beforeEach, describe, expect, it } from 'vitest';
import { AUTOMATION_WEBHOOK_SOURCE, AUTOMATION_WEBHOOK_TRIGGER_TAG } from '../../shared/automation-webhooks.js';
import { CHAT_MESSAGE_ORIGINS } from '../../shared/chat-message-origin.js';
import { SDK_SUBAGENT_WAKE_CLIENT_MESSAGE_PREFIX } from '../../shared/sdk-subagent-status.js';
import {
  clearProcessSessionUserTriggeredTurn,
  isUserTriggeredTurnEntry,
  recordProcessSessionUserTriggeredTurn,
  resetProcessSessionUserTriggeredTurnsForTests,
  resolveSessionUserTriggeredTurn,
} from '../../src/daemon/session-user-trigger-state.js';

describe('session-user-trigger-state', () => {
  beforeEach(() => {
    resetProcessSessionUserTriggeredTurnsForTests();
  });

  it('distinguishes real human entries (including human ask answers) from all automated/agent origins', () => {
    expect(isUserTriggeredTurnEntry({ text: '帮我重构登录流程' })).toBe(true);
    expect(isUserTriggeredTurnEntry({ text: '选 A', askAnswer: true })).toBe(true);
    expect(isUserTriggeredTurnEntry({ text: 'async answer', askAsyncAnswer: true })).toBe(true);

    expect(isUserTriggeredTurnEntry({ text: 'ok', messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM })).toBe(false);
    expect(isUserTriggeredTurnEntry({ text: 'ok', messageOrigin: CHAT_MESSAGE_ORIGINS.AGENT })).toBe(false);
    expect(isUserTriggeredTurnEntry({ text: 'audit', peerAudit: { id: 'a1' } })).toBe(false);
    expect(isUserTriggeredTurnEntry({ text: 'reply', delegationReply: { id: 'd1' } })).toBe(false);
    expect(isUserTriggeredTurnEntry({ text: 'ref', supervisionReference: { id: 's1' } })).toBe(false);
    expect(isUserTriggeredTurnEntry({ text: 'cmd', commandMode: true })).toBe(false);
    expect(isUserTriggeredTurnEntry({ text: 'nudge', askQuestionAutoNudge: true })).toBe(false);
    expect(isUserTriggeredTurnEntry({ text: 'deferred', askDeferredInternal: true })).toBe(false);
    expect(isUserTriggeredTurnEntry({
      clientMessageId: `${SDK_SUBAGENT_WAKE_CLIENT_MESSAGE_PREFIX}:abc`,
      text: 'wake',
    })).toBe(false);
    expect(isUserTriggeredTurnEntry({ text: 'cron', cronRun: { scheduleId: 'c1' } })).toBe(false);
    expect(isUserTriggeredTurnEntry({ text: 'p2p', p2pRunId: 'p1' })).toBe(false);
    expect(isUserTriggeredTurnEntry({ text: 'pair', automation: true })).toBe(false);
    expect(isUserTriggeredTurnEntry({ text: 'webhook', externalEventSource: AUTOMATION_WEBHOOK_SOURCE })).toBe(false);
    expect(isUserTriggeredTurnEntry({
      text: `<${AUTOMATION_WEBHOOK_TRIGGER_TAG} id="w1" provider="github" event="push">\nbody\n</${AUTOMATION_WEBHOOK_TRIGGER_TAG}>`,
    })).toBe(false);
  });

  it('prefers live transport runtime flag over process fallback and returns null when unknown', () => {
    expect(resolveSessionUserTriggeredTurn('deck_s1', null)).toBeNull();

    recordProcessSessionUserTriggeredTurn('deck_s1', true);
    expect(resolveSessionUserTriggeredTurn('deck_s1', null)).toBe(true);

    // Live transport runtime reporting false overrides stale process fallback true.
    expect(resolveSessionUserTriggeredTurn('deck_s1', { isCurrentTurnUserTriggered: () => false })).toBe(false);

    // Live transport runtime reporting null falls back to process tracker.
    expect(resolveSessionUserTriggeredTurn('deck_s1', { isCurrentTurnUserTriggered: () => null })).toBe(true);

    clearProcessSessionUserTriggeredTurn('deck_s1');
    expect(resolveSessionUserTriggeredTurn('deck_s1', null)).toBeNull();
  });
});
