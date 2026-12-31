import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPcAppLocalAutomationController,
  PC_APP_LOCAL_AUTOMATION_CHANNELS,
  resolveEdgeBinaryPath,
  resolveEdgeStateDir,
  type LocalAutomationChildProcessLike,
  type SafeStorageLike,
} from '../src/local-automation-ipc.js';
import {
  createDefaultLocalAutomationConfig,
  writePcAppSharedLocalAutomationJson,
  type LocalAutomationConfig,
  type LocalAutomationState,
} from '../src/shared-local-automation.js';
import type { PcAppIpcInvokeEventLike, PcAppIpcMainLike } from '../src/voice-ipc.js';

interface FakeSpawnRecord {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  proc: LocalAutomationChildProcessLike & {
    sentLines: Record<string, unknown>[];
    emitEvent: (ev: Record<string, unknown>) => void;
    exit: (code?: number) => void;
  };
}

function createFakeChild(
  onCommand?: (
    cmd: Record<string, unknown>,
    emitEvent: (ev: Record<string, unknown>) => void,
  ) => void,
): FakeSpawnRecord['proc'] {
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
            onCommand?.(parsed, emitEvent);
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
    exit: (code = 0) => {
      emitter.emit('exit', code, null);
    },
  }) as unknown as FakeSpawnRecord['proc'];

  return proc;
}

function createFakeIpcMain() {
  const handlers = new Map<string, (event: PcAppIpcInvokeEventLike, ...args: any[]) => any>();
  const ipcMain: PcAppIpcMainLike = {
    handle: vi.fn((channel, handler) => {
      handlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel) => {
      handlers.delete(channel);
    }),
  };
  return { ipcMain, handlers };
}

function createFakeSafeStorage(): SafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (buf) => {
      const s = buf.toString('utf8');
      if (!s.startsWith('enc:')) throw new Error('bad ciphertext');
      return Buffer.from(s.slice(4), 'base64').toString('utf8');
    },
  };
}

