import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const {
  getSessionMock,
  resizeSessionMock,
  sendRawInputMock,
  sendKeysDelayedEnterMock,
  streamerSubscribeMock,
  streamerRequestSnapshotMock,
  sessionExistsMock,
  killSessionMock,
} = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  resizeSessionMock: vi.fn().mockResolvedValue(undefined),
  sendRawInputMock: vi.fn().mockResolvedValue(undefined),
  sendKeysDelayedEnterMock: vi.fn().mockResolvedValue(undefined),
  streamerSubscribeMock: vi.fn(() => () => {}),
  streamerRequestSnapshotMock: vi.fn(),
  sessionExistsMock: vi.fn().mockResolvedValue(false),
  killSessionMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/store/session-store.js', () => ({
  listSessions: vi.fn(() => []),
  getSession: getSessionMock,
  upsertSession: vi.fn(),
  removeSession: vi.fn(),
  updateSessionState: vi.fn(),
  createRuntimeEpoch: vi.fn(() => 'epoch-1'),
}));
vi.mock('../../src/agent/session-manager.js', () => ({
  startProject: vi.fn(),
  stopProject: vi.fn(),
  teardownProject: vi.fn(),
  getTransportRuntime: vi.fn(() => undefined),
  launchTransportSession: vi.fn(),
  isProviderSessionBound: vi.fn(() => false),
  persistSessionRecord: vi.fn(),
  relaunchSessionWithSettings: vi.fn(),
  stopTransportRuntimeSession: vi.fn(),
  getDriver: vi.fn(),
}));
vi.mock('../../src/agent/tmux.js', () => ({
  BACKEND: 'tmux',
  sendKeys: vi.fn(),
  sendKeysDelayedEnter: sendKeysDelayedEnterMock,
  sendRawInput: sendRawInputMock,
  resizeSession: resizeSessionMock,
  sendKey: vi.fn(),
  getPaneStartCommand: vi.fn(),
  preparePrivateInputWriter: vi.fn(),
  sessionExists: sessionExistsMock,
  killSession: killSessionMock,
  newSession: vi.fn(),
  getPaneId: vi.fn(),
  getPanePids: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../src/router/message-router.js', () => ({ routeMessage: vi.fn() }));
vi.mock('../../src/daemon/terminal-streamer.js', () => ({
  terminalStreamer: {
    subscribe: streamerSubscribeMock,
    unsubscribe: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    invalidateSize: vi.fn(),
    scheduleResizeSnapshot: vi.fn(),
    requestSnapshot: streamerRequestSnapshotMock,
  },
}));
vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { emit: vi.fn(), on: vi.fn(() => () => {}), off: vi.fn(), epoch: 0, replay: vi.fn(() => ({ events: [], truncated: false })) },
}));
vi.mock('../../src/daemon/timeline-store.js', () => ({ timelineStore: { append: vi.fn(), read: vi.fn(() => []), clear: vi.fn() } }));
vi.mock('../../src/daemon/subsession-manager.js', () => ({
  startSubSession: vi.fn(),
  stopSubSession: vi.fn(),
  rebuildSubSessions: vi.fn(),
  detectShells: vi.fn().mockResolvedValue([]),
  readSubSessionResponse: vi.fn(),
  subSessionName: (id: string) => `deck_sub_${id}`,
}));
vi.mock('../../src/daemon/p2p-orchestrator.js', () => ({ startP2pRun: vi.fn(), cancelP2pRun: vi.fn(), getP2pRun: vi.fn(() => undefined), listP2pRuns: vi.fn(() => []), serializeP2pRun: vi.fn() }));
vi.mock('../../src/daemon/session-list.js', () => ({ buildSessionList: vi.fn(async () => []) }));
vi.mock('../../src/daemon/repo-handler.js', () => ({ handleRepoCommand: vi.fn() }));
vi.mock('../../src/daemon/file-transfer-handler.js', () => ({ handleFileUpload: vi.fn(), handleFileUploadFetch: vi.fn(), handleFileDownload: vi.fn(), createProjectFileHandle: vi.fn(), createProjectFileHandleFromValidatedPath: vi.fn(), tryCreateProjectFileHandle: vi.fn(), lookupAttachment: vi.fn(() => undefined) }));
vi.mock('../../src/daemon/provider-sessions.js', () => ({ listProviderSessions: vi.fn(() => []) }));
vi.mock('../../src/util/logger.js', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../src/util/imc-dir.js', () => ({ ensureImcDir: vi.fn().mockResolvedValue('/tmp/imc'), imcSubDir: vi.fn((dir: string, sub: string) => `${dir}/.imc/${sub}`) }));
vi.mock('../../src/daemon/supervision-broker.js', () => ({ supervisionBroker: { decide: vi.fn() } }));
vi.mock('../../src/daemon/supervision-automation.js', () => ({
  supervisionAutomation: {
    init: vi.fn(), setServerLink: vi.fn(), cancelSession: vi.fn(), cancelForUserStop: vi.fn(), queueTaskIntent: vi.fn(),
    updateQueuedTaskIntent: vi.fn(), removeQueuedTaskIntent: vi.fn(), registerTaskIntent: vi.fn(), applySnapshotUpdate: vi.fn(),
  },
}));

import {
  handleWebCommand,
  rebindActiveTerminalSubscription,
  stopSessionNow,
} from '../../src/daemon/command-handler.js';
import { rustPtyHost } from '../../src/daemon/rust-pty-host.js';
import { killSessionProcesses } from '../../src/agent/session-close.js';
import { TERMINAL_CONTROL, TERMINAL_STREAM_RESET_REASON } from '../../shared/terminal-protocol.js';

function decodeRawFrames(frames: Buffer[]): Array<{ sessionName: string; payload: string }> {
  return frames.map((buf) => {
    const nameLen = buf.readUInt16BE(1);
    return {
      sessionName: buf.subarray(3, 3 + nameLen).toString('utf8'),
      payload: buf.subarray(3 + nameLen).toString('utf8'),
    };
  });
}

describe('command-handler RustPtyHost routing', () => {
  const tempDirs: string[] = [];
  const prevBin = process.env.IMCODES_EDGE_BIN;
  const binaryFrames: Buffer[] = [];
  const serverLink = {
    send: vi.fn(),
    sendBinary: vi.fn((data: Buffer) => {
      binaryFrames.push(data);
    }),
    sendTimelineEvent: vi.fn(),
    daemonVersion: '0.1.0',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    binaryFrames.length = 0;
  });

  afterEach(async () => {
    await rustPtyHost.shutdownAll();
    if (prevBin === undefined) delete process.env.IMCODES_EDGE_BIN;
    else process.env.IMCODES_EDGE_BIN = prevBin;
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('routes shell and script input, resize, interrupt, subscribe/replay, and close through RustPtyHost without calling tmux', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cmd-rust-pty-'));
    tempDirs.push(dir);
    const fakeBin = join(dir, 'fake-host.mjs');
    writeFileSync(
      fakeBin,
      `import * as readline from 'node:readline';
const sessions = new Map();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'machine.terminal.open') {
    sessions.set(msg.terminalId, { cols: msg.cols, rows: msg.rows });
    emit({ type: 'machine.terminal.opened', terminalId: msg.terminalId, requestId: msg.requestId, pid: 1234, shell: 'sh', cols: msg.cols, rows: msg.rows });
    emit({ type: 'machine.terminal.output', terminalId: msg.terminalId, data: Buffer.from('BOOT:' + msg.terminalId + '\\n').toString('base64'), seq: 1 });
  } else if (msg.type === 'machine.terminal.input') {
    emit({ type: 'machine.terminal.output', terminalId: msg.terminalId, data: msg.data, seq: 2 });
  } else if (msg.type === 'machine.terminal.resize') {
    emit({ type: 'machine.terminal.output', terminalId: msg.terminalId, data: Buffer.from('SZ:' + msg.cols + 'x' + msg.rows + '\\n').toString('base64'), seq: 3 });
  } else if (msg.type === 'machine.terminal.close') {
    sessions.delete(msg.terminalId);
    emit({ type: 'machine.terminal.exit', terminalId: msg.terminalId, reason: msg.reason || 'closed' });
  }
});`,
      'utf8',
    );
    process.env.IMCODES_EDGE_BIN = fakeBin;

    await rustPtyHost.openSession('deck_sub_sh1', { agentType: 'shell', shell: '/bin/sh', cwd: dir });
    await rustPtyHost.openSession('deck_sub_sc1', { agentType: 'script', shell: '/bin/sh', cwd: dir });

    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_sub_sh1') return { name, agentType: 'shell', projectName: 'proj', role: 'w1', projectDir: dir, state: 'idle', restarts: 0, restartTimestamps: [], createdAt: 1, updatedAt: 1 };
      if (name === 'deck_sub_sc1') return { name, agentType: 'script', projectName: 'proj', role: 'w1', projectDir: dir, state: 'idle', restarts: 0, restartTimestamps: [], createdAt: 1, updatedAt: 1 };
      if (name === 'deck_proj_w1') return { name, agentType: 'claude-code', projectName: 'proj', role: 'w1', projectDir: dir, state: 'idle', restarts: 0, restartTimestamps: [], createdAt: 1, updatedAt: 1 };
      return undefined;
    });

    await new Promise((r) => setTimeout(r, 40));

    handleWebCommand({ type: 'terminal.subscribe', session: 'deck_sub_sh1', raw: true }, serverLink as any);
    handleWebCommand({ type: 'terminal.subscribe', session: 'deck_sub_sc1', raw: true }, serverLink as any);

    // P0 #2: terminal.subscribe does NOT replay BOOT onto shared 0x01 binary stream
    await new Promise((r) => setTimeout(r, 30));
    expect(decodeRawFrames(binaryFrames).some((f) => f.sessionName === 'deck_sub_sh1' && f.payload.includes('BOOT:deck_sub_sh1'))).toBe(false);

    // Unicast replay happens via terminal.snapshot_request -> terminal.raw_replay with requestId
    handleWebCommand({ type: 'terminal.snapshot_request', sessionName: 'deck_sub_sh1', requestId: 'req-replay-1' }, serverLink as any);
    const replayCall = serverLink.send.mock.calls.find(
      (call) => (call[0] as { type?: string })?.type === 'terminal.raw_replay',
    )?.[0] as { type: string; sessionName: string; data: string; requestId?: string } | undefined;
    expect(replayCall).toBeDefined();
    expect(replayCall?.sessionName).toBe('deck_sub_sh1');
    expect(replayCall?.requestId).toBe('req-replay-1');
    expect(Buffer.from(replayCall?.data ?? '', 'base64').toString('utf8')).toContain('BOOT:deck_sub_sh1');

    handleWebCommand({ type: 'session.resize', sessionName: 'deck_sub_sh1', cols: 101, rows: 35 }, serverLink as any);
    handleWebCommand({ type: 'session.input', sessionName: 'deck_sub_sc1', data: 'echo script-ok\n' }, serverLink as any);
    stopSessionNow('deck_sub_sc1'); // must send \x03 via RustPtyHost

    await vi.waitFor(() => {
      const decoded = decodeRawFrames(binaryFrames);
      expect(decoded.some((f) => f.sessionName === 'deck_sub_sh1' && f.payload.includes('SZ:100x35'))).toBe(true);
      expect(decoded.some((f) => f.sessionName === 'deck_sub_sc1' && f.payload.includes('echo script-ok'))).toBe(true);
      expect(decoded.some((f) => f.sessionName === 'deck_sub_sc1' && f.payload.includes('\x03'))).toBe(true);
    });

    expect(sendRawInputMock).not.toHaveBeenCalled();
    expect(resizeSessionMock).not.toHaveBeenCalled();
    expect(streamerSubscribeMock).not.toHaveBeenCalled();
    expect(streamerRequestSnapshotMock).not.toHaveBeenCalled();

    // Non-shell AI agent still routes through tmux + terminalStreamer
    handleWebCommand({ type: 'session.resize', sessionName: 'deck_proj_w1', cols: 90, rows: 25 }, serverLink as any);
    expect(resizeSessionMock).toHaveBeenCalledWith('deck_proj_w1', 89, 25);

    // P0 #1: Surviving legacy tmux shell session (terminalBackend: 'tmux' or undefined, not in rustPtyHost)
    // stays on tmux across input, resize, subscribe, and snapshot_request even while RustPtyHost is available!
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_legacy_sh') return { name, agentType: 'shell', terminalBackend: 'tmux', projectName: 'proj', role: 'w1', projectDir: dir, state: 'idle', restarts: 0, restartTimestamps: [], createdAt: 1, updatedAt: 1 };
      return undefined;
    });
    handleWebCommand({ type: 'terminal.subscribe', session: 'deck_legacy_sh', raw: true }, serverLink as any);
    handleWebCommand({ type: 'terminal.snapshot_request', sessionName: 'deck_legacy_sh', requestId: 'req-legacy' }, serverLink as any);
    handleWebCommand({ type: 'session.resize', sessionName: 'deck_legacy_sh', cols: 88, rows: 24 }, serverLink as any);
    handleWebCommand({ type: 'session.input', sessionName: 'deck_legacy_sh', data: 'pwd\n' }, serverLink as any);
    expect(streamerSubscribeMock).toHaveBeenCalledWith(expect.objectContaining({ sessionName: 'deck_legacy_sh' }));
    expect(streamerRequestSnapshotMock).toHaveBeenCalledWith('deck_legacy_sh');
    await vi.waitFor(() => {
      expect(resizeSessionMock).toHaveBeenCalledWith('deck_legacy_sh', 87, 24);
      expect(sendRawInputMock).toHaveBeenCalledWith('deck_legacy_sh', 'pwd\n');
    });

    // killSessionProcesses must not call tmux getPanePids for Rust PTY session
    await expect(killSessionProcesses('deck_sub_sh1')).resolves.toBeUndefined();

    handleWebCommand({ type: 'terminal.unsubscribe', session: 'deck_sub_sh1' }, serverLink as any);
    handleWebCommand({ type: 'terminal.unsubscribe', session: 'deck_sub_sc1' }, serverLink as any);
    handleWebCommand({ type: 'terminal.unsubscribe', session: 'deck_legacy_sh' }, serverLink as any);
  });

  it('flushes buffered 42ms raw batch BEFORE sending terminal.raw_replay and rebinds active tmux subscription to rust-pty on restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cmd-rust-order-'));
    tempDirs.push(dir);
    const fakeBin = join(dir, 'fake-host.mjs');
    writeFileSync(
      fakeBin,
      `import * as readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'machine.terminal.open') {
    emit({ type: 'machine.terminal.opened', terminalId: msg.terminalId, requestId: msg.requestId, pid: 2222, shell: 'sh', cols: msg.cols, rows: msg.rows });
    emit({ type: 'machine.terminal.output', terminalId: msg.terminalId, data: Buffer.from('INIT_LINE\\n').toString('base64') });
  } else if (msg.type === 'machine.terminal.input') {
    emit({ type: 'machine.terminal.output', terminalId: msg.terminalId, data: msg.data });
  } else if (msg.type === 'machine.terminal.close') {
    emit({ type: 'machine.terminal.exit', terminalId: msg.terminalId, reason: msg.reason || 'closed' });
  }
});`,
      'utf8',
    );
    process.env.IMCODES_EDGE_BIN = fakeBin;

    // Track exact emission order between binary 0x01 and JSON terminal.raw_replay
    const timeline: Array<{ kind: 'binary' | 'json'; type?: string; payload: string }> = [];
    const orderedServerLink = {
      send: vi.fn((msg: Record<string, unknown>) => {
        timeline.push({ kind: 'json', type: String(msg.type ?? ''), payload: JSON.stringify(msg) });
      }),
      sendBinary: vi.fn((buf: Buffer) => {
        const nameLen = buf.readUInt16BE(1);
        timeline.push({ kind: 'binary', payload: buf.subarray(3 + nameLen).toString('utf8') });
      }),
      sendTimelineEvent: vi.fn(),
      daemonVersion: '0.1.0',
    };

    let switchedToRust = false;
    getSessionMock.mockImplementation((name: string) => {
      if (name === 'deck_switch_sh') {
        return {
          name,
          agentType: 'shell',
          terminalBackend: switchedToRust ? 'rust-pty' : 'tmux',
          projectName: 'proj',
          role: 'w1',
          projectDir: dir,
          state: 'idle',
          restarts: 0,
          restartTimestamps: [],
          createdAt: 1,
          updatedAt: 1,
        };
      }
      return undefined;
    });

    // 1. Browser starts subscribed while session is on legacy tmux
    const legacyUnsub = vi.fn();
    streamerSubscribeMock.mockReturnValueOnce(legacyUnsub);
    handleWebCommand({ type: 'terminal.subscribe', session: 'deck_switch_sh', raw: true }, orderedServerLink as any);
    expect(streamerSubscribeMock).toHaveBeenCalledTimes(1);

    // 2. Restart switches the session backend to rust-pty; rebindActiveTerminalSubscription
    //    must unsubscribe legacy tmux streamer, subscribe to rustPtyHost, and emit STREAM_RESET!
    switchedToRust = true;
    await rustPtyHost.openSession('deck_switch_sh', { agentType: 'shell', shell: '/bin/sh', cwd: dir });
    await new Promise((r) => setTimeout(r, 30));

    await rebindActiveTerminalSubscription('deck_switch_sh');
    expect(legacyUnsub).toHaveBeenCalledTimes(1);
    expect(orderedServerLink.send).toHaveBeenCalledWith({
      type: TERMINAL_CONTROL.STREAM_RESET,
      session: 'deck_switch_sh',
      reason: TERMINAL_STREAM_RESET_REASON.REBIND,
    });

    // 3. Emit output inside the 42ms batching window and request snapshot IMMEDIATELY (before 42ms timer fires).
    //    flush() must push the buffered batch over binary BEFORE terminal.raw_replay leaves JSON.
    timeline.length = 0;
    handleWebCommand({ type: 'session.input', sessionName: 'deck_switch_sh', data: 'IN_42MS_WINDOW\n' }, orderedServerLink as any);
    await vi.waitFor(() => {
      expect(rustPtyHost.getReplay('deck_switch_sh').toString('utf8')).toContain('IN_42MS_WINDOW');
    });
    // Still inside 42ms batching window or wait: if binary hasn't fired yet, snapshot_request flushes it first;
    // either way, binary containing IN_42MS_WINDOW must appear strictly BEFORE terminal.raw_replay, and NOT repeat after!
    handleWebCommand({ type: 'terminal.snapshot_request', sessionName: 'deck_switch_sh', requestId: 'req-order-1' }, orderedServerLink as any);

    await new Promise((r) => setTimeout(r, 60));
    const replayIdx = timeline.findIndex((e) => e.kind === 'json' && e.type === 'terminal.raw_replay');
    expect(replayIdx).toBeGreaterThan(-1);
    const replays = timeline.filter((e) => e.kind === 'json' && e.type === 'terminal.raw_replay');
    expect(replays).toHaveLength(1);
    const replayMsg = JSON.parse(replays[0]!.payload) as { data: string; requestId: string };
    expect(Buffer.from(replayMsg.data, 'base64').toString('utf8')).toContain('IN_42MS_WINDOW');
    const binaryAfterReplay = timeline.slice(replayIdx + 1).filter((e) => e.kind === 'binary');
    expect(binaryAfterReplay.some((b) => b.payload.includes('IN_42MS_WINDOW'))).toBe(false);

    // 4. Subsequent live input after replay still flows cleanly to the rebound subscriber
    handleWebCommand({ type: 'session.input', sessionName: 'deck_switch_sh', data: 'AFTER_REBIND\n' }, orderedServerLink as any);
    await vi.waitFor(() => {
      expect(timeline.slice(replayIdx + 1).some((e) => e.kind === 'binary' && e.payload.includes('AFTER_REBIND'))).toBe(true);
    });

    handleWebCommand({ type: 'terminal.unsubscribe', session: 'deck_switch_sh' }, orderedServerLink as any);
  });
});
