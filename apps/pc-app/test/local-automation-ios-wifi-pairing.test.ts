import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPcAppLocalAutomationController,
  PC_APP_LOCAL_AUTOMATION_CHANNELS,
  type LocalAutomationChildProcessLike,
} from '../src/local-automation-ipc.js';
import type { LocalAutomationState } from '../src/shared-local-automation.js';

function createFakeChild(
  onCommand?: (
    cmd: Record<string, unknown>,
    emitEvent: (ev: Record<string, unknown>) => void,
    proc: EventEmitter,
  ) => void,
) {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const sentLines: Record<string, unknown>[] = [];
  let buffer = '';

  const emitEvent = (ev: Record<string, unknown>) => {
    stdout.write(`${JSON.stringify(ev)}\n`);
  };

  const proc = Object.assign(emitter, {
    stdout,
    stderr,
    stdin: {
      write: (chunk: string) => {
        buffer += chunk;
        let idx = buffer.indexOf('\n');
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line) {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            sentLines.push(parsed);
            onCommand?.(parsed, emitEvent, emitter);
          }
          idx = buffer.indexOf('\n');
        }
        return true;
      },
      end: vi.fn(),
    },
    killed: false,
    kill: vi.fn(() => {
      proc.killed = true;
      queueMicrotask(() => emitter.emit('exit', 0, null));
      return true;
    }),
    sentLines,
    emitEvent,
    crash: (code = 1) => emitter.emit('exit', code, null),
  }) as unknown as LocalAutomationChildProcessLike & {
    sentLines: Record<string, unknown>[];
    emitEvent: (ev: Record<string, unknown>) => void;
    crash: (code?: number) => void;
  };

  return proc;
}

