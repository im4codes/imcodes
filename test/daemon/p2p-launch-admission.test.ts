import { describe, expect, it } from 'vitest';

import {
  evaluateP2pLaunchAdmission,
  hasActiveP2pRunForMainSession,
} from '../../src/daemon/p2p-launch-admission.js';

describe('P2P launch admission', () => {
  it('allows normal manual launches', () => {
    expect(evaluateP2pLaunchAdmission({
      mainSession: 'deck_proj',
      origin: { kind: 'manual', commandId: 'manual-1' },
      activeRuns: [],
    })).toEqual({ ok: true });
  });

  it('detects active manual Team runs by owning main session without treating terminal runs as busy', () => {
    expect(hasActiveP2pRunForMainSession([
      {
        id: 'manual-active',
        mainSession: 'deck_proj',
        initiatorSession: 'deck_proj_brain',
        status: 'running',
        launchOrigin: { kind: 'manual', commandId: 'manual-1' },
      },
      {
        id: 'manual-done',
        mainSession: 'deck_proj',
        initiatorSession: 'deck_proj_brain',
        status: 'completed',
        launchOrigin: { kind: 'manual', commandId: 'manual-2' },
      },
    ], 'deck_proj')).toBe(true);

    expect(hasActiveP2pRunForMainSession([
      {
        id: 'manual-done',
        mainSession: 'deck_proj',
        initiatorSession: 'deck_proj_brain',
        status: 'completed',
        launchOrigin: { kind: 'manual', commandId: 'manual-2' },
      },
      {
        id: 'other-active',
        mainSession: 'deck_other',
        initiatorSession: 'deck_other_brain',
        status: 'running',
        launchOrigin: { kind: 'manual', commandId: 'manual-3' },
      },
    ], 'deck_proj')).toBe(false);
  });
});
