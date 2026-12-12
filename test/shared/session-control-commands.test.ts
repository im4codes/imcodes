import { describe, expect, it } from 'vitest';
import {
  classifySessionControlCommand,
  getSessionControlTimelineFeedback,
  getSessionControlTimelineFeedbackById,
  isDaemonHandledSessionControlSend,
  isSessionHandoffCommandText,
  isSessionModelSwitchCommandText,
  isSessionControlCommandText,
  isSlashControlCommandText,
  SESSION_CONTROL_TIMELINE_REASON_USER_COMPACT,
  SESSION_CONTROL_TIMELINE_STATE_COMPACTING,
  SESSION_CONTROL_TIMELINE_REASON_USER_CANCEL,
  SESSION_CONTROL_TIMELINE_STATE_STOPPING,
  shouldHideOptimisticUserMessageForSessionControl,
  shouldHideTimelineUserMessageForSessionControl,
  shouldResetProcessPreferenceContextForSessionControl,
  shouldResetTransportPreferenceContextForSessionControl,
} from '../../shared/session-control-commands.js';

describe('session control command abstraction', () => {
  it('models /compact as a provider-dispatched command hidden from user message surfaces', () => {
    expect(classifySessionControlCommand('  /compact  ')).toMatchObject({
      id: 'compact',
      handling: 'provider-dispatched',
      timelineUserMessage: 'hidden',
      optimisticUserMessage: 'hidden',
      timelineFeedback: {
        state: SESSION_CONTROL_TIMELINE_STATE_COMPACTING,
        reason: SESSION_CONTROL_TIMELINE_REASON_USER_COMPACT,
      },
      daemonHandledReceiptAck: false,
      resetsProcessPreferenceContext: true,
      resetsTransportPreferenceContextOnSend: true,
    });
    expect(getSessionControlTimelineFeedback('/compact')).toEqual({
      state: SESSION_CONTROL_TIMELINE_STATE_COMPACTING,
      reason: SESSION_CONTROL_TIMELINE_REASON_USER_COMPACT,
    });
    expect(getSessionControlTimelineFeedbackById('compact')).toEqual({
      state: SESSION_CONTROL_TIMELINE_STATE_COMPACTING,
      reason: SESSION_CONTROL_TIMELINE_REASON_USER_COMPACT,
    });
    expect(shouldHideTimelineUserMessageForSessionControl('/compact')).toBe(true);
    expect(shouldHideOptimisticUserMessageForSessionControl('/compact')).toBe(true);
    expect(shouldResetTransportPreferenceContextForSessionControl('/compact')).toBe(true);
  });

  it('models /clear as daemon-managed and still visible as a control message', () => {
    expect(classifySessionControlCommand('/clear')).toMatchObject({
      id: 'clear',
      handling: 'daemon-managed',
      timelineUserMessage: 'visible',
      optimisticUserMessage: 'visible',
      timelineFeedback: null,
      daemonHandledReceiptAck: true,
      resetsProcessPreferenceContext: true,
      resetsTransportPreferenceContextOnSend: false,
    });
    expect(isDaemonHandledSessionControlSend('/clear')).toBe(true);
    expect(shouldHideTimelineUserMessageForSessionControl('/clear')).toBe(false);
    expect(shouldHideOptimisticUserMessageForSessionControl('/clear')).toBe(false);
  });

  it('models /stop as hidden user text with explicit timeline feedback', () => {
    expect(classifySessionControlCommand('/stop')).toMatchObject({
      id: 'stop',
      handling: 'daemon-managed',
      timelineUserMessage: 'hidden',
      optimisticUserMessage: 'hidden',
      timelineFeedback: {
        state: SESSION_CONTROL_TIMELINE_STATE_STOPPING,
        reason: SESSION_CONTROL_TIMELINE_REASON_USER_CANCEL,
      },
      daemonHandledReceiptAck: true,
      resetsProcessPreferenceContext: false,
      resetsTransportPreferenceContextOnSend: false,
    });
    expect(getSessionControlTimelineFeedback('/stop')).toEqual({
      state: SESSION_CONTROL_TIMELINE_STATE_STOPPING,
      reason: SESSION_CONTROL_TIMELINE_REASON_USER_CANCEL,
    });
    expect(getSessionControlTimelineFeedbackById('stop')).toEqual({
      state: SESSION_CONTROL_TIMELINE_STATE_STOPPING,
      reason: SESSION_CONTROL_TIMELINE_REASON_USER_CANCEL,
    });
    expect(shouldHideTimelineUserMessageForSessionControl('/stop')).toBe(true);
    expect(shouldHideOptimisticUserMessageForSessionControl('/stop')).toBe(true);
  });

  it('only matches exact control commands, not slash commands with arguments', () => {
    expect(isSessionControlCommandText('/compact now', 'compact')).toBe(false);
    expect(isSessionControlCommandText('/handoff now', 'handoff')).toBe(false);
    expect(classifySessionControlCommand('/clear please')).toBeNull();
    expect(classifySessionControlCommand('/handoff please')).toBeNull();
    expect(shouldResetProcessPreferenceContextForSessionControl('/model gpt-5.4')).toBe(false);
  });

  it('models /handoff as a daemon-managed command with visible user message and process preference reset', () => {
    expect(classifySessionControlCommand('  /handoff  ')).toMatchObject({
      id: 'handoff',
      handling: 'daemon-managed',
      timelineUserMessage: 'visible',
      optimisticUserMessage: 'visible',
      timelineFeedback: null,
      daemonHandledReceiptAck: true,
      resetsProcessPreferenceContext: true,
      resetsTransportPreferenceContextOnSend: false,
    });
    expect(isSessionHandoffCommandText('/handoff')).toBe(true);
    expect(isSessionHandoffCommandText(' /handoff ')).toBe(true);
    expect(isSessionHandoffCommandText('/handoff extra')).toBe(false);
    expect(isDaemonHandledSessionControlSend('/handoff')).toBe(true);
    expect(shouldHideTimelineUserMessageForSessionControl('/handoff')).toBe(false);
    expect(shouldHideOptimisticUserMessageForSessionControl('/handoff')).toBe(false);
    expect(shouldResetProcessPreferenceContextForSessionControl('/handoff')).toBe(true);
    expect(shouldResetTransportPreferenceContextForSessionControl('/handoff')).toBe(false);
  });

  it('recognizes complete model-switch commands without matching ordinary prose', () => {
    expect(isSessionModelSwitchCommandText('/model gpt-5.4')).toBe(true);
    expect(isSessionModelSwitchCommandText('  /model anthropic/claude-sonnet-4-5  ')).toBe(true);
    expect(isSessionModelSwitchCommandText('/model\tgpt-5.4')).toBe(true);
    expect(isSessionModelSwitchCommandText('/model')).toBe(false);
    expect(isSessionModelSwitchCommandText('/modelfoo')).toBe(false);
    expect(isSessionModelSwitchCommandText('Please run /model gpt-5.4')).toBe(false);
  });

  it('distinguishes real slash control commands from Unix paths and malformed tokens', () => {
    for (const cmd of [
      '/compact',
      '  /clear  ',
      '/handoff',
      '/stop',
      '/model gpt-5.4',
      '/thinking high',
      '/effort medium',
      '/fast on',
      '/help',
      '/status',
      '/cost',
      '/usage',
      '/tools',
      '/context',
      '/steer fix bug',
      '/queue',
      '/approval',
      '/resume abc',
      '/restart',
      '/opsx:propose change',
    ]) {
      expect(isSlashControlCommandText(cmd), cmd).toBe(true);
    }

    for (const nonCmd of [
      '/www/ztx-new/secrets/admin-credentials.json 下载到本机',
      '  /tmp/test.log check',
      '/etc/hosts',
      '/home/k/foo',
      '/a/b',
      '/foo.json',
      '/.env',
      '//unc/path',
      '/',
      '/123',
      'please /stop after this',
      '',
      '   ',
      null,
      undefined,
    ]) {
      expect(isSlashControlCommandText(nonCmd), String(nonCmd)).toBe(false);
    }
  });
});
