import { describe, expect, it } from 'vitest';
import { LIVE_CONTROL_VOICE_SUMMARY_COMMAND } from '../../shared/live-control-voice-summary.js';
import { evaluateShareCommand } from '../src/ws/share-policy.js';

function makeShareState(role: 'viewer' | 'participant', targetKind: 'session' | 'server') {
  return {
    userId: 'u-share',
    grantId: 'g-1',
    target: targetKind === 'server'
      ? { kind: 'server' as const, serverId: 'srv-1' }
      : { kind: 'session' as const, serverId: 'srv-1', sessionName: 'deck_proj_brain' },
    coveredSessionNames: new Set(['deck_proj_brain']),
    coveredProjects: new Set(['proj']),
    snapshot: {
      effectiveRole: role,
      serverParticipantAuthority: targetKind === 'server' && role === 'participant',
      expiresAt: Date.now() + 60_000,
      allowedCommands: [],
    },
    epoch: 1,
    fetchedAt: Date.now(),
  } as never;
}

describe('share policy guard for live_control.append_voice_summary', () => {
  const baseMsg = {
    type: LIVE_CONTROL_VOICE_SUMMARY_COMMAND,
    commandId: 'cmd-1',
    sessionName: 'deck_proj_brain',
    payload: { callId: 'vc_1', turns: [{ role: 'user', text: 'hi', ts: 1 }] },
  };

  it('denies read-only viewer sockets (both session and server shares)', () => {
    const resSession = evaluateShareCommand({
      msg: baseMsg,
      state: makeShareState('viewer', 'session'),
      now: Date.now(),
      runtimeType: 'transport',
      activeDispatchId: null,
    });
    expect(resSession.allowed).toBe(false);

    const resServer = evaluateShareCommand({
      msg: baseMsg,
      state: makeShareState('viewer', 'server'),
      now: Date.now(),
      runtimeType: 'transport',
      activeDispatchId: null,
    });
    expect(resServer.allowed).toBe(false);
  });

  it('denies tab-share participants and allows whole-server participants', () => {
    const resTab = evaluateShareCommand({
      msg: baseMsg,
      state: makeShareState('participant', 'session'),
      now: Date.now(),
      runtimeType: 'transport',
      activeDispatchId: null,
    });
    expect(resTab.allowed).toBe(false);

    const resServer = evaluateShareCommand({
      msg: baseMsg,
      state: makeShareState('participant', 'server'),
      now: Date.now(),
      runtimeType: 'transport',
      activeDispatchId: null,
    });
    expect(resServer.allowed).toBe(true);
  });
});