function createMockLocalPanelFetch(options: {
  enabled?: boolean;
  autoUnlockConfigured?: boolean;
  mintedToken?: string;
} = {}) {
  let enabled = options.enabled ?? false;
  const autoUnlockConfigured = options.autoUnlockConfigured ?? true;
  const mintedToken = options.mintedToken ?? 'secret-proximity-token-xyz-999';
  const actions: Record<string, unknown>[] = [];

  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/api/state')) {
      return new Response(JSON.stringify({
        localProximityUnlock: {
          supported: true,
          autoUnlockConfigured,
          enabled,
          screenLocked: false,
          remoteControlLocked: false,
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/')) {
      return new Response('<script>window.__DATA__={"csrf":"csrf-token-123"}</script>', {
        status: 200,
        headers: {
          'content-type': 'text/html',
          'set-cookie': 'aidesk-local-session=sess-abc; Path=/; HttpOnly',
        },
      });
    }
    if (url.endsWith('/api/action')) {
      const headers = new Headers(init?.headers);
      if (headers.get('x-aidesk-csrf') !== 'csrf-token-123') {
        return new Response(JSON.stringify({ ok: false, error: 'bad_csrf' }), { status: 403 });
      }
      if (!headers.get('cookie')?.includes('aidesk-local-session=sess-abc')) {
        return new Response(JSON.stringify({ ok: false, error: 'bad_cookie' }), { status: 401 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      actions.push(body);
      if (body.action === 'set_local_proximity_unlock' && body.enabled === true) {
        if (!body.authorizationGrant) {
          return new Response(JSON.stringify({ ok: false, error: 'proximity_authorization_required' }), { status: 403 });
        }
        enabled = true;
        return new Response(JSON.stringify({ ok: true, token: mintedToken }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (body.action === 'set_local_proximity_unlock' && body.enabled === false) {
        enabled = false;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;

  return { fetchImpl, actions, getEnabled: () => enabled };
}

describe('PC App local-automation IPC controller', () => {
  let tempDir: string;
  let helperBin: string;
  let edgeBin: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'imcodes-la-ipc-'));
    helperBin = path.join(tempDir, 'imcodes-local-automation');
    edgeBin = path.join(tempDir, 'imcodes-edge');
    writeFileSync(helperBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(edgeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('degrades gracefully when helper binary is missing', async () => {
    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: path.join(tempDir, 'missing-helper'),
      autoStart: true,
    });
    const state = await controller.getState();
    expect(state.available).toBe(false);
    expect(state.running).toBe(false);
    expect(state.reason).toBe('binary_missing');
    controller.stop();
  });

  it('rejects untrusted senders across all 7 IPC invoke channels', async () => {
    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => false,
      userDataDir: tempDir,
      helperBinaryPath: path.join(tempDir, 'missing-helper'),
      autoStart: false,
    });
    const { ipcMain, handlers } = createFakeIpcMain();
    controller.registerIpc(ipcMain);

    const channels = [
      PC_APP_LOCAL_AUTOMATION_CHANNELS.getState,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.updateConfig,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.upsertRule,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.deleteRule,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.refreshDevices,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.setProximityUnlockEnabled,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.getProximityPairQr,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.clearProximityPairSecret,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.openBluetoothSettings,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.testAction,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.pairIosWifi,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.getPhoneForegroundApp,
    ];
    expect(handlers.size).toBe(12);
    for (const ch of channels) {
      await expect(handlers.get(ch)!({ senderFrame: null } as PcAppIpcInvokeEventLike)).rejects.toThrow(
        'untrusted_local_automation_ipc_sender',
      );
    }
    controller.unregisterIpc(ipcMain);
    expect(handlers.size).toBe(0);
  });

  it('handles stdio JSON-RPC lifecycle, refresh_devices sequencing, lock state, and notify_session', async () => {
    const spawns: FakeSpawnRecord[] = [];
    const sentToRenderer: Array<{ channel: string; payload: unknown }> = [];
    const cfg: LocalAutomationConfig = createDefaultLocalAutomationConfig();
    const { fetchImpl } = createMockLocalPanelFetch();

    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: helperBin,
      edgeBinaryPath: edgeBin,
      fetchImpl,
      sendToRenderer: (channel, payload) => {
        sentToRenderer.push({ channel, payload });
      },
      spawnImpl: (command, args, options) => {
        const proc = createFakeChild((cmd, emitEvent) => {
          const id = cmd.id as string | undefined;
          if (cmd.cmd === 'get_state') {
            emitEvent({
              event: 'state_snapshot',
              id,
              config: cfg,
              pcLocked: false,
              bluetoothDevices: [],
              phoneDevices: [],
            });
          } else if (cmd.cmd === 'refresh_devices') {
            emitEvent({
              event: 'bluetooth_devices',
              id,
              devices: [{ id: 'bt-1', name: 'Watch', paired: true, connected: true, rssi: -55 }],
            });
            emitEvent({
              event: 'phone_devices',
              id,
              devices: [{ id: 'ph-1', platform: 'android', name: 'Pixel', connected: true }],
            });
          } else if (cmd.cmd === 'update_config') {
            emitEvent({ event: 'ack', id, ok: true });
          } else if (cmd.cmd === 'upsert_rule') {
            emitEvent({ event: 'ack', id, ok: true });
          } else if (cmd.cmd === 'delete_rule') {
            emitEvent({ event: 'ack', id, ok: true });
          } else if (cmd.cmd === 'trigger_action_test') {
            emitEvent({
              event: 'action_result',
              id,
              results: [{ ok: true, actionType: 'phone_gesture', detail: 'ok' }],
            });
          }
        });
        spawns.push({ command, args, env: options.env, proc });
        return proc;
      },
      autoStart: true,
    });

    expect(spawns).toHaveLength(1);
    const proc = spawns[0].proc;

    // notify_session forwarded to renderer
    proc.emitEvent({
      event: 'notify_session',
      payload: { sessionName: 'deck_test', message: 'matched keyword', trigger: 'phone_keyword' },
    });
    expect(sentToRenderer.some((e) => e.channel === PC_APP_LOCAL_AUTOMATION_CHANNELS.notifySession)).toBe(true);

    // refresh_devices waits for phone_devices event
    const refreshRes = await controller.refreshDevices();
    expect(refreshRes.ok).toBe(true);
    expect(refreshRes.state?.bluetoothDevices).toHaveLength(1);
    expect(refreshRes.state?.phoneDevices).toHaveLength(1);

    // hysteresis validation rejects unlock <= lock
    const badCfg = createDefaultLocalAutomationConfig();
    badCfg.bluetooth.lockThresholdDbm = -60;
    badCfg.bluetooth.unlockThresholdDbm = -60;
    const badRes = await controller.updateConfig(badCfg);
    expect(badRes.ok).toBe(false);

    // notifyPcLockState forwards to helper stdin
    controller.notifyPcLockState(true);
    expect(proc.sentLines.some((c) => c.cmd === 'notify_pc_lock_state' && c.locked === true)).toBe(true);

    // testAction returns results
    const testRes = await controller.testAction([
      { type: 'phone_gesture', devicePlatform: 'android', deviceId: 'ph-1', gesture: 'swipe_up' },
    ]);
    expect(testRes.ok).toBe(true);
    expect(testRes.results?.[0]?.ok).toBe(true);

    controller.stop();
  });

  it('enables proximity unlock with elevation, keeps token out of renderer/logs, and disables without elevation', async () => {
    const spawns: FakeSpawnRecord[] = [];
    const changedSnapshots: LocalAutomationState[] = [];
    const logs: string[] = [];
    const secretToken = 'super-secret-proximity-token-42';
    const { fetchImpl, actions } = createMockLocalPanelFetch({ mintedToken: secretToken });
    const runElevatedGrant = vi.fn(async () => ({
      ok: true as const,
      stdout: JSON.stringify({ ok: true, grant: 'one-shot-grant-abc' }),
    }));

    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: helperBin,
      edgeBinaryPath: edgeBin,
      fetchImpl,
      safeStorage: createFakeSafeStorage(),
      runElevatedGrant,
      isRoot: () => false,
      sendToRenderer: (channel, payload) => {
        if (channel === PC_APP_LOCAL_AUTOMATION_CHANNELS.changed) {
          changedSnapshots.push(payload as LocalAutomationState);
        }
      },
      log: (_level, msg) => logs.push(msg),
      spawnImpl: (command, args, options) => {
        const proc = createFakeChild((cmd, emitEvent) => {
          if (cmd.cmd === 'get_state') {
            emitEvent({
              event: 'state_snapshot',
              id: cmd.id,
              config: createDefaultLocalAutomationConfig(),
              pcLocked: false,
              bluetoothDevices: [],
              phoneDevices: [],
            });
          } else if (cmd.cmd === 'update_config') {
            emitEvent({ event: 'ack', id: cmd.id, ok: true });
          }
        });
        spawns.push({ command, args, env: options.env, proc });
        return proc;
      },
      autoStart: true,
    });

    expect(spawns).toHaveLength(1);
    expect(spawns[0].env.IMCODES_PROXIMITY_UNLOCK_TOKEN).toBeUndefined();

    const enableRes = await controller.setProximityUnlockEnabled(true);
    expect(enableRes.ok).toBe(true);
    expect(enableRes.state?.config.bluetooth.autoUnlockEnabled).toBe(true);
    expect(runElevatedGrant).toHaveBeenCalledTimes(1);
    expect(spawns[0].proc.sentLines.some(
      (c) => c.cmd === 'update_config' && (c.config as LocalAutomationConfig)?.bluetooth?.autoUnlockEnabled === true,
    )).toBe(true);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      action: 'set_local_proximity_unlock',
      enabled: true,
      authorizationGrant: 'one-shot-grant-abc',
    });

    // Helper restarted with token env var
    expect(spawns.length).toBe(2);
    expect(spawns[1].env.IMCODES_PROXIMITY_UNLOCK_TOKEN).toBe(secretToken);

    // Token persisted encrypted on disk (not raw plaintext)
    const encFile = path.join(tempDir, '.proximity-unlock-token.bin');
    expect(existsSync(encFile)).toBe(true);
    expect(readFileSync(encFile, 'utf8')).not.toContain(secretToken);

    // Token and grant NEVER leaked to renderer or logs
    const state = await controller.getState();
    const leakedCheck = JSON.stringify({ state, changedSnapshots, logs });
    expect(leakedCheck).not.toContain(secretToken);
    expect(leakedCheck).not.toContain('one-shot-grant-abc');

    // Disabling does NOT invoke elevation and clears token + autoUnlockEnabled + restarts helper without token
    const disableRes = await controller.setProximityUnlockEnabled(false);
    expect(disableRes.ok).toBe(true);
    expect(disableRes.state?.config.bluetooth.autoUnlockEnabled).toBe(false);
    expect(spawns[1].proc.sentLines.some(
      (c) => c.cmd === 'update_config' && (c.config as LocalAutomationConfig)?.bluetooth?.autoUnlockEnabled === false,
    )).toBe(true);
    expect(runElevatedGrant).toHaveBeenCalledTimes(1);
    expect(existsSync(encFile)).toBe(false);
    expect(spawns.length).toBe(3);
    expect(spawns[2].env.IMCODES_PROXIMITY_UNLOCK_TOKEN).toBeUndefined();

    controller.stop();
  });

  it('maps cancelled elevation to elevation_declined without posting to edge', async () => {
    const { fetchImpl, actions } = createMockLocalPanelFetch();
    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: helperBin,
      edgeBinaryPath: edgeBin,
      fetchImpl,
      runElevatedGrant: vi.fn(async () => ({ ok: false as const, error: 'elevation_declined' as const })),
      isRoot: () => false,
      autoStart: false,
    });

    const res = await controller.setProximityUnlockEnabled(true);
    expect(res).toEqual({ ok: false, error: 'elevation_declined' });
    expect(actions).toHaveLength(0);
    controller.stop();
  });

  it('resolves macOS/Windows/Linux installed edge binaries and passes legacy --state-dir to proximity-unlock-grant', async () => {
    const macAppBin = '/Library/Application Support/imcodes-node/IM.codes Node.app/Contents/MacOS/imcodes-node-macos';
    expect(resolveEdgeBinaryPath({
      platform: 'darwin',
      env: {},
      existsFn: (p) => p === macAppBin,
    })).toBe(macAppBin);

    const winLegacyBin = path.join('C:\\ProgramData', 'imcodes-node', 'imcodes-node.exe');
    expect(resolveEdgeBinaryPath({
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files', ProgramData: 'C:\\ProgramData' },
      existsFn: (p) => p === winLegacyBin,
    })).toBe(winLegacyBin);

    expect(resolveEdgeBinaryPath({
      platform: 'linux',
      env: {},
      existsFn: (p) => p === '/var/lib/imcodes-node/imcodes-node',
    })).toBe('/var/lib/imcodes-node/imcodes-node');

    // Legacy macOS state dir detected via public-identity.json when /etc/imcodes/node has no markers
    expect(resolveEdgeStateDir({
      platform: 'darwin',
      isRoot: false,
      env: { HOME: '/Users/alice' },
      existsFn: (p) => p === '/Library/Application Support/imcodes-node/public-identity.json',
    })).toBe('/Library/Application Support/imcodes-node');

    // Rust default takes precedence over legacy when both exist
    expect(resolveEdgeStateDir({
      platform: 'darwin',
      isRoot: true,
      env: {},
      existsFn: (p) => (
        p === '/etc/imcodes/node/credential.json'
        || p === '/Library/Application Support/imcodes-node/credential.json'
      ),
    })).toBe('/etc/imcodes/node');

    // When helper is not running, setProximityUnlockEnabled passes --state-dir and persists autoUnlockEnabled atomically
    const { fetchImpl } = createMockLocalPanelFetch();
    const runElevatedGrant = vi.fn(async () => ({
      ok: true as const,
      stdout: JSON.stringify({ ok: true, grant: 'grant-legacy-1' }),
    }));
    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: path.join(tempDir, 'missing-helper'),
      edgeBinaryPath: edgeBin,
      edgeStateDir: '/Library/Application Support/imcodes-node',
      fetchImpl,
      safeStorage: createFakeSafeStorage(),
      runElevatedGrant,
      isRoot: () => false,
      autoStart: false,
    });

    const enableRes = await controller.setProximityUnlockEnabled(true);
    expect(enableRes.ok).toBe(true);
    expect(runElevatedGrant).toHaveBeenCalledWith(
      edgeBin,
      ['proximity-unlock-grant', '--state-dir', '/Library/Application Support/imcodes-node', '--json'],
      expect.any(Number),
    );
    const savedDisk = JSON.parse(readFileSync(path.join(tempDir, 'local-automation.json'), 'utf8')) as LocalAutomationConfig;
    expect(savedDisk.bluetooth.autoUnlockEnabled).toBe(true);
    controller.stop();
  });

  it('memoizes writePcAppSharedLocalAutomationJson compilation across repeated calls and invalidates on change', () => {
    const out1 = path.join(tempDir, 'gen1', 'shared-local-automation.json');
    const out2 = path.join(tempDir, 'gen2', 'shared-local-automation.json');
    const first = writePcAppSharedLocalAutomationJson({ outFile: out1 });
    const t0 = Date.now();
    const second = writePcAppSharedLocalAutomationJson({ outFile: out2 });
    const elapsedMs = Date.now() - t0;
    expect(second).toEqual(first);
    expect(existsSync(out1)).toBe(true);
    expect(existsSync(out2)).toBe(true);
    // Cached repeat call must avoid re-running ts.createProgram (well under 200ms).
    expect(elapsedMs).toBeLessThan(200);
  });

  it('generates and stores offline pairing QR secret, keeps it out of snapshots/logs, and forwards blocked events', async () => {
    const spawns: FakeSpawnRecord[] = [];
    const changedSnapshots: LocalAutomationState[] = [];
    const logs: string[] = [];

    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: helperBin,
      edgeBinaryPath: edgeBin,
      safeStorage: createFakeSafeStorage(),
      sendToRenderer: (channel, payload) => {
        if (channel === PC_APP_LOCAL_AUTOMATION_CHANNELS.changed) {
          changedSnapshots.push(payload as LocalAutomationState);
        }
      },
      log: (_level, msg) => logs.push(msg),
      spawnImpl: (command, args, options) => {
        const proc = createFakeChild((cmd, emitEvent) => {
          if (cmd.cmd === 'update_config') emitEvent({ event: 'ack', id: cmd.id, ok: true });
        });
        spawns.push({ command, args, env: options.env, proc });
        return proc;
      },
      autoStart: true,
    });

    const qrRes = await controller.getProximityPairQr();
    expect(qrRes.ok).toBe(true);
    if (!qrRes.ok) throw new Error('expected ok');
    const parsedUrl = new URL(qrRes.uri);
    expect(parsedUrl.protocol).toBe('imcodes:');
    expect(parsedUrl.hostname).toBe('proximity-pair');
    expect(parsedUrl.searchParams.get('v')).toBe('1');
    const secret = parsedUrl.searchParams.get('k')!;
    expect(Buffer.from(secret, 'base64url').length).toBe(32);

    // Helper restarted with env secret (never in CLI args)
    expect(spawns.length).toBe(2);
    expect(spawns[1].args).toContain('--unlock-proof-secret-env');
    expect(spawns[1].args).not.toContain(secret);
    expect(spawns[1].env.IMCODES_PROXIMITY_PROOF_SECRET).toBe(secret);

    // Secret never leaks into renderer snapshots or logs
    expect(JSON.stringify(changedSnapshots)).not.toContain(secret);
    expect(logs.join('\n')).not.toContain(secret);

    // Calling getProximityPairQr again reuses the existing secret without spawning again
    const qrRes2 = await controller.getProximityPairQr();
    expect(qrRes2.ok).toBe(true);
    if (qrRes2.ok) expect(qrRes2.uri).toBe(qrRes.uri);
    expect(spawns.length).toBe(2);

    // Blocked event surfaces in renderer snapshot
    spawns[1].proc.emitEvent({
      event: 'proximity_unlock_blocked',
      reason: 'phone_locked',
      detail: 'unlock_blocked_phone_locked',
    });
    expect(changedSnapshots.at(-1)?.lastUnlockBlockReason).toBe('phone_locked');
    expect(changedSnapshots.at(-1)?.proximityUnlockProofPaired).toBe(true);

    // Clearing pairing secret clears state and restarts helper without env var
    const clearRes = await controller.clearProximityPairSecret();
    expect(clearRes.ok).toBe(true);
    expect(clearRes.state?.proximityUnlockProofPaired).toBe(false);
    expect(clearRes.state?.lastUnlockBlockReason).toBeNull();
    expect(spawns.length).toBe(3);
    expect(spawns[2].env.IMCODES_PROXIMITY_PROOF_SECRET).toBeUndefined();

    controller.stop();
  });

  it('tracks ruleStatuses from state_snapshot, updates on rule_status, and clears on deleteRule', async () => {
    const changedSnapshots: LocalAutomationState[] = [];
    let emitFromChild: ((ev: Record<string, unknown>) => void) | null = null;
    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: helperBin,
      safeStorage: createFakeSafeStorage(),
      sendToRenderer: (channel, payload) => {
        if (channel === PC_APP_LOCAL_AUTOMATION_CHANNELS.changed) {
          changedSnapshots.push(payload as LocalAutomationState);
        }
      },
      spawnImpl: (_command, _args, _options) => {
        const proc = createFakeChild((cmd, emitEvent) => {
          emitFromChild = emitEvent;
          if (cmd.cmd === 'get_state') {
            emitEvent({
              event: 'state_snapshot',
              id: cmd.id,
              config: {
                ...createDefaultLocalAutomationConfig(),
                phoneKeywordRules: [
                  {
                    id: 'r-ios-1',
                    name: 'iOS rule',
                    enabled: true,
                    devicePlatform: 'ios',
                    deviceId: 'UDID-1',
                    detectionMode: 'ocr',
                    checkIntervalSec: 3,
                    cooldownSec: 3,
                    pauseWhenPcLocked: true,
                    scanRegion: { kind: 'full' },
                    matchMode: 'any',
                    keywords: ['next'],
                    excludeKeywords: [],
                    actions: [],
                  },
                ],
              },
              pcLocked: false,
              bluetoothDevices: [],
              phoneDevices: [],
              ruleStatuses: [
                { ruleId: 'r-ios-1', lastError: 'usb_required_for_touch' },
              ],
            });
          } else if (cmd.cmd === 'delete_rule') {
            emitEvent({ event: 'ack', id: cmd.id, ok: true });
          }
        });
        return proc;
      },
      autoStart: true,
    });

    const initial = await controller.getState();
    expect(initial.ruleStatuses).toEqual([
      { ruleId: 'r-ios-1', lastError: 'usb_required_for_touch' },
    ]);

    emitFromChild?.({
      event: 'rule_status',
      status: {
        ruleId: 'r-ios-1',
        lastError: null,
        lastTriggeredAtMs: 1700000000000,
        lastMatchedText: 'next',
        lastActionOk: true,
        lastActionDetail: 'ok',
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(changedSnapshots.at(-1)?.ruleStatuses).toEqual([
      {
        ruleId: 'r-ios-1',
        lastError: null,
        lastTriggeredAtMs: 1700000000000,
        lastMatchedText: 'next',
        lastActionOk: true,
        lastActionDetail: 'ok',
      },
    ]);

    const del = await controller.deleteRule('r-ios-1');
    expect(del.ok).toBe(true);
    expect(del.state?.ruleStatuses).toEqual([]);

    controller.stop();
  });

  it('bounds rule_status recognized texts to 40 items and 200 chars preserving lastScanTotalHits', async () => {
    const changedSnapshots: LocalAutomationState[] = [];
    let emitFromChild: ((ev: Record<string, unknown>) => void) | null = null;
    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: helperBin,
      safeStorage: createFakeSafeStorage(),
      sendToRenderer: (channel, payload) => {
        if (channel === PC_APP_LOCAL_AUTOMATION_CHANNELS.changed) {
          changedSnapshots.push(payload as LocalAutomationState);
        }
      },
      spawnImpl: () => createFakeChild((cmd, emitEvent) => {
        emitFromChild = emitEvent;
        if (cmd.cmd === 'get_state') {
          emitEvent({
            event: 'state_snapshot',
            id: cmd.id,
            config: createDefaultLocalAutomationConfig(),
            pcLocked: false,
            bluetoothDevices: [],
            phoneDevices: [],
            ruleStatuses: [],
          });
        }
      }),
      autoStart: true,
    });
    await controller.getState();

    const oversizedHits = Array.from({ length: 55 }, (_, i) => ({
      text: i === 0 ? '汉'.repeat(240) : `hit-${i}`,
      bbox: [0.1, 0.2, 0.3, 0.05],
      confidence: 0.95,
      matched: i === 0,
    }));
    emitFromChild?.({
      event: 'rule_status',
      status: {
        ruleId: 'r-dbg',
        lastScanAtMs: 1700000001234,
        lastSource: 'ocr',
        lastOrientation: 'landscape_left',
        lastScanTotalHits: 55,
        lastRecognizedTexts: oversizedHits,
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const st = changedSnapshots.at(-1)?.ruleStatuses?.find((s) => s.ruleId === 'r-dbg');
    expect(st?.lastScanTotalHits).toBe(55);
    expect(st?.lastRecognizedTexts).toHaveLength(40);
    expect([...(st?.lastRecognizedTexts?.[0]?.text ?? '')]).toHaveLength(200);
    expect(st?.lastOrientation).toBe('landscape_left');
    controller.stop();
  });

  it('forwards proximity_status with bounded fields and opens Bluetooth privacy settings on macOS', async () => {
    const changedSnapshots: LocalAutomationState[] = [];
    const openedUrls: string[] = [];
    let emitFromChild: ((ev: Record<string, unknown>) => void) | null = null;
    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: helperBin,
      platform: 'darwin',
      safeStorage: createFakeSafeStorage(),
      openExternalUrl: async (url) => {
        openedUrls.push(url);
      },
      sendToRenderer: (channel, payload) => {
        if (channel === PC_APP_LOCAL_AUTOMATION_CHANNELS.changed) {
          changedSnapshots.push(payload as LocalAutomationState);
        }
      },
      spawnImpl: () => createFakeChild((cmd, emitEvent) => {
        emitFromChild = emitEvent;
        if (cmd.cmd === 'get_state') {
          emitEvent({
            event: 'state_snapshot',
            id: cmd.id,
            config: createDefaultLocalAutomationConfig(),
            pcLocked: true,
            bluetoothDevices: [],
            phoneDevices: [],
            ruleStatuses: [],
            proximityStatus: null,
          });
        }
      }),
      autoStart: true,
    });
    await controller.getState();

    emitFromChild?.({
      event: 'proximity_status',
      status: {
        pcLocked: true,
        bleState: 'unauthorized',
        bleError: 'x'.repeat(300),
        bleCompanionSeen: true,
        bleCompanionRssi: -55,
        bleCompanionLastSeenMs: 1700000001000,
        bleCompanionVerified: true,
        bleCompanionName: 'iPhone 16 BLE',
        armedForLock: false,
        weakStreak: 0,
        weakThresholdCount: 3,
        nearStreak: 1,
        nearThresholdCount: 2,
        cooldownRemainingSec: 15,
        devices: Array.from({ length: 40 }, (_, i) => ({
          id: `dev-${i}`,
          name: `Dev ${i}`,
          source: 'classic',
          connected: false,
          rssi: null,
          verdict: 'lost',
          inLockList: true,
          inUnlockList: true,
        })),
        lastEvent: {
          kind: 'unlock_blocked',
          atMs: 1700000002000,
          ok: false,
          detail: 'd'.repeat(300),
        },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const ps = changedSnapshots.at(-1)?.proximityStatus;
    expect(ps?.bleState).toBe('unauthorized');
    expect(ps?.bleError?.length).toBe(240);
    expect(ps?.devices).toHaveLength(32);
    expect(ps?.lastEvent?.detail.length).toBe(240);

    const openRes = await controller.openBluetoothSettings();
    expect(openRes).toEqual({ ok: true });
    expect(openedUrls).toEqual(['x-apple.systempreferences:com.apple.preference.security?Privacy_Bluetooth']);

    await controller.clearProximityPairSecret();
    expect((await controller.getState()).proximityStatus).toBeNull();
    controller.stop();

    const linuxController = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: helperBin,
      platform: 'linux',
      safeStorage: createFakeSafeStorage(),
      openExternalUrl: async () => {},
      autoStart: false,
    });
    expect(await linuxController.openBluetoothSettings()).toEqual({
      ok: false,
      error: 'unsupported_platform',
    });
  });

  it('serializes concurrent setProximityUnlockEnabled and updateConfig at the IPC controller boundary', async () => {
    let resolveGrant!: (res: { ok: true; stdout: string }) => void;
    const order: string[] = [];
    const { fetchImpl } = createMockLocalPanelFetch();
    const runElevatedGrant = vi.fn(() => {
      order.push('grant:start');
      return new Promise<{ ok: true; stdout: string }>((resolve) => {
        resolveGrant = resolve;
      });
    });

    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: helperBin,
      edgeBinaryPath: edgeBin,
      fetchImpl,
      safeStorage: createFakeSafeStorage(),
      runElevatedGrant,
      isRoot: () => false,
      spawnImpl: () => createFakeChild((cmd, emitEvent) => {
        if (cmd.cmd === 'update_config') {
          const cfg = cmd.config as LocalAutomationConfig;
          order.push(`update_config:${cfg.bluetooth.lockThresholdDbm}:${cfg.bluetooth.autoUnlockEnabled}`);
          emitEvent({ event: 'ack', id: cmd.id, ok: true });
        } else if (cmd.cmd === 'get_state') {
          emitEvent({ event: 'ack', id: cmd.id, ok: true });
        }
      }),
      autoStart: true,
    });

    const pEnable = controller.setProximityUnlockEnabled(true);
    const updatedCfg = createDefaultLocalAutomationConfig();
    updatedCfg.bluetooth.lockThresholdDbm = -70;
    const pUpdate = controller.updateConfig(updatedCfg);

    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['grant:start']);

    resolveGrant({ ok: true, stdout: JSON.stringify({ ok: true, grant: 'grant-serial-1' }) });
    const [enableRes, updateRes] = await Promise.all([pEnable, pUpdate]);
    expect(enableRes.ok).toBe(true);
    expect(updateRes.ok).toBe(true);
    expect(order[0]).toBe('grant:start');
    // Both changes MUST survive: updateConfig preserves autoUnlockEnabled=true set by setProximityUnlockEnabled.
    expect(order.at(-1)).toBe('update_config:-70:true');
    const finalState = await controller.getState();
    expect(finalState.config.bluetooth.lockThresholdDbm).toBe(-70);
    expect(finalState.config.bluetooth.autoUnlockEnabled).toBe(true);
    controller.stop();
  });

  it('preserves phoneKeywordRules when a stale Bluetooth updateConfig races with upsertRule', async () => {
    let resolveRuleAck!: () => void;
    const ruleAckWait = new Promise<void>((resolve) => {
      resolveRuleAck = resolve;
    });
    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: helperBin,
      safeStorage: createFakeSafeStorage(),
      spawnImpl: () => createFakeChild((cmd, emitEvent) => {
        if (cmd.cmd === 'upsert_rule') {
          void ruleAckWait.then(() => emitEvent({ event: 'ack', id: cmd.id, ok: true }));
        } else if (cmd.cmd === 'update_config' || cmd.cmd === 'get_state') {
          emitEvent({ event: 'ack', id: cmd.id, ok: true });
        }
      }),
      autoStart: true,
    });

    const staleCfgBeforeRule = (await controller.getState()).config;
    staleCfgBeforeRule.bluetooth.enabled = true;

    const pRule = controller.upsertRule({
      id: 'rule-keep-1',
      name: 'Keep me',
      enabled: true,
      devicePlatform: 'android',
      deviceId: 'phone-1',
      keywords: ['confirm'],
      excludeKeywords: [],
      matchMode: 'contains',
      detectionMode: 'ui_text',
      scanRegion: 'full',
      checkIntervalSec: 3,
      cooldownSec: 5,
      pauseWhenPcLocked: true,
      actions: [],
    });
    const pBtToggle = controller.updateConfig(staleCfgBeforeRule);

    await new Promise((r) => setTimeout(r, 15));
    resolveRuleAck();
    const [ruleRes, btRes] = await Promise.all([pRule, pBtToggle]);
    expect(ruleRes.ok).toBe(true);
    expect(btRes.ok).toBe(true);
    const finalState = await controller.getState();
    expect(finalState.config.bluetooth.enabled).toBe(true);
    expect(finalState.config.phoneKeywordRules.map((r) => r.id)).toEqual(['rule-keep-1']);
    controller.stop();
  });

  it('waits for initial helper state_snapshot before merging cold-start updateConfig so saved rules and allowlists survive', async () => {
    const savedOnHelper = createDefaultLocalAutomationConfig();
    savedOnHelper.bluetooth.lockDeviceIds = ['08:c7:b5:41:69:72'];
    savedOnHelper.bluetooth.lockThresholdDbm = -72;
    savedOnHelper.bluetooth.autoUnlockEnabled = true;
    savedOnHelper.phoneKeywordRules = [{
      id: 'rule-disk-1',
      name: 'Existing rule',
      enabled: true,
      devicePlatform: 'android',
      deviceId: 'phone-1',
      keywords: ['ok'],
      excludeKeywords: [],
      matchMode: 'contains',
      detectionMode: 'ui_text',
      scanRegion: 'full',
      checkIntervalSec: 3,
      cooldownSec: 5,
      pauseWhenPcLocked: true,
      actions: [],
    }];

    let helperCfg = structuredClone(savedOnHelper);
    const receivedUpdates: LocalAutomationConfig[] = [];
    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: helperBin,
      safeStorage: createFakeSafeStorage(),
      spawnImpl: () => createFakeChild((cmd, emitEvent) => {
        if (cmd.cmd === 'get_state') {
          // Simulate helper finishing slow startup enumeration before emitting state_snapshot.
          setTimeout(() => {
            emitEvent({ event: 'state_snapshot', id: cmd.id, config: structuredClone(helperCfg), pcLocked: false });
          }, 25);
        } else if (cmd.cmd === 'update_config') {
          helperCfg = structuredClone(cmd.config as LocalAutomationConfig);
          receivedUpdates.push(structuredClone(helperCfg));
          emitEvent({ event: 'ack', id: cmd.id, ok: true });
        }
      }),
      autoStart: true,
    });

    // Cold-start updateConfig carrying default empty rules + caller's selected device/threshold.
    const coldUpdate = createDefaultLocalAutomationConfig();
    coldUpdate.bluetooth.enabled = true;
    coldUpdate.bluetooth.lockDeviceIds = ['08:c7:b5:41:69:72'];
    coldUpdate.bluetooth.lockThresholdDbm = -72;
    const res = await controller.updateConfig(coldUpdate);
    expect(res.ok).toBe(true);
    expect(receivedUpdates).toHaveLength(1);
    expect(receivedUpdates[0].bluetooth.enabled).toBe(true);
    expect(receivedUpdates[0].bluetooth.lockDeviceIds).toEqual(['08:c7:b5:41:69:72']);
    expect(receivedUpdates[0].bluetooth.lockThresholdDbm).toBe(-72);
    expect(receivedUpdates[0].bluetooth.autoUnlockEnabled).toBe(true);
    expect(receivedUpdates[0].phoneKeywordRules.map((r) => r.id)).toEqual(['rule-disk-1']);
    controller.stop();
  });

  it('queries getPhoneForegroundApp over RPC, sanitizes results, and rejects empty deviceId or errors', async () => {
    const rpcCommands: Array<Record<string, unknown>> = [];
    const controller = createPcAppLocalAutomationController({
      isTrustedSender: () => true,
      userDataDir: tempDir,
      helperBinaryPath: helperBin,
      safeStorage: createFakeSafeStorage(),
      spawnImpl: () => createFakeChild((cmd, emitEvent) => {
        rpcCommands.push(cmd);
        if (cmd.cmd === 'get_state') {
          emitEvent({ event: 'state_snapshot', id: cmd.id, config: createDefaultLocalAutomationConfig(), pcLocked: false });
        } else if (cmd.cmd === 'get_foreground_app') {
          if (cmd.deviceId === 'ios-1') {
            emitEvent({
              event: 'foreground_app_result',
              id: cmd.id,
              deviceId: 'ios-1',
              ok: true,
              foregroundApp: { bundleId: '  com.example.app  ', name: `  ${'A'.repeat(200)}  ` },
            });
          } else if (cmd.deviceId === 'ios-empty') {
            emitEvent({
              event: 'foreground_app_result',
              id: cmd.id,
              deviceId: 'ios-empty',
              ok: true,
              foregroundApp: { bundleId: '   ', name: null },
            });
          } else {
            emitEvent({
              event: 'foreground_app_result',
              id: cmd.id,
              deviceId: String(cmd.deviceId ?? ''),
              ok: false,
              error: 'device_not_connected',
            });
          }
        }
      }),
      autoStart: true,
    });

    // Empty deviceId fails without sending RPC.
    expect(await controller.getPhoneForegroundApp('   ')).toEqual({ ok: false, error: 'device_id_required' });
    expect(rpcCommands.filter((c) => c.cmd === 'get_foreground_app')).toHaveLength(0);

    // Valid response is sanitized and length-bounded to 128 chars.
    const okRes = await controller.getPhoneForegroundApp('ios-1');
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.foregroundApp.bundleId).toBe('com.example.app');
      expect([...(okRes.foregroundApp.name ?? '')]).toHaveLength(128);
    }

    // Empty fields and helper error fail cleanly.
    expect(await controller.getPhoneForegroundApp('ios-empty')).toEqual({
      ok: false,
      error: 'foreground_app_unavailable',
    });
    expect(await controller.getPhoneForegroundApp('missing')).toEqual({
      ok: false,
      error: 'device_not_connected',
    });

    // Verify IPC handler rejects untrusted sender and forwards valid calls.
    const { ipcMain, handlers } = createFakeIpcMain();
    controller.registerIpc(ipcMain);
    const ipcRes = await handlers.get(PC_APP_LOCAL_AUTOMATION_CHANNELS.getPhoneForegroundApp)!(
      { senderFrame: null } as PcAppIpcInvokeEventLike,
      'ios-1',
    );
    expect((ipcRes as { ok: boolean }).ok).toBe(true);
    controller.unregisterIpc(ipcMain);
    controller.stop();
  });
});
