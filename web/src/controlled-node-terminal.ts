import {
  MACHINE_TERMINAL_CAPABILITY,
  MACHINE_TERMINAL_LIMITS,
  MACHINE_TERMINAL_REATTACH_CAPABILITY,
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

export function hasMachineTerminalReattachCapability(
  capabilities: readonly unknown[] | undefined,
): boolean {
  return Array.isArray(capabilities) && capabilities.includes(MACHINE_TERMINAL_REATTACH_CAPABILITY);
}

export function canReattachMachineTerminal(machine: MachineTerminalCandidate): boolean {
  return canOpenMachineTerminal(machine) && hasMachineTerminalReattachCapability(machine.capabilities);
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

const MACHINE_TERMINAL_WINDOW_PREFIX = 'imc_mterm_win_';
const MACHINE_TERMINAL_CLUE_PREFIX = 'imc.machine_terminal.clue.v1';
const MACHINE_TERMINAL_LAST_SHELL_PREFIX = 'imc.machine_terminal.last_shell.v1';
const MACHINE_TERMINAL_TABS_PREFIX = 'imc.machine_terminal.tabs.v1';
const MACHINE_TERMINAL_PENDING_CLOSE_PREFIX = 'imc.machine_terminal.pending_close.v1';
const MACHINE_TERMINAL_CLUE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PENDING_TERMINAL_CLOSES = 32;

export interface MachineTerminalRecoveryClue {
  terminalId: string;
  sessionId: string;
  shell: MachineTerminalShell;
  serverId: string;
  accountScope: string;
  updatedAt: number;
}

let fallbackMemoryWindowId: string | null = null;

/**
 * Returns a tab/window-scoped identifier that survives page reloads (`window.name`)
 * while isolating newly opened tabs/windows (`window.open` starts with empty `window.name`).
 */
export function getOrCreateMachineTerminalWindowId(): string {
  if (typeof window === 'undefined') return 'headless';
  try {
    const existing = typeof window.name === 'string' ? window.name.trim() : '';
    if (existing.startsWith(MACHINE_TERMINAL_WINDOW_PREFIX) && existing.length > MACHINE_TERMINAL_WINDOW_PREFIX.length) {
      return existing;
    }
    if (!existing) {
      const next = `${MACHINE_TERMINAL_WINDOW_PREFIX}${createMachineTerminalId()}`;
      window.name = next;
      return next;
    }
    // Preserve any non-empty host-assigned window.name instead of clobbering it.
    return `custom_${existing.slice(0, 48)}`;
  } catch {
    if (!fallbackMemoryWindowId) {
      fallbackMemoryWindowId = `${MACHINE_TERMINAL_WINDOW_PREFIX}${createMachineTerminalId()}`;
    }
    return fallbackMemoryWindowId;
  }
}

export function resolveMachineTerminalAccountScope(
  machineAccountUserId?: string | null,
  activeAuthUserId?: string | null,
): string {
  const companion = typeof machineAccountUserId === 'string' ? machineAccountUserId.trim() : '';
  const auth = typeof activeAuthUserId === 'string' ? activeAuthUserId.trim() : '';
  if (companion) {
    return auth ? `${auth}:${companion}` : `companion:${companion}`;
  }
  return auth ? `user:${auth}` : 'primary';
}

function clueStorageKey(
  serverId: string,
  accountScope: string,
  shell: MachineTerminalShell,
  externalRelayOrigin?: string | null,
): string {
  const relayPrefix = externalRelayOrigin?.trim() ? `${encodeURIComponent(externalRelayOrigin.trim())}:` : '';
  return `${MACHINE_TERMINAL_CLUE_PREFIX}:${relayPrefix}${encodeURIComponent(accountScope)}:${encodeURIComponent(serverId)}:${shell}`;
}

export function readMachineTerminalRecoveryClue(params: {
  recoveryKey?: string;
  serverId: string;
  accountScope: string;
  shell: MachineTerminalShell;
}): MachineTerminalRecoveryClue | null {
  if (!params.serverId || !params.accountScope || typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage?.getItem(
      clueStorageKey(params.serverId, params.accountScope, params.shell),
    );
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<MachineTerminalRecoveryClue> | null;
    if (
      !parsed
      || typeof parsed.terminalId !== 'string'
      || typeof parsed.sessionId !== 'string'
      || typeof parsed.serverId !== 'string'
      || typeof parsed.accountScope !== 'string'
      || typeof parsed.updatedAt !== 'number'
      || !isValidMachineTerminalShell(parsed.shell)
    ) {
      return null;
    }
    if (
      parsed.serverId !== params.serverId
      || parsed.accountScope !== params.accountScope
      || parsed.shell !== params.shell
      || Date.now() - parsed.updatedAt > MACHINE_TERMINAL_CLUE_MAX_AGE_MS
    ) {
      return null;
    }
    return parsed as MachineTerminalRecoveryClue;
  } catch {
    return null;
  }
}

export function writeMachineTerminalRecoveryClue(
  _recoveryKey: string | undefined,
  clue: Omit<MachineTerminalRecoveryClue, 'updatedAt'>,
): void {
  if (!clue.serverId || !clue.accountScope || typeof window === 'undefined') return;
  try {
    const record: MachineTerminalRecoveryClue = {
      ...clue,
      updatedAt: Date.now(),
    };
    window.localStorage?.setItem(
      clueStorageKey(clue.serverId, clue.accountScope, clue.shell),
      JSON.stringify(record),
    );
  } catch {
    // ignore storage quota errors
  }
}

export function clearMachineTerminalRecoveryClue(params: {
  recoveryKey?: string;
  serverId: string;
  accountScope: string;
  shell?: MachineTerminalShell;
  expectedSessionId?: string;
  expectedTerminalId?: string;
}): void {
  if (!params.serverId || !params.accountScope || typeof window === 'undefined') return;
  try {
    const shells = params.shell ? [params.shell] : MACHINE_TERMINAL_SHELLS;
    const hasExpectation =
      params.expectedSessionId !== undefined || params.expectedTerminalId !== undefined;
    for (const s of shells) {
      const key = clueStorageKey(params.serverId, params.accountScope, s);
      if (hasExpectation) {
        const raw = window.localStorage?.getItem(key);
        if (!raw) continue;
        let parsed: Partial<MachineTerminalRecoveryClue> | null = null;
        try {
          parsed = JSON.parse(raw) as Partial<MachineTerminalRecoveryClue> | null;
        } catch {
          parsed = null;
        }
        if (parsed && typeof parsed === 'object') {
          if (
            params.expectedSessionId !== undefined
            && parsed.sessionId !== params.expectedSessionId
          ) {
            continue;
          }
          if (
            params.expectedTerminalId !== undefined
            && parsed.terminalId !== params.expectedTerminalId
          ) {
            continue;
          }
        }
      }
      window.localStorage?.removeItem(key);
    }
  } catch {
    // ignore
  }
}

function lastShellStorageKey(serverId: string, accountScope: string, externalRelayOrigin?: string | null): string {
  const relayPrefix = externalRelayOrigin?.trim() ? `${encodeURIComponent(externalRelayOrigin.trim())}:` : '';
  return `${MACHINE_TERMINAL_LAST_SHELL_PREFIX}:${relayPrefix}${encodeURIComponent(accountScope)}:${encodeURIComponent(serverId)}`;
}

export function readMachineTerminalLastShell(params: {
  serverId: string;
  accountScope: string;
  supportedShells?: readonly string[];
}): MachineTerminalShell {
  if (!params.serverId || !params.accountScope || typeof window === 'undefined') return 'default';
  try {
    const raw = window.localStorage?.getItem(
      lastShellStorageKey(params.serverId, params.accountScope),
    );
    if (!raw || !isValidMachineTerminalShell(raw)) return 'default';
    if (params.supportedShells && !params.supportedShells.includes(raw)) return 'default';
    return raw;
  } catch {
    return 'default';
  }
}

export function writeMachineTerminalLastShell(params: {
  serverId: string;
  accountScope: string;
  shell: MachineTerminalShell;
}): void {
  if (
    !params.serverId
    || !params.accountScope
    || !isValidMachineTerminalShell(params.shell)
    || typeof window === 'undefined'
  ) {
    return;
  }
  try {
    window.localStorage?.setItem(
      lastShellStorageKey(params.serverId, params.accountScope),
      params.shell,
    );
  } catch {
    // ignore storage quota errors
  }
}

export interface PendingMachineTerminalCloseRecord {
  terminalId: string;
  reason: string;
  serverId: string;
  accountScope: string;
  accountUserId?: string | null;
  createdAt: number;
}

function pendingCloseStorageKey(serverId: string, accountScope: string, externalRelayOrigin?: string | null): string {
  const relayPrefix = externalRelayOrigin?.trim() ? `${encodeURIComponent(externalRelayOrigin.trim())}:` : '';
  return `${MACHINE_TERMINAL_PENDING_CLOSE_PREFIX}:${relayPrefix}${encodeURIComponent(accountScope)}:${encodeURIComponent(serverId)}`;
}

export function readPendingMachineTerminalCloses(params: {
  serverId: string;
  accountScope: string;
}): PendingMachineTerminalCloseRecord[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.sessionStorage?.getItem(pendingCloseStorageKey(params.serverId, params.accountScope));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    return parsed.filter((item): item is PendingMachineTerminalCloseRecord => Boolean(
      item
      && typeof item.terminalId === 'string'
      && item.terminalId.length > 0
      && typeof item.reason === 'string'
      && item.serverId === params.serverId
      && item.accountScope === params.accountScope
      && typeof item.createdAt === 'number'
      && now - item.createdAt <= MACHINE_TERMINAL_CLUE_MAX_AGE_MS,
    ));
  } catch {
    return [];
  }
}

export function recordPendingMachineTerminalClose(params: {
  terminalId: string;
  reason: string;
  serverId: string;
  accountScope: string;
  accountUserId?: string | null;
}): void {
  if (typeof window === 'undefined' || !params.terminalId) return;
  try {
    const existing = readPendingMachineTerminalCloses({
      serverId: params.serverId,
      accountScope: params.accountScope,
    }).filter((item) => item.terminalId !== params.terminalId);
    existing.push({
      terminalId: params.terminalId,
      reason: params.reason,
      serverId: params.serverId,
      accountScope: params.accountScope,
      ...(params.accountUserId !== undefined ? { accountUserId: params.accountUserId } : {}),
      createdAt: Date.now(),
    });
    const bounded = existing.slice(-MAX_PENDING_TERMINAL_CLOSES);
    window.sessionStorage?.setItem(
      pendingCloseStorageKey(params.serverId, params.accountScope),
      JSON.stringify(bounded),
    );
  } catch {
    // ignore storage quota errors
  }
}

export function removePendingMachineTerminalClose(params: {
  terminalId: string;
  serverId: string;
  accountScope: string;
}): void {
  if (typeof window === 'undefined') return;
  try {
    const key = pendingCloseStorageKey(params.serverId, params.accountScope);
    const remaining = readPendingMachineTerminalCloses({
      serverId: params.serverId,
      accountScope: params.accountScope,
    }).filter((item) => item.terminalId !== params.terminalId);
    if (remaining.length === 0) {
      window.sessionStorage?.removeItem(key);
    } else {
      window.sessionStorage?.setItem(key, JSON.stringify(remaining));
    }
  } catch {
    // ignore
  }
}

export function doesPendingCloseScopeMatchAuthUser(
  accountScope: string,
  authUserId?: string | null,
): boolean {
  const uid = typeof authUserId === 'string' ? authUserId.trim() : '';
  if (uid) {
    return accountScope === `user:${uid}` || accountScope.startsWith(`${uid}:`);
  }
  return accountScope === 'primary' || accountScope.startsWith('companion:');
}

export function listPendingMachineTerminalCloseBucketsForAuthUser(
  authUserId?: string | null,
): Array<{
  serverId: string;
  accountScope: string;
  accountUserId: string | null;
  items: PendingMachineTerminalCloseRecord[];
}> {
  if (typeof window === 'undefined' || !window.sessionStorage) return [];
  const prefix = `${MACHINE_TERMINAL_PENDING_CLOSE_PREFIX}:`;
  const now = Date.now();
  const buckets: Array<{
    serverId: string;
    accountScope: string;
    accountUserId: string | null;
    items: PendingMachineTerminalCloseRecord[];
  }> = [];
  try {
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const storageKey = window.sessionStorage.key(i);
      if (!storageKey || !storageKey.startsWith(prefix)) continue;
      const raw = window.sessionStorage.getItem(storageKey);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed) || parsed.length === 0) continue;
      const valid = parsed.filter((item): item is PendingMachineTerminalCloseRecord => Boolean(
        item
        && typeof item.terminalId === 'string'
        && item.terminalId.length > 0
        && typeof item.reason === 'string'
        && typeof item.serverId === 'string'
        && item.serverId.length > 0
        && typeof item.accountScope === 'string'
        && item.accountScope.length > 0
        && typeof item.createdAt === 'number'
        && now - item.createdAt <= MACHINE_TERMINAL_CLUE_MAX_AGE_MS,
      ));
      if (valid.length === 0) continue;
      const first = valid[0]!;
      if (pendingCloseStorageKey(first.serverId, first.accountScope) !== storageKey) continue;
      if (!doesPendingCloseScopeMatchAuthUser(first.accountScope, authUserId)) continue;
      const scoped = valid.filter((item) => item.serverId === first.serverId && item.accountScope === first.accountScope);
      if (scoped.length === 0) continue;
      buckets.push({
        serverId: first.serverId,
        accountScope: first.accountScope,
        accountUserId: typeof first.accountUserId === 'string' ? first.accountUserId : null,
        items: scoped,
      });
    }
  } catch {
    return [];
  }
  return buckets;
}

