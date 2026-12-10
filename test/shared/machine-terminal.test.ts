import { describe, expect, it } from 'vitest';
import {
  MACHINE_TERMINAL_CAPABILITY,
  MACHINE_TERMINAL_ERROR,
  MACHINE_TERMINAL_LIMITS,
  MACHINE_TERMINAL_MSG,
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
});
