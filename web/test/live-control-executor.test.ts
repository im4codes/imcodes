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
        targetId,
        width: 1920,
        height: 1080,
        mimeType: 'image/jpeg',
        dataBase64: 'c2NyZWVu',
        capturedAt: Date.now(),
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

  it('lists local (#0) and wall targets (#1, #2) accurately', async () => {
    const res = await executor.executeTool(LIVE_CONTROL_TOOLS.LIST_MACHINES, {}) as {
      ok: boolean;
      machines: Array<{ selector: string; name: string }>;
    };
    expect(res.ok).toBe(true);
    expect(res.machines.map((m) => m.selector)).toEqual(['#0', '#1', '#2']);
  });

  it('blocks coordinate actions in wall_grid mode and allows them after switch_view(single)', async () => {
    await executor.executeTool(LIVE_CONTROL_TOOLS.SWITCH_VIEW, { mode: 'wall_grid' });
    const blocked = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: '#1',
      action: 'click',
      x: 500,
      y: 500,
    }) as { ok: boolean; error: string };
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toBe('wall_grid_coordinates_forbidden');
    expect(invokeMock).not.toHaveBeenCalled();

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
      expect.any(AbortSignal),
    );
  });

  it('enforces multi-machine confirmation banner when confirmFleetBroadcast is enabled', async () => {
    liveControlFleetRegistry.setConfirmFleetBroadcast(true);
    const pendingRes = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_FLEET, {
      targets: 'all',
      action: 'press_key',
      key: 'Enter',
    }) as { ok: boolean; confirmationRequired: boolean; confirmToken: string };

    expect(pendingRes.ok).toBe(false);
    expect(pendingRes.confirmationRequired).toBe(true);
    expect(invokeMock).not.toHaveBeenCalled();
    expect(liveControlFleetRegistry.getState().pendingFleetConfirmation?.token).toBe(pendingRes.confirmToken);

    const forgedRes = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_FLEET, {
      targets: 'all',
      action: 'press_key',
      key: 'Enter',
      confirm_token: 'forged-token',
    }) as { ok: boolean; confirmationRequired: boolean };
    expect(forgedRes.ok).toBe(false);
    expect(forgedRes.confirmationRequired).toBe(true);
    expect(invokeMock).not.toHaveBeenCalled();

    const confirmed = await executor.confirmPendingFleetAction() as {
      ok: boolean;
      succeeded: number;
      failed: number;
    };
    expect(confirmed.ok).toBe(true);
    expect(confirmed.succeeded).toBe(2);
    expect(confirmed.failed).toBe(0);
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(liveControlFleetRegistry.getState().pendingFleetConfirmation).toBeNull();
  });

  it('filters fleet targets by OS and executes batch_steps when confirmation is disabled', async () => {
    liveControlFleetRegistry.setConfirmFleetBroadcast(false);
    const res = await executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_FLEET, {
      targets: { os: 'win' },
      batch_steps: [
        { action: 'type_text', text: 'hello' },
        { action: 'press_key', key: 'Return' },
      ],
    }) as { ok: boolean; succeeded: number };

    expect(res.ok).toBe(true);
    expect(res.succeeded).toBe(1);
    expect(invokeMock).toHaveBeenCalledWith(
      'srv-win',
      {
        tool: 'action_batch',
        arguments: {
          steps: [
            { tool: 'type_text', arguments: { text: 'hello' } },
            { tool: 'press_key', arguments: { key: 'Return' } },
          ],
        },
      },
      expect.any(AbortSignal),
    );
  });

  it('aborts in-flight action immediately on human preemption', async () => {
    let seenSignal: AbortSignal | undefined;
    invokeMock.mockImplementationOnce(async (_target, _payload, signal) => {
      seenSignal = signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });

    const promise = executor.executeTool(LIVE_CONTROL_TOOLS.OPERATE_MACHINE, {
      target: '#1',
      action: 'press_key',
      key: 'Escape',
    }) as Promise<{ ok: boolean; error: string }>;

    const aborted = executor.preemptTarget('host-win');
    expect(aborted).toBe(true);
    expect(seenSignal?.aborted).toBe(true);
    expect(onPreempt).toHaveBeenCalledTimes(1);

    const result = await promise;
    expect(result.ok).toBe(false);
    expect(result.error).toBe('aborted');
  });

  it('falls back to inspect_screen metadata without image payload when include_image=false', async () => {
    const res = await executor.executeTool(LIVE_CONTROL_TOOLS.INSPECT_SCREEN, {
      target: '#0',
      include_image: false,
    }) as { ok: boolean; width: number; height: number; image?: unknown };
    expect(res.ok).toBe(true);
    expect(res.width).toBe(1920);
    expect(res.height).toBe(1080);
    expect(res.image).toBeUndefined();
  });
});
