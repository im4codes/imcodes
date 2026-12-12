import { isPlausibleServerId } from '@shared/controlled-node-host-link.js';
import type { MachineTerminalShell } from '@shared/machine-terminal.js';
import { isValidMachineTerminalShell } from './controlled-node-terminal.js';
import { isStandaloneDisplayMode } from './pwa-install.js';
import { publishRemoteDesktopWindowBlocked } from './remote-desktop-window-notice.js';
import { remoteDesktopWindowBounds, remoteDesktopWindowFeatures } from './remote-desktop-window.js';

export const MACHINE_TERMINAL_WINDOW_SERVER_QUERY = 'machineTerminal';
export const MACHINE_TERMINAL_WINDOW_SHELL_QUERY = 'machineTerminalShell';
export const MACHINE_TERMINAL_WINDOW_ACCOUNT_QUERY = 'machineTerminalAccount';

export interface MachineTerminalWindowParams {
  serverId: string;
  shell?: MachineTerminalShell;
  accountUserId?: string;
}

export function readMachineTerminalWindowParams(
  search = window.location.search,
): MachineTerminalWindowParams | null {
  const sp = new URLSearchParams(search);
  const serverId = sp.get(MACHINE_TERMINAL_WINDOW_SERVER_QUERY);
  if (!isPlausibleServerId(serverId)) return null;
  const shellParam = sp.get(MACHINE_TERMINAL_WINDOW_SHELL_QUERY);
  const shell = isValidMachineTerminalShell(shellParam) ? shellParam : undefined;
  const accountParam = sp.get(MACHINE_TERMINAL_WINDOW_ACCOUNT_QUERY)?.trim();
  const accountUserId = accountParam && accountParam.length > 0 ? accountParam : undefined;
  return {
    serverId,
    ...(shell ? { shell } : {}),
    ...(accountUserId ? { accountUserId } : {}),
  };
}

export function buildMachineTerminalWindowUrl(
  serverId: string,
  options?: { shell?: MachineTerminalShell; accountUserId?: string | null },
  currentUrl = window.location.href,
): string {
  if (!isPlausibleServerId(serverId)) {
    throw new Error('invalid_machine_terminal_server_id');
  }
  const url = new URL(currentUrl);
  url.search = '';
  url.hash = '';
  url.searchParams.set(MACHINE_TERMINAL_WINDOW_SERVER_QUERY, serverId);
  if (options?.shell && options.shell !== 'default') {
    url.searchParams.set(MACHINE_TERMINAL_WINDOW_SHELL_QUERY, options.shell);
  }
  const scopedAccount = typeof options?.accountUserId === 'string' ? options.accountUserId.trim() : '';
  if (scopedAccount) {
    url.searchParams.set(MACHINE_TERMINAL_WINDOW_ACCOUNT_QUERY, scopedAccount);
  }
  return url.toString();
}

export function openMachineTerminalWindow(
  serverId: string,
  options?: { shell?: MachineTerminalShell; accountUserId?: string | null },
): Window | null {
  const url = buildMachineTerminalWindowUrl(serverId, options);
  const opened = isStandaloneDisplayMode()
    ? window.open(url, '_blank')
    : window.open(url, '_blank', remoteDesktopWindowFeatures(remoteDesktopWindowBounds(1040, 720)));
  if (opened) {
    try { opened.opener = null; } catch { /* Browser policy may already isolate the window. */ }
  } else {
    publishRemoteDesktopWindowBlocked();
  }
  return opened;
}
