import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPcAppLocalAutomationController,
  type LocalAutomationChildProcessLike,
  type SafeStorageLike,
} from '../src/local-automation-ipc.js';
import {
  createDefaultLocalAutomationConfig,
  type LocalAutomationConfig,
} from '../src/shared-local-automation.js';

function createFakeChild(
  onCommand?: (
    cmd: Record<string, unknown>,
    emitEvent: (ev: Record<string, unknown>) => void,
  ) => void,
): LocalAutomationChildProcessLike {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let buffer = '';
  const emitEvent = (ev: Record<string, unknown>) => {
    stdout.write(`${JSON.stringify(ev)}\n`);
  };
  const stdin = new PassThrough();
  stdin.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let nl = buffer.indexOf('\n');
    while (nl !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) {
        onCommand?.(JSON.parse(line) as Record<string, unknown>, emitEvent);
      }
      nl = buffer.indexOf('\n');
    }
  });
  return Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    pid: 4242,
    killed: false,
    kill: vi.fn(() => {
      emitter.emit('exit', 0, null);
      return true;
    }),
  });
}

function createFakeSafeStorage(): SafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
  };
}

describe('local-automation IPC keep-awake fields', () => {
  let tempDir = '';
  let helperBin = '';

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-la-keepawake-'));
    helperBin = path.join(tempDir, 'imcodes-local-automation');
    writeFileSync(helperBin, '#!/bin/sh\n', { mode: 0o755 });
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('defaults omitted keepAwakeWhileNear / keepAwakeActive to false and preserves live true values', async () => {
    const legacyCfgPath = path.join(tempDir, 'local-automation.json');
    writeFileSync(
      legacyCfgPath,
      JSON.stringify({
        version: 1,
        bluetooth: { enabled: true, lockThresholdDbm: -90, unlockThresholdDbm: -58 },
      }),
    );

    const receivedConfigs: LocalAutomationConfig[] = [];
    let helperCfg: LocalAutomationConfig = {
      ...createDefaultLocalAutomationConfig(),
      bluetooth: {
        ...createDefaultLocalAutomationConfig().bluetooth,
        enabled: true,
      },
    };
    let liveKeepAwakeActive: boolean | undefined;
    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: helperBin,
      safeStorage: createFakeSafeStorage(),
      spawnImpl: () => createFakeChild((cmd, emitEvent) => {
        if (cmd.cmd === 'get_state') {
          emitEvent({
            event: 'state_snapshot',
            id: cmd.id,
            config: structuredClone(helperCfg),
            pcLocked: false,
            proximityStatus: {
              pcLocked: false,
              bleState: 'scanning',
              bleCompanionSeen: false,
              bleCompanionVerified: false,
              armedForLock: true,
              weakStreak: 0,
              weakThresholdCount: 3,
              nearStreak: 0,
              nearThresholdCount: 2,
              cooldownRemainingSec: 0,
              ...(liveKeepAwakeActive !== undefined ? { keepAwakeActive: liveKeepAwakeActive } : {}),
              devices: [],
            },
          });
        } else if (cmd.cmd === 'update_config') {
          helperCfg = structuredClone(cmd.config as LocalAutomationConfig);
          receivedConfigs.push(structuredClone(helperCfg));
          liveKeepAwakeActive = helperCfg.bluetooth.keepAwakeWhileNear;
          emitEvent({ event: 'ack', id: cmd.id, ok: true });
          emitEvent({
            event: 'proximity_status',
            status: {
              pcLocked: false,
              bleState: 'scanning',
              bleCompanionSeen: false,
              bleCompanionVerified: false,
              armedForLock: true,
              weakStreak: 0,
              weakThresholdCount: 3,
              nearStreak: 0,
              nearThresholdCount: 2,
              cooldownRemainingSec: 0,
              keepAwakeActive: liveKeepAwakeActive,
              devices: [],
            },
          });
        }
      }),
      autoStart: true,
    });

    const initial = await controller.getState();
    expect(initial.config.bluetooth.keepAwakeWhileNear).toBe(false);
    expect(initial.proximityStatus?.keepAwakeActive).toBe(false);

    const nextCfg = structuredClone(initial.config);
    nextCfg.bluetooth.keepAwakeWhileNear = true;
    const updated = await controller.updateConfig(nextCfg);
    expect(updated.ok).toBe(true);
    expect(receivedConfigs).toHaveLength(1);
    expect(receivedConfigs[0].bluetooth.keepAwakeWhileNear).toBe(true);

    await new Promise((r) => setTimeout(r, 15));
    const after = await controller.getState();
    expect(after.config.bluetooth.keepAwakeWhileNear).toBe(true);
    expect(after.proximityStatus?.keepAwakeActive).toBe(true);
    controller.stop();
  });
});
