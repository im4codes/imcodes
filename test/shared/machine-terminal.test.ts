import { describe, expect, it } from 'vitest';
import {
  MACHINE_TERMINAL_CAPABILITY,
  MACHINE_TERMINAL_ERROR,
  MACHINE_TERMINAL_LIMITS,
  MACHINE_TERMINAL_MSG,
  MACHINE_TERMINAL_REATTACH_CAPABILITY,
  decodeMachineTerminalBytes,
  encodeMachineTerminalBytes,
  isMachineTerminalMessageType,
  isMachineTerminalNamespaceType,
  validateMachineTerminalBrowserMessage,
  validateMachineTerminalDaemonMessage,
} from '../../shared/machine-terminal.js';
import {
  CONTROLLED_NODE_CAPABILITIES,
  isControlledNodeCapability,
  parseAdvertisedControlledNodeCapabilities,
} from '../../shared/controlled-node-capabilities.js';
import {
  MACHINE_ACTION,
  machineActionRequiresExecute,
} from '../../shared/machine-access-policy.js';

describe('machine.terminal shared protocol and policy', () => {
  it('registers MACHINE_TERMINAL_CAPABILITY and marks MACHINE_ACTION.TERMINAL execute-class', () => {
    expect(CONTROLLED_NODE_CAPABILITIES).toContain(MACHINE_TERMINAL_CAPABILITY);
    expect(isControlledNodeCapability(MACHINE_TERMINAL_CAPABILITY)).toBe(true);
    expect(parseAdvertisedControlledNodeCapabilities([MACHINE_TERMINAL_CAPABILITY])).toEqual({
      ok: true,
      value: [MACHINE_TERMINAL_CAPABILITY],
    });
    expect(machineActionRequiresExecute(MACHINE_ACTION.TERMINAL)).toBe(true);
  });

  it('validates browser open/input/resize/close messages and bounds', () => {
    expect(isMachineTerminalNamespaceType('machine.terminal.open')).toBe(true);
    expect(isMachineTerminalMessageType('machine.terminal.open')).toBe(true);
    expect(isMachineTerminalMessageType('machine.terminal.unknown')).toBe(false);

    const openOk = validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-01',
      cols: 120,
      rows: 40,
      shell: 'bash',
      cwd: '/tmp',
      requestId: 'req-1',
    });
    expect(openOk.ok).toBe(true);

    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-01',
      cols: 0,
      rows: 40,
    }).ok).toBe(false);
    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-01',
      cols: MACHINE_TERMINAL_LIMITS.MAX_COLS + 1,
      rows: 40,
    }).ok).toBe(false);
    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-01',
      cols: 80,
      rows: MACHINE_TERMINAL_LIMITS.MAX_ROWS + 1,
    }).ok).toBe(false);
    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'bad id with spaces',
      cols: 80,
      rows: 24,
    }).ok).toBe(false);
    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-01',
      cols: 80,
      rows: 24,
      shell: 'fish',
    }).ok).toBe(false);
    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'term-01',
      cols: 80,
      rows: 24,
      extra: true,
    }).ok).toBe(false);

    const b64 = encodeMachineTerminalBytes('echo 中\n');
    expect(new TextDecoder().decode(decodeMachineTerminalBytes(b64))).toBe('echo 中\n');
    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.INPUT,
      terminalId: 'term-01',
      data: b64,
    }).ok).toBe(true);

    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.INPUT,
      terminalId: 'term-01',
      data: 'not!base64!',
    }).ok).toBe(false);
    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.INPUT,
      terminalId: 'term-01',
      data: '',
    }).ok).toBe(false);

    const tooLargeInput = encodeMachineTerminalBytes(new Uint8Array(MACHINE_TERMINAL_LIMITS.MAX_INPUT_BYTES + 1));
    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.INPUT,
      terminalId: 'term-01',
      data: tooLargeInput,
    }).ok).toBe(false);

    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.RESIZE,
      terminalId: 'term-01',
      cols: 100,
      rows: 30,
    }).ok).toBe(true);
    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.CLOSE,
      terminalId: 'term-01',
      reason: 'user_closed',
    }).ok).toBe(true);
  });

  it('validates daemon opened/output/exit/error messages strictly', () => {
    expect(validateMachineTerminalDaemonMessage({
      type: MACHINE_TERMINAL_MSG.OPENED,
      terminalId: 'term-01',
      shell: 'bash',
      cols: 80,
      rows: 24,
      pid: 12345,
    }).ok).toBe(true);

    expect(validateMachineTerminalDaemonMessage({
      type: MACHINE_TERMINAL_MSG.OUTPUT,
      terminalId: 'term-01',
      data: encodeMachineTerminalBytes('hello'),
      seq: 1,
    }).ok).toBe(true);
    expect(validateMachineTerminalDaemonMessage({
      type: MACHINE_TERMINAL_MSG.OUTPUT,
      terminalId: 'term-01',
      data: encodeMachineTerminalBytes('hello'),
      seq: 0,
    }).ok).toBe(false);

    expect(validateMachineTerminalDaemonMessage({
      type: MACHINE_TERMINAL_MSG.EXIT,
      terminalId: 'term-01',
      exitCode: 0,
      signal: null,
    }).ok).toBe(true);

    expect(validateMachineTerminalDaemonMessage({
      type: MACHINE_TERMINAL_MSG.ERROR,
      terminalId: 'term-01',
      code: MACHINE_TERMINAL_ERROR.BUSY,
      message: 'too many sessions',
    }).ok).toBe(true);
  });

  it('validates reattach capability, browser attach, and daemon snapshot/sync frames', () => {
    expect(CONTROLLED_NODE_CAPABILITIES).toContain(MACHINE_TERMINAL_REATTACH_CAPABILITY);
    expect(isControlledNodeCapability(MACHINE_TERMINAL_REATTACH_CAPABILITY)).toBe(true);
    expect(isMachineTerminalMessageType(MACHINE_TERMINAL_MSG.ATTACH)).toBe(true);
    expect(isMachineTerminalMessageType(MACHINE_TERMINAL_MSG.SNAPSHOT)).toBe(true);
    expect(isMachineTerminalMessageType(MACHINE_TERMINAL_MSG.SYNC)).toBe(true);

    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.ATTACH,
      terminalId: 'mt_1',
      sessionId: 'trm_abc123',
      cols: 100,
      rows: 30,
      afterSeq: 42,
      forceSnapshot: false,
      requestId: 'req-att-1',
    }).ok).toBe(true);

    // Browser may negotiate resumable capability on open, but must never spoof ownerId on open or attach
    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'mt_1',
      cols: 80,
      rows: 24,
      resumable: true,
    }).ok).toBe(true);
    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'mt_1',
      cols: 80,
      rows: 24,
      resumable: 'yes',
    }).ok).toBe(false);
    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.OPEN,
      terminalId: 'mt_1',
      cols: 80,
      rows: 24,
      ownerId: 'spoofed',
    }).ok).toBe(false);
    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.ATTACH,
      terminalId: 'mt_1',
      cols: 80,
      rows: 24,
      resumable: true,
    }).ok).toBe(false);
    expect(
      MACHINE_TERMINAL_LIMITS.MAX_SNAPSHOT_BYTES,
    ).toBe(MACHINE_TERMINAL_LIMITS.MAX_SNAPSHOT_CHUNKS * MACHINE_TERMINAL_LIMITS.SNAPSHOT_CHUNK_RAW_BYTES);
    expect(validateMachineTerminalBrowserMessage({
      type: MACHINE_TERMINAL_MSG.ATTACH,
      terminalId: 'mt_1',
      cols: 80,
      rows: 24,
      afterSeq: -1,
    }).ok).toBe(false);

    expect(validateMachineTerminalDaemonMessage({
      type: MACHINE_TERMINAL_MSG.OPENED,
      terminalId: 'trm_abc123',
      shell: 'bash',
      cols: 100,
      rows: 30,
      resumable: true,
      resumed: true,
      sessionId: 'trm_abc123',
      attachEpoch: 2,
      replayMode: 'snapshot',
      snapshotSeq: 99,
    }).ok).toBe(true);

    expect(validateMachineTerminalDaemonMessage({
      type: MACHINE_TERMINAL_MSG.SNAPSHOT,
      terminalId: 'trm_abc123',
      data: encodeMachineTerminalBytes('\x1b[2Jready'),
      seq: 99,
      chunkIndex: 0,
      totalChunks: 1,
    }).ok).toBe(true);

    expect(validateMachineTerminalDaemonMessage({
      type: MACHINE_TERMINAL_MSG.SNAPSHOT,
      terminalId: 'trm_abc123',
      data: encodeMachineTerminalBytes('x'),
      seq: 1,
      chunkIndex: 1,
      totalChunks: 1,
    }).ok).toBe(false);

    expect(validateMachineTerminalDaemonMessage({
      type: MACHINE_TERMINAL_MSG.SYNC,
      sessions: [
        {
          terminalId: 'trm_abc123',
          ownerId: 'usr-1',
          shell: 'bash',
          cols: 80,
          rows: 24,
          pid: 1234,
        },
      ],
      exited: [
        {
          terminalId: 'trm_exited',
          ownerId: 'usr-1',
          exitCode: 0,
          signal: null,
          reason: 'eof',
        },
      ],
    }).ok).toBe(true);
  });
});
