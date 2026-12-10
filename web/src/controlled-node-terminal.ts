import {
  MACHINE_TERMINAL_CAPABILITY,
  MACHINE_TERMINAL_LIMITS,
  MACHINE_TERMINAL_SHELLS,
  encodeMachineTerminalBytes,
  type MachineTerminalShell,
} from '@shared/machine-terminal.js';
import { MACHINE_ACCESS_ROLES } from '@shared/remote-exec.js';
import { isControlledNodeUpgradingRestart } from './controlled-node-remote-desktop.js';
import type { RemoteDesktopMachineCandidate } from './remote-desktop-profile.js';

export type MachineTerminalCandidate = RemoteDesktopMachineCandidate & {
  upgradeStatus?: string;
  upgrade?: { status?: string; updatedAt?: number };
  workerRefresh?: { phase?: string; recordedAt?: number };
};

export function hasMachineTerminalCapability(
  capabilities: readonly unknown[] | undefined,
): boolean {
  return Array.isArray(capabilities) && capabilities.includes(MACHINE_TERMINAL_CAPABILITY);
}

/**
 * Launch eligibility for controlled-node interactive terminal (`machine.terminal.v1`).
 * Requires online host, exec enabled, owner or participant role, and advertised capability.
 */
export function canOpenMachineTerminal(machine: MachineTerminalCandidate): boolean {
  const role = machine.accessRole ?? MACHINE_ACCESS_ROLES[0];
  return machine.online
    && machine.execEnabled
    && (role === MACHINE_ACCESS_ROLES[0] || role === MACHINE_ACCESS_ROLES[2])
    && hasMachineTerminalCapability(machine.capabilities);
}

export function resolveMachineTerminalDisabledReason(
  machine: MachineTerminalCandidate,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (isControlledNodeUpgradingRestart(machine as Parameters<typeof isControlledNodeUpgradingRestart>[0])) {
    return t('controlled_nodes.status_upgrading', { defaultValue: 'Updating / Restarting…' });
  }
  if (!machine.online) {
    return t('controlled_nodes.offline', { defaultValue: 'Offline' });
  }
  if (!machine.execEnabled) {
    return t('controlled_nodes.exec_off', { defaultValue: 'Exec disabled' });
  }
  const role = machine.accessRole ?? MACHINE_ACCESS_ROLES[0];
  if (role === MACHINE_ACCESS_ROLES[1]) {
    return t('machine_terminal.viewer_forbidden', {
      defaultValue: 'Viewers cannot open interactive terminals',
    });
  }
  return t('machine_terminal.capability_unavailable', {
    defaultValue: 'Interactive terminal requires a newer edge daemon (machine.terminal.v1)',
  });
}

export function clampMachineTerminalDims(
  cols: number,
  rows: number,
): { cols: number; rows: number } {
  const safeCols = Number.isFinite(cols) ? Math.trunc(cols) : 80;
  const safeRows = Number.isFinite(rows) ? Math.trunc(rows) : 24;
  return {
    cols: Math.max(MACHINE_TERMINAL_LIMITS.MIN_COLS, Math.min(MACHINE_TERMINAL_LIMITS.MAX_COLS, safeCols)),
    rows: Math.max(MACHINE_TERMINAL_LIMITS.MIN_ROWS, Math.min(MACHINE_TERMINAL_LIMITS.MAX_ROWS, safeRows)),
  };
}

export function isValidMachineTerminalShell(value: unknown): value is MachineTerminalShell {
  return typeof value === 'string' && (MACHINE_TERMINAL_SHELLS as readonly string[]).includes(value);
}

export function chunkMachineTerminalInput(input: string | Uint8Array): string[] {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  if (bytes.byteLength === 0) return [];
  const maxBytes = MACHINE_TERMINAL_LIMITS.MAX_INPUT_BYTES;
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += maxBytes) {
    const end = Math.min(bytes.byteLength, offset + maxBytes);
    chunks.push(encodeMachineTerminalBytes(bytes.subarray(offset, end)));
  }
  return chunks;
}

export function createMachineTerminalId(): string {
  const uuid = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 16)
    : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `mt_${uuid}`.slice(0, MACHINE_TERMINAL_LIMITS.TERMINAL_ID_MAX_LEN);
}