export interface PersistedMachineTerminalTabRecord {
  tabId: string;
  serverId: string;
  displayName?: string;
  refName?: string;
  accountUserId?: string | null;
  shell: MachineTerminalShell;
  capabilities?: string[];
  os?: string;
  execEnabled?: boolean;
  accessRole?: 'owner' | 'viewer' | 'participant';
}

export interface PersistedMachineTerminalStateRecord {
  tabs: PersistedMachineTerminalTabRecord[];
  activeTabId: string | null;
  minimized: boolean;
  updatedAt: number;
}

function tabsStorageKey(authUserId?: string | null, externalRelayOrigin?: string | null): string {
  const winId = getOrCreateMachineTerminalWindowId();
  const acct = typeof authUserId === 'string' && authUserId.trim() ? authUserId.trim() : 'anonymous';
  const relayPrefix = externalRelayOrigin?.trim() ? `${encodeURIComponent(externalRelayOrigin.trim())}:` : '';
  return `${MACHINE_TERMINAL_TABS_PREFIX}:${relayPrefix}${winId}:${encodeURIComponent(acct)}`;
}

export function readPersistedMachineTerminalState(
  authUserId?: string | null,
): PersistedMachineTerminalStateRecord | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage?.getItem(tabsStorageKey(authUserId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedMachineTerminalStateRecord> | null;
    if (!parsed || !Array.isArray(parsed.tabs) || typeof parsed.updatedAt !== 'number') return null;
    if (Date.now() - parsed.updatedAt > MACHINE_TERMINAL_CLUE_MAX_AGE_MS) return null;
    const tabs = parsed.tabs.filter((t): t is PersistedMachineTerminalTabRecord => Boolean(
      t
      && typeof t.tabId === 'string'
      && typeof t.serverId === 'string'
      && isValidMachineTerminalShell(t.shell),
    ));
    if (tabs.length === 0) return null;
    const activeTabId = typeof parsed.activeTabId === 'string' && tabs.some((t) => t.tabId === parsed.activeTabId)
      ? parsed.activeTabId
      : tabs[0]!.tabId;
    return {
      tabs,
      activeTabId,
      minimized: Boolean(parsed.minimized),
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return null;
  }
}

export function writePersistedMachineTerminalState(
  authUserId: string | null | undefined,
  state: {
    tabs: PersistedMachineTerminalTabRecord[];
    activeTabId: string | null;
    minimized: boolean;
  },
): void {
  if (typeof window === 'undefined') return;
  try {
    const key = tabsStorageKey(authUserId);
    if (state.tabs.length === 0) {
      window.sessionStorage?.removeItem(key);
      return;
    }
    const payload: PersistedMachineTerminalStateRecord = {
      ...state,
      updatedAt: Date.now(),
    };
    window.sessionStorage?.setItem(key, JSON.stringify(payload));
  } catch {
    // ignore
  }
}