describe('PC App local-automation iOS Wi-Fi RemotePairing IPC', () => {
  let tempDir: string;
  let helperBin: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-la-wifi-pair-'));
    helperBin = path.join(tempDir, 'imcodes-local-automation');
    writeFileSync(helperBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('streams started -> pin_ready -> paired -> phone_devices and waits for terminal ack', async () => {
    const snapshots: LocalAutomationState[] = [];
    let emitRef!: (ev: Record<string, unknown>) => void;
    let lastCmdId = '';
    const sentCmds: Record<string, unknown>[] = [];

    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: helperBin,
      sendToRenderer: (ch, payload) => {
        if (ch === PC_APP_LOCAL_AUTOMATION_CHANNELS.changed) {
          snapshots.push(payload as LocalAutomationState);
        }
      },
      spawnImpl: () => createFakeChild((cmd, emitEvent) => {
        emitRef = emitEvent;
        sentCmds.push(cmd);
        if (cmd.cmd === 'pair_ios_wifi' && !lastCmdId) {
          lastCmdId = String(cmd.id);
        } else if (cmd.cmd === 'get_state') {
          emitEvent({ event: 'ack', id: cmd.id, ok: true });
        }
      }),
      autoStart: true,
    });

    let resolved = false;
    const pairPromise = controller.pairIosWifi({
      deviceId: ' 00008140-001148123CC0801C ',
      mode: 'wireless',
      timeoutSec: 999,
      hostName: ' IM-Mac ',
    }).then((res) => {
      resolved = true;
      return res;
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(sentCmds.at(-1)).toMatchObject({
      cmd: 'pair_ios_wifi',
      deviceId: '00008140-001148123CC0801C',
      mode: 'wireless',
      timeoutSec: 300,
      hostName: 'IM-Mac',
    });

    // Intermediate started event MUST NOT resolve pairPromise early.
    emitRef({
      event: 'ios_wifi_pairing_status',
      id: lastCmdId,
      udid: '00008140-001148123CC0801C',
      mode: 'wireless',
      status: 'started',
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(resolved).toBe(false);
    expect(snapshots.at(-1)?.iosWifiPairing).toMatchObject({
      active: true,
      status: 'started',
      mode: 'wireless',
      udid: '00008140-001148123CC0801C',
    });

    // Intermediate pin_ready event MUST stream the 6-digit PIN and still wait for ack.
    emitRef({
      event: 'ios_wifi_pairing_status',
      id: lastCmdId,
      udid: '00008140-001148123CC0801C',
      mode: 'wireless',
      status: 'pin_ready',
      pin: '482910',
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(resolved).toBe(false);
    expect(snapshots.at(-1)?.iosWifiPairing).toMatchObject({
      active: true,
      status: 'pin_ready',
      pin: '482910',
    });

    // Concurrent pair call returning busy MUST NOT clobber the active pin_ready state.
    const busyPromise = controller.pairIosWifi({ mode: 'auto' });
    await new Promise((r) => setTimeout(r, 10));
    const busyCmdId = String(sentCmds.at(-1)?.id);
    emitRef({ event: 'ack', id: busyCmdId, ok: false, error: 'ios_wifi_pairing_in_progress' });
    expect(await busyPromise).toEqual({ ok: false, error: 'ios_wifi_pairing_in_progress' });
    expect((await controller.getState()).iosWifiPairing).toMatchObject({
      active: true,
      status: 'pin_ready',
      pin: '482910',
    });

    // Paired status + refreshed phone_devices + final ack complete the RPC.
    emitRef({
      event: 'ios_wifi_pairing_status',
      id: lastCmdId,
      udid: '00008140-001148123CC0801C',
      mode: 'wireless',
      status: 'paired',
    });
    emitRef({
      event: 'phone_devices',
      devices: [{
        platform: 'ios',
        id: '00008140-001148123CC0801C',
        name: 'iPhone 16',
        connected: true,
        status: 'coredevice_ready',
        capabilities: ['wifi', 'lock', 'ocr', 'coredevice_screenshot', 'coredevice_hid', 'swipe', 'tap'],
      }],
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(resolved).toBe(false);

    emitRef({ event: 'ack', id: lastCmdId, ok: true });
    const res = await pairPromise;
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.state?.iosWifiPairing).toMatchObject({
        active: false,
        status: 'paired',
        udid: '00008140-001148123CC0801C',
      });
      expect(res.state?.phoneDevices[0]?.status).toBe('coredevice_ready');
    }

    controller.stop();
  });

  it('uses extended RPC timeout beyond the default 15s and rejects invalid mode', async () => {
    vi.useFakeTimers();
    let emitRef!: (ev: Record<string, unknown>) => void;
    let pairCmdId = '';

    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: helperBin,
      spawnImpl: () => createFakeChild((cmd, emitEvent) => {
        emitRef = emitEvent;
        if (cmd.cmd === 'pair_ios_wifi') pairCmdId = String(cmd.id);
      }),
      autoStart: true,
    });

    expect(await controller.pairIosWifi({ mode: 'bogus' as any })).toEqual({
      ok: false,
      error: 'invalid_ios_wifi_pair_mode',
    });

    // timeoutSec=20 => RPC timeout must be (20 + 15) * 1000 = 35_000 ms (NOT 15_000 ms).
    const pairPromise = controller.pairIosWifi({ mode: 'usb', timeoutSec: 20 });
    await vi.advanceTimersByTimeAsync(25_000);
    emitRef({
      event: 'ios_wifi_pairing_status',
      id: pairCmdId,
      udid: 'UDID-USB',
      mode: 'usb',
      status: 'paired',
    });
    emitRef({ event: 'ack', id: pairCmdId, ok: true });
    await vi.advanceTimersByTimeAsync(50);

    const res = await pairPromise;
    expect(res.ok).toBe(true);
    controller.stop();
  });

  it('marks active pairing failed and rejects cleanly if helper exits mid-pairing', async () => {
    const snapshots: LocalAutomationState[] = [];
    let procRef!: ReturnType<typeof createFakeChild>;

    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: helperBin,
      sendToRenderer: (ch, payload) => {
        if (ch === PC_APP_LOCAL_AUTOMATION_CHANNELS.changed) {
          snapshots.push(payload as LocalAutomationState);
        }
      },
      spawnImpl: () => {
        procRef = createFakeChild((cmd, emitEvent) => {
          if (cmd.cmd === 'pair_ios_wifi') {
            emitEvent({
              event: 'ios_wifi_pairing_status',
              id: cmd.id,
              udid: 'UDID-WIFI',
              mode: 'auto',
              status: 'started',
            });
          }
        });
        return procRef;
      },
      autoStart: true,
    });

    const pairPromise = controller.pairIosWifi({ deviceId: 'UDID-WIFI', mode: 'auto' });
    await new Promise((r) => setTimeout(r, 20));
    expect(snapshots.at(-1)?.iosWifiPairing?.active).toBe(true);

    procRef.crash(1);
    const res = await pairPromise;
    expect(res).toEqual({ ok: false, error: 'helper_exited' });
    expect(snapshots.at(-1)?.iosWifiPairing).toMatchObject({
      active: false,
      status: 'failed',
      error: 'helper_exited',
    });

    controller.stop();
  });
});
