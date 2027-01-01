import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIVE_CONTROL_TOOLS } from '@shared/live-control.js';
import type { ComputerUseHttpEnvelope } from '@shared/computer-use.js';
import { liveControlFleetRegistry } from '../src/lib/live-control/fleet-registry.js';
import { VisionSourceRouter } from '../src/lib/live-control/vision-router.js';
import { LiveControlActionExecutor } from '../src/lib/live-control/control-executor.js';

function okEnvelope(tool: string): ComputerUseHttpEnvelope {
  return {
    protocol: 'imcodes.computer_use.http.v1',
    version: 1,
    outcome: 'completed',
    result: {
      correlationId: 'cid',
      ok: true,
      tool: tool as never,
      content: [],
      durationMs: 12,
    },
  };
}

function notDispatchedUnavailable(): ComputerUseHttpEnvelope {
  return {
    protocol: 'imcodes.computer_use.http.v1',
    version: 1,
    outcome: 'not_dispatched',
    reason: 'target_unavailable',
  };
}

describe('LiveControlActionExecutor', () => {
  let cleanups: Array<() => void>;
  let router: VisionSourceRouter;
  let invokeMock: ReturnType<typeof vi.fn>;
  let onPreempt: ReturnType<typeof vi.fn>;
  let executor: LiveControlActionExecutor;

  beforeEach(() => {
    cleanups = [];
    liveControlFleetRegistry.resetAccountState();
    invokeMock = vi.fn(async (_target, payload) => okEnvelope(payload.tool));
    onPreempt = vi.fn();
    router = new VisionSourceRouter({
      captureScreenshot: vi.fn(async (targetId) => ({
        frame: {
          targetId,
          width: 960,
          height: 540,
          mimeType: 'image/jpeg',
          dataBase64: 'c2NyZWVu',
          capturedAt: Date.now(),
        },
        physicalWidth: 1920,
        physicalHeight: 1080,
      })),
    });
    executor = new LiveControlActionExecutor({
      visionRouter: router,
      fleetConcurrency: 2,
      invokeComputerUse: invokeMock as never,
      onPreempt: onPreempt as never,
    });

    liveControlFleetRegistry.setManualLocalNodeId('node_local');
    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-win',
      serverId: 'srv-win',
      nodeId: 'node_win',
      accountUserId: 'acct-companion',
      displayName: 'Win10',
      os: 'windows',
      online: true,
      canView: true,
      canExecute: true,
      slot: 1,
      width: 2000,
      height: 1000,
    }));
    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-mac',
      serverId: 'srv-mac',
      nodeId: 'node_mac',
      displayName: 'Mac Mini',
      os: 'macos',
      online: true,
      canView: true,
      canExecute: true,
      slot: 2,
      width: 1920,
      height: 1080,
    }));
  });

  afterEach(() => {
    for (const fn of cleanups) fn();
    router.stop();
    liveControlFleetRegistry.resetAccountState();
  });

  it('lists local (#0) and wall targets (#1, #2) and rejects invalid switch_view targets without altering view', async () => {
    const res = await executor.executeTool(LIVE_CONTROL_TOOLS.LIST_MACHINES, {}) as {
      ok: boolean;
      machines: Array<{ selector: string }>;
    };
    expect(res.ok).toBe(true);
    expect(res.machines.map((m) => m.selector)).toEqual(['#0', '#1', '#2']);

    await executor.executeTool(LIVE_CONTROL_TOOLS.SWITCH_VIEW, { mode: 'single', target: '#1' });
    const bad = await executor.executeTool(LIVE_CONTROL_TOOLS.SWITCH_VIEW, { mode: 'single', target: '#99' }) as {
      ok: boolean;
      error: string;
    };
    expect(bad.ok).toBe(false);
    expect(bad.error).toBe('target_not_found');
    expect(liveControlFleetRegistry.getState().focusedTargetId).toBe('host-win');
  });

  it('propagates companion accountUserId and blocks wall_grid coordinate clicks', async () => {
    await executor.executeTool(LIVE_CONTROL_TOOLS.SWITCH_VIEW, { mode: 'wall_grid' });
    const blocked = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: '#1',
      action: 'click',
      x: 500,
      y: 500,
    }) as { ok: boolean; error: string };
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toBe('wall_grid_coordinates_forbidden');

    await executor.executeTool(LIVE_CONTROL_TOOLS.SWITCH_VIEW, { mode: 'single', target: '#1' });
    const ok = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: '#1',
      action: 'click',
      x: 500,
      y: 500,
    }) as { ok: boolean };
    expect(ok.ok).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith(
      'srv-win',
      { tool: 'click', arguments: { x: 1000, y: 500, screen: true } },
      expect.objectContaining({ accountUserId: 'acct-companion' }),
    );
  });

  it('freezes fleet confirmation targets, hides token from model, rejects model token bypass, and is single-use', async () => {
    liveControlFleetRegistry.setConfirmFleetBroadcast(true);
    const pendingRes = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_FLEET, {
      targets: 'all',
      action: 'press_key',
      key: 'Enter',
    }) as Record<string, unknown>;

    expect(pendingRes.ok).toBe(false);
    expect(pendingRes.confirmationRequired).toBe(true);
    expect(pendingRes.confirmToken).toBeUndefined();
    expect(invokeMock).not.toHaveBeenCalled();

    // Model retrying with a forged token MUST still be blocked.
    const forged = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_FLEET, {
      targets: 'all',
      action: 'press_key',
      key: 'Enter',
      confirm_token: 'forged-token',
    }) as { ok: boolean; confirmationRequired: boolean };
    expect(forged.ok).toBe(false);
    expect(forged.confirmationRequired).toBe(true);
    expect(invokeMock).not.toHaveBeenCalled();

    // Adding a 3rd host AFTER prompt MUST NOT expand the confirmed snapshot!
    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-late',
      serverId: 'srv-late',
      displayName: 'Late Box',
      os: 'linux',
      online: true,
      canView: true,
      canExecute: true,
      slot: 3,
    }));

    const confirmed = await executor.confirmPendingFleetAction() as {
      ok: boolean;
      succeeded: number;
      failed: number;
    };
    expect(confirmed.ok).toBe(true);
    expect(confirmed.succeeded).toBe(2);
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(invokeMock.mock.calls.map((c) => c[0])).not.toContain('srv-late');

    // Duplicate confirm must fail cleanly (single-use).
    const replay = await executor.confirmPendingFleetAction() as { ok: boolean; error: string };
    expect(replay.ok).toBe(false);
    expect(replay.error).toBe('no_pending_confirmation');
  });

  it('cancels queued fleet targets when stopActions() is called mid-batch (concurrency 2, 3 targets)', async () => {
    liveControlFleetRegistry.setConfirmFleetBroadcast(false);
    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-linux',
      serverId: 'srv-linux',
      displayName: 'Linux Box',
      os: 'linux',
      online: true,
      canView: true,
      canExecute: true,
      slot: 3,
    }));

    const dispatched: string[] = [];
    const resolvers: Array<() => void> = [];
    invokeMock.mockImplementation((target: string, _payload: unknown, opts?: { signal?: AbortSignal }) => {
      dispatched.push(target);
      return new Promise((resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        resolvers.push(() => resolve(okEnvelope('press_key')));
      });
    });

    const fleetPromise = executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_FLEET, {
      targets: 'all',
      action: 'press_key',
      key: 'Escape',
    }) as Promise<{ ok: boolean; results: Array<{ targetId: string; error?: string }> }>;

    await Promise.resolve();
    expect(dispatched).toHaveLength(2);
    await executor.stopActions();
    for (const r of resolvers) r();

    const res = await fleetPromise;
    expect(res.ok).toBe(false);
    expect(dispatched).toHaveLength(2); // 3rd queued target MUST NOT dispatch!
    expect(res.results.some((r) => r.error === 'cancelled_before_dispatch')).toBe(true);
  });

  it('falls back to WebRTC ONLY on explicit not_dispatched + target_unavailable (never on uncertain outcomes)', async () => {
    const pointerClick = vi.fn(() => true);
    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-fb',
      serverId: 'srv-fb',
      displayName: 'Fallback Box',
      online: true,
      canView: true,
      canExecute: true,
      slot: 4,
      width: 1000,
      height: 500,
      getConnection: () => ({
        current: () => ({ inputEnabled: true }),
        pointerClick,
      }) as never,
    }));
    await executor.executeTool(LIVE_CONTROL_TOOLS.SWITCH_VIEW, { mode: 'single', target: 'host-fb' });

    // 1. dispatched_no_result -> NO replay!
    invokeMock.mockResolvedValueOnce({
      protocol: 'imcodes.computer_use.http.v1',
      version: 1,
      outcome: 'dispatched_no_result',
    });
    const r1 = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: 'host-fb', action: 'click', x: 500, y: 500,
    }) as { ok: boolean };
    expect(r1.ok).toBe(false);
    expect(pointerClick).not.toHaveBeenCalled();

    // 2. Network throw -> NO replay!
    invokeMock.mockRejectedValueOnce(new Error('network_reset'));
    const r2 = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: 'host-fb', action: 'click', x: 500, y: 500,
    }) as { ok: boolean };
    expect(r2.ok).toBe(false);
    expect(pointerClick).not.toHaveBeenCalled();

    // 3. target_forbidden -> NO replay!
    invokeMock.mockResolvedValueOnce({
      protocol: 'imcodes.computer_use.http.v1',
      version: 1,
      outcome: 'not_dispatched',
      reason: 'target_forbidden',
    });
    const r3 = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: 'host-fb', action: 'click', x: 500, y: 500,
    }) as { ok: boolean };
    expect(r3.ok).toBe(false);
    expect(pointerClick).not.toHaveBeenCalled();

    // 4. Explicit not_dispatched + target_unavailable -> ALLOWED fallback!
    invokeMock.mockResolvedValueOnce(notDispatchedUnavailable());
    const r4 = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: 'host-fb', action: 'click', x: 500, y: 500,
    }) as { ok: boolean };
    expect(r4.ok).toBe(true);
    expect(pointerClick).toHaveBeenCalledWith('left', 0.5, 0.5);
  });

  it('refuses coordinate actions when physical resolution is unknown and follows local rebind immediately', async () => {
    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-nosize',
      serverId: 'srv-nosize',
      displayName: 'No Size',
      online: true,
      canView: true,
      canExecute: true,
      slot: 5,
    }));
    await executor.executeTool(LIVE_CONTROL_TOOLS.SWITCH_VIEW, { mode: 'single', target: 'host-nosize' });
    const noSize = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: 'host-nosize', action: 'click', x: 500, y: 500,
    }) as { ok: boolean; error: string };
    expect(noSize.ok).toBe(false);
    expect(noSize.error).toBe('unknown_physical_resolution');

    // Rebinding local A -> B must immediately steer local default action to B (desktop PC App runtime).
    const prevPcApp = (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
    (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = { isElectron: true, localNode: {} };
    try {
      liveControlFleetRegistry.setManualLocalNodeId('node_local_a');
      await executor.executeTool(LIVE_CONTROL_TOOLS.SWITCH_VIEW, { mode: 'local' });
      liveControlFleetRegistry.setManualLocalNodeId('node_local_b');
      await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
        action: 'press_key',
        key: 'Enter',
      });
      expect(invokeMock).toHaveBeenLastCalledWith(
        'node_local_b',
        { tool: 'press_key', arguments: { key: 'Enter' } },
        expect.anything(),
      );
    } finally {
      if (prevPcApp === undefined) delete (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__;
      else (globalThis as { __IMCODES_PC_APP__?: unknown }).__IMCODES_PC_APP__ = prevPcApp;
    }
  });

  it('blocks coordinate actions if view switches to wall_grid while awaiting confirmation or mid-batch', async () => {
    liveControlFleetRegistry.setConfirmFleetBroadcast(true);
    await executor.executeTool(LIVE_CONTROL_TOOLS.SWITCH_VIEW, { mode: 'single', target: '#1' });
    await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_FLEET, {
      targets: 'all',
      action: 'click',
      x: 500,
      y: 500,
    });
    // User switches back to wall_grid BEFORE clicking confirm.
    await executor.executeTool(LIVE_CONTROL_TOOLS.SWITCH_VIEW, { mode: 'wall_grid' });
    const blocked = await executor.confirmPendingFleetAction() as { ok: boolean; error: string };
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toBe('wall_grid_coordinates_forbidden');
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('does not write late action logs or highlights after account reset', async () => {
    let resolveLate!: (env: ComputerUseHttpEnvelope) => void;
    invokeMock.mockImplementationOnce(() => new Promise((resolve) => { resolveLate = resolve; }));

    await executor.executeTool(LIVE_CONTROL_TOOLS.SWITCH_VIEW, { mode: 'single', target: '#1' });
    const actionPromise = executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: '#1',
      action: 'press_key',
      key: 'Enter',
    });

    liveControlFleetRegistry.resetAccountState();
    resolveLate(okEnvelope('press_key'));
    await actionPromise;

    expect(liveControlFleetRegistry.getState().actionLog).toHaveLength(0);
    expect(liveControlFleetRegistry.getTargetHighlightState('host-win').highlight).toBe('idle');
  });

  it('does not write late action logs or clobber highlights after same-account disconnect/stop', async () => {
    let resolvePrior!: (env: ComputerUseHttpEnvelope) => void;
    invokeMock.mockImplementationOnce(() => new Promise((resolve) => { resolvePrior = resolve; }));

    await executor.executeTool(LIVE_CONTROL_TOOLS.SWITCH_VIEW, { mode: 'single', target: '#1' });
    const actionPromise = executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: '#1',
      action: 'type_text',
      text: 'prior-session',
    });

    // Simulate same-account disconnect cleanup + subsequent reconnect highlight before prior RPC settles.
    await executor.stopActions(undefined, { recordLog: false });
    liveControlFleetRegistry.patchState({ actionLog: [] });
    liveControlFleetRegistry.clearAllHighlights();

    resolvePrior(okEnvelope('type_text'));
    await actionPromise;

    expect(liveControlFleetRegistry.getState().actionLog).toHaveLength(0);
    expect(liveControlFleetRegistry.getTargetHighlightState('host-win').highlight).toBe('idle');

    // Also verify a reconnected session's highlight is not clobbered by a prior cancelled request.
    let resolveStale!: (env: ComputerUseHttpEnvelope) => void;
    invokeMock.mockImplementationOnce(() => new Promise((resolve) => { resolveStale = resolve; }));
    const stalePromise = executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: '#1',
      action: 'press_key',
      key: 'Escape',
    });
    await executor.stopActions(undefined, { recordLog: false });
    liveControlFleetRegistry.patchState({ actionLog: [] });
    liveControlFleetRegistry.setTargetHighlight('host-win', 'acting');
    resolveStale(okEnvelope('press_key'));
    await stalePromise;
    expect(liveControlFleetRegistry.getState().actionLog).toHaveLength(0);
    expect(liveControlFleetRegistry.getTargetHighlightState('host-win').highlight).toBe('acting');
  });

  it('supports fuzzy #N target labels while keeping exact matches primary and rejecting invalid #99 foo', () => {
    expect(liveControlFleetRegistry.getRegisteredTarget('#1 m3-mac (online)')?.hostKey).toBe('host-win');
    expect(liveControlFleetRegistry.getRegisteredTarget('#2 Mac Mini (online)')?.hostKey).toBe('host-mac');
    expect(liveControlFleetRegistry.getRegisteredTarget('#99 Win10')).toBeUndefined();

    // Exact machine display name starting with "#1" must beat slot #1 fuzzy prefix.
    cleanups.push(liveControlFleetRegistry.registerWallTarget({
      hostKey: 'host-custom',
      serverId: 'srv-custom',
      displayName: '#1 Custom',
      online: true,
      canView: true,
      canExecute: true,
      slot: 7,
    }));
    expect(liveControlFleetRegistry.getRegisteredTarget('#1 Custom')?.hostKey).toBe('host-custom');
    expect(liveControlFleetRegistry.getRegisteredTarget('#1 other-label')?.hostKey).toBe('host-win');
  });

  it('supports inspect_screen(include_ui_tree) and UI-tree clicking while enforcing wall_grid and fail-closed guards', async () => {
    const axContent = [
      {
        type: 'text',
        text: 'Snapshot: snap_1\n[12] AXButton "Save" (x=100, y=200, w=80, h=40)\n[13] AXTextField "Search" (x=300, y=50, w=200, h=30)',
      },
    ];
    invokeMock.mockImplementation(async (_target, payload) => {
      if (payload.tool === 'accessibility_tree') {
        return {
          protocol: 'imcodes.computer_use.http.v1',
          version: 1,
          outcome: 'completed',
          result: { correlationId: 'ax', ok: true, tool: 'accessibility_tree', content: axContent, durationMs: 5 },
        };
      }
      return okEnvelope(payload.tool);
    });

    await executor.executeTool(LIVE_CONTROL_TOOLS.SWITCH_VIEW, { mode: 'single', target: '#1' });
    const inspected = await executor.executeTool(LIVE_CONTROL_TOOLS.INSPECT_SCREEN, {
      target: '#1',
      include_image: false,
      include_ui_tree: true,
    }) as { ok: boolean; uiTree?: { ok: boolean; elements?: Array<{ element_id: string; name: string }> } };
    expect(inspected.ok).toBe(true);
    expect(inspected.uiTree?.ok).toBe(true);
    expect(inspected.uiTree?.elements).toEqual([
      expect.objectContaining({ element_id: '12', role: 'AXButton', name: 'Save', bounds: { x: 100, y: 200, width: 80, height: 40 } }),
      expect.objectContaining({ element_id: '13', role: 'AXTextField', name: 'Search' }),
    ]);

    // Click by target_text dispatches exact physical center (140, 220) without double-normalizing.
    const clickedText = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: '#1',
      action: 'click',
      target_text: 'Save',
    }) as { ok: boolean };
    expect(clickedText.ok).toBe(true);
    expect(invokeMock).toHaveBeenLastCalledWith(
      'srv-win',
      { tool: 'click', arguments: { x: 140, y: 220, screen: true } },
      expect.anything(),
    );

    // Click by element_id works too.
    const clickedId = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: '#1',
      action: 'click',
      element_id: '13',
    }) as { ok: boolean };
    expect(clickedId.ok).toBe(true);
    expect(invokeMock).toHaveBeenLastCalledWith(
      'srv-win',
      { tool: 'click', arguments: { x: 400, y: 65, screen: true } },
      expect.anything(),
    );

    // Missing element fails closed (never clicks 0,0).
    invokeMock.mockClear();
    const missing = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: '#1',
      action: 'click',
      target_text: 'DoesNotExist',
    }) as { ok: boolean; error: string };
    expect(missing.ok).toBe(false);
    expect(missing.error).toBe('ui_element_not_found');
    expect(invokeMock).toHaveBeenCalledTimes(1); // Only accessibility_tree, never click!

    // wall_grid MUST block target_text / element_id / use_ui_tree clicks.
    await executor.executeTool(LIVE_CONTROL_TOOLS.SWITCH_VIEW, { mode: 'wall_grid' });
    invokeMock.mockClear();
    for (const extra of [{ target_text: 'Save' }, { element_id: '12' }, { use_ui_tree: true }]) {
      const blocked = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
        target: '#1',
        action: 'click',
        ...extra,
      }) as { ok: boolean; error: string };
      expect(blocked.ok).toBe(false);
      expect(blocked.error).toBe('wall_grid_coordinates_forbidden');
    }
    expect(invokeMock).not.toHaveBeenCalled();

    // Empty tree fails closed.
    await executor.executeTool(LIVE_CONTROL_TOOLS.SWITCH_VIEW, { mode: 'single', target: '#1' });
    invokeMock.mockResolvedValueOnce({
      protocol: 'imcodes.computer_use.http.v1',
      version: 1,
      outcome: 'completed',
      result: { correlationId: 'ax-empty', ok: true, tool: 'accessibility_tree', content: [], durationMs: 2 },
    });
    const emptyRes = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: '#1',
      action: 'click',
      target_text: 'Save',
    }) as { ok: boolean; error: string };
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.error).toBe('ui_tree_empty');
  });

  it('enforces operate_fleet mutual exclusion by field presence before validating values', async () => {
    liveControlFleetRegistry.setConfirmFleetBroadcast(false);
    invokeMock.mockClear();

    // Neither present
    const neither = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_FLEET, {
      targets: ['#1'],
    }) as { ok: boolean; error: string };
    expect(neither).toEqual({ ok: false, error: 'specify_either_action_or_batch_steps' });

    // Valid action + empty batch_steps array -> MUST reject!
    const actionWithEmptyBatch = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_FLEET, {
      targets: ['#1'],
      action: 'press_key',
      key: 'Enter',
      batch_steps: [],
    }) as { ok: boolean; error: string };
    expect(actionWithEmptyBatch).toEqual({ ok: false, error: 'specify_either_action_or_batch_steps' });

    // Invalid action + valid batch_steps -> MUST reject!
    const badActionWithBatch = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_FLEET, {
      targets: ['#1'],
      action: 'bogus_action',
      batch_steps: [{ action: 'press_key', key: 'Enter' }],
    }) as { ok: boolean; error: string };
    expect(badActionWithBatch).toEqual({ ok: false, error: 'specify_either_action_or_batch_steps' });

    // Both valid -> MUST reject!
    const bothValid = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_FLEET, {
      targets: ['#1'],
      action: 'press_key',
      key: 'Enter',
      batch_steps: [{ action: 'press_key', key: 'Escape' }],
    }) as { ok: boolean; error: string };
    expect(bothValid).toEqual({ ok: false, error: 'specify_either_action_or_batch_steps' });

    // Batch with a single invalid step -> MUST reject without silently stripping it.
    const invalidStep = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_FLEET, {
      targets: ['#1'],
      batch_steps: [{ action: 'press_key', key: 'Enter' }, { action: 'not_real' }],
    }) as { ok: boolean; error: string };
    expect(invalidStep).toEqual({ ok: false, error: 'invalid_fleet_action' });

    expect(invokeMock).not.toHaveBeenCalled();

    // Valid single action succeeds.
    const validAction = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_FLEET, {
      targets: ['#1'],
      action: 'press_key',
      key: 'Enter',
    }) as { ok: boolean };
    expect(validAction.ok).toBe(true);

    // Valid batch_steps succeeds.
    const validBatch = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_FLEET, {
      targets: ['#1'],
      batch_steps: [{ action: 'press_key', key: 'Enter' }],
    }) as { ok: boolean };
    expect(validBatch.ok).toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it('parses native macOS AX / Windows UIA trailing "(x,y wxh)" bounds including negative coords and fails inspect on empty tree', async () => {
    const nativeAxContent = [
      {
        type: 'text',
        text: [
          'App: Demo (pid 123)',
          'Window: "Main"',
          'Snapshot: snap_native_1',
          '[12] AXButton "Save" desc="Save document" id="btn_save" (100,200 80x40)',
          '[14] AXButton "LeftMonitor" (-200,100 80x40)',
          'truncated: 5 nodes omitted',
        ].join('\n'),
      },
    ];
    invokeMock.mockImplementation(async (_target, payload) => {
      if (payload.tool === 'accessibility_tree') {
        return {
          protocol: 'imcodes.computer_use.http.v1',
          version: 1,
          outcome: 'completed',
          result: { correlationId: 'ax-nat', ok: true, tool: 'accessibility_tree', content: nativeAxContent, durationMs: 4 },
        };
      }
      return okEnvelope(payload.tool);
    });

    await executor.executeTool(LIVE_CONTROL_TOOLS.SWITCH_VIEW, { mode: 'single', target: '#1' });
    const inspected = await executor.executeTool(LIVE_CONTROL_TOOLS.INSPECT_SCREEN, {
      target: '#1',
      include_image: false,
      include_ui_tree: true,
    }) as { ok: boolean; uiTree?: { ok: boolean; elements?: Array<{ element_id: string; native_id?: string; bounds?: unknown }> } };
    expect(inspected.ok).toBe(true);
    expect(inspected.uiTree?.ok).toBe(true);
    expect(inspected.uiTree?.elements).toEqual([
      expect.objectContaining({ element_id: '12', native_id: 'btn_save', bounds: { x: 100, y: 200, width: 80, height: 40 } }),
      expect.objectContaining({ element_id: '14', bounds: { x: -200, y: 100, width: 80, height: 40 } }),
    ]);

    // Click by text -> center (140, 220)
    await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, { target: '#1', action: 'click', target_text: 'Save' });
    expect(invokeMock).toHaveBeenLastCalledWith('srv-win', { tool: 'click', arguments: { x: 140, y: 220, screen: true } }, expect.anything());

    // Click by bracket element_id -> center (140, 220)
    await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, { target: '#1', action: 'click', element_id: '12' });
    expect(invokeMock).toHaveBeenLastCalledWith('srv-win', { tool: 'click', arguments: { x: 140, y: 220, screen: true } }, expect.anything());

    // Click by native id="..." -> center (140, 220)
    await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, { target: '#1', action: 'click', element_id: 'btn_save' });
    expect(invokeMock).toHaveBeenLastCalledWith('srv-win', { tool: 'click', arguments: { x: 140, y: 220, screen: true } }, expect.anything());

    // Negative multi-monitor bounds -> center (-160, 120)
    await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, { target: '#1', action: 'click', target_text: 'LeftMonitor' });
    expect(invokeMock).toHaveBeenLastCalledWith('srv-win', { tool: 'click', arguments: { x: -160, y: 120, screen: true } }, expect.anything());

    // inspect_screen(include_ui_tree=true) with empty tree returns explicit uiTree.ok=false error.
    invokeMock.mockResolvedValueOnce({
      protocol: 'imcodes.computer_use.http.v1',
      version: 1,
      outcome: 'completed',
      result: { correlationId: 'ax-empty', ok: true, tool: 'accessibility_tree', content: [], durationMs: 2 },
    });
    const emptyInspect = await executor.executeTool(LIVE_CONTROL_TOOLS.INSPECT_SCREEN, {
      target: '#1',
      include_image: false,
      include_ui_tree: true,
    }) as { ok: boolean; uiTree?: { ok: boolean; error?: string } };
    expect(emptyInspect.ok).toBe(true);
    expect(emptyInspect.uiTree).toEqual({ ok: false, error: 'ui_tree_empty' });
  });

  it('prioritizes snapshot element_id over numeric native_id collisions and rejects ambiguous native_id aliases', async () => {
    const collidingContent = [
      {
        type: 'text',
        text: [
          '[1] Button "Cancel" id="12" (0,10 100x30)',
          '[12] Button "Save" id="1002" (200,10 100x30)',
          '[20] Button "DupA" id="dup_btn" (0,60 100x30)',
          '[21] Button "DupB" id="dup_btn" (200,60 100x30)',
        ].join('\n'),
      },
    ];
    invokeMock.mockImplementation(async (_target, payload) => {
      if (payload.tool === 'accessibility_tree') {
        return {
          protocol: 'imcodes.computer_use.http.v1',
          version: 1,
          outcome: 'completed',
          result: { correlationId: 'ax-col', ok: true, tool: 'accessibility_tree', content: collidingContent, durationMs: 3 },
        };
      }
      return okEnvelope(payload.tool);
    });

    await executor.executeTool(LIVE_CONTROL_TOOLS.SWITCH_VIEW, { mode: 'single', target: '#1' });

    // Querying element_id="12" MUST click [12] Save (250,25), NOT [1] Cancel whose native id="12" (50,25).
    const saveClick = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: '#1',
      action: 'click',
      element_id: '12',
    }) as { ok: boolean };
    expect(saveClick.ok).toBe(true);
    expect(invokeMock).toHaveBeenLastCalledWith(
      'srv-win',
      { tool: 'click', arguments: { x: 250, y: 25, screen: true } },
      expect.anything(),
    );

    // Unique native_id with no matching snapshot element_id falls back cleanly -> [12] Save (250,25).
    const nativeFallback = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: '#1',
      action: 'click',
      element_id: '1002',
    }) as { ok: boolean };
    expect(nativeFallback.ok).toBe(true);
    expect(invokeMock).toHaveBeenLastCalledWith(
      'srv-win',
      { tool: 'click', arguments: { x: 250, y: 25, screen: true } },
      expect.anything(),
    );

    // Ambiguous duplicate native_id must fail closed without dispatching any click.
    const clicksBefore = invokeMock.mock.calls.filter(([, p]) => p.tool === 'click').length;
    const dupClick = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: '#1',
      action: 'click',
      element_id: 'dup_btn',
    }) as { ok: boolean; error?: string };
    expect(dupClick).toEqual(expect.objectContaining({ ok: false, error: 'ui_element_ambiguous' }));
    const clicksAfter = invokeMock.mock.calls.filter(([, p]) => p.tool === 'click').length;
    expect(clicksAfter).toBe(clicksBefore);
  });
});
