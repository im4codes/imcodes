import { sanitizeRemoteDesktopCitationId } from '../../shared/remote-desktop-reference.js';
import { REMOTE_DESKTOP_CAPABILITY } from '../../shared/remote-desktop.js';
import { isControlledNodeId } from '../../shared/controlled-node-identity.js';
import { isCanonicalRemoteDesktopConnectNodeIdString } from '../../shared/remote-desktop-access.js';
import { nfc } from '../../shared/machine-reference.js';
import { daemonRemoteDesktopMachine, type MachineListItem } from './api/machines.js';
import { canOpenMachineTerminal } from './controlled-node-terminal.js';
import { canOpenRemoteDesktopMachine } from './remote-desktop-profile.js';
import { remoteDesktopHostKey } from './remote-desktop-connection-manager.js';
import type { RemoteDesktopWorkspaceState } from './remote-desktop-workspace-state.js';

export interface RemoteDesktopServerCandidate {
  id: string;
  name: string;
  status?: string;
}

export interface RemoteDesktopUnavailableInfo {
  reason: 'offline' | 'unavailable';
  displayName: string;
  machine?: MachineListItem;
}

export interface OpenRemoteDesktopReferenceOptions {
  displayId?: string;
}

export type OpenRemoteDesktopReferenceResult =
  | 'workspace'
  | 'machine'
  | 'terminal'
  | 'daemon'
  | 'guest'
  | 'nodes'
  | 'offline'
  | 'unavailable'
  | 'ignored';

export interface OpenRemoteDesktopReferenceDeps {
  workspace: RemoteDesktopWorkspaceState;
  machines: readonly MachineListItem[];
  refetchMachines?: () => Promise<readonly MachineListItem[] | null>;
  servers?: readonly RemoteDesktopServerCandidate[];
  selectedServerId?: string | null;
  selectedServerCapabilities?: readonly string[];
  openRemoteDesktop: (machine: MachineListItem, options?: { preferredDisplayId?: string }) => void;
  openMachineTerminal?: (machine: MachineListItem) => void;
  terminalOnly?: boolean;
  openRemoteDesktopById: (initialPublicNodeId?: string) => void;
  openControlledNodes?: () => void;
  notifyUnavailable?: (info: RemoteDesktopUnavailableInfo) => void;
}


type ExplicitMachineMatch = { machine: MachineListItem; openable: boolean };
type LegacyAliasMatch =
  | { kind: 'match'; machine: MachineListItem; openable: boolean }
  | { kind: 'ambiguous' };

function matchExplicitMachineByRefId(
  machines: readonly MachineListItem[],
  id: string,
): ExplicitMachineMatch | null {
  const byNodeId = machines.find((m) => m.nodeId === id);
  if (byNodeId) return { machine: byNodeId, openable: canOpenRemoteDesktopMachine(byNodeId) };

  const byHostLink = machines.find((m) => m.hostServerId === id && canOpenRemoteDesktopMachine(m));
  if (byHostLink) return { machine: byHostLink, openable: true };

  const byServerId = machines.find((m) => m.serverId === id);
  if (byServerId) return { machine: byServerId, openable: canOpenRemoteDesktopMachine(byServerId) };

  const byRemoteDesktopHostId = machines.find((m) => m.remoteDesktopHostId === id);
  if (byRemoteDesktopHostId) {
    return {
      machine: byRemoteDesktopHostId,
      openable: canOpenRemoteDesktopMachine(byRemoteDesktopHostId),
    };
  }

  const byHostLinkAny = machines.find((m) => m.hostServerId === id);
  if (byHostLinkAny) return { machine: byHostLinkAny, openable: false };

  return null;
}

function matchLegacyAliasByRefName(
  machines: readonly MachineListItem[],
  id: string,
): LegacyAliasMatch | null {
  // Canonical 10-digit ID grammar is never reinterpreted as a legacy refName alias.
  if (isControlledNodeId(id)) return null;
  const idNfc = nfc(id);
  const byRefName = machines.filter((m) => typeof m.refName === 'string' && m.refName.length > 0 && nfc(m.refName) === idNfc);
  if (byRefName.length === 1) {
    return {
      kind: 'match',
      machine: byRefName[0]!,
      openable: canOpenRemoteDesktopMachine(byRefName[0]!),
    };
  }
  if (byRefName.length > 1) {
    return { kind: 'ambiguous' };
  }
  return null;
}

export function resolveMachineReferenceMachine(
  rawId: string,
  machines: readonly MachineListItem[],
  servers: readonly RemoteDesktopServerCandidate[] = [],
): MachineListItem | null {
  const id = sanitizeRemoteDesktopCitationId(rawId);
  if (!id) return null;
  const explicit = matchExplicitMachineByRefId(machines, id);
  if (explicit) return explicit.machine;
  if (servers.some((server) => server.id === id)) return null;
  const alias = matchLegacyAliasByRefName(machines, id);
  return alias?.kind === 'match' ? alias.machine : null;
}

function openOptionsForDisplay(options?: OpenRemoteDesktopReferenceOptions): { preferredDisplayId?: string } | undefined {
  const displayId = typeof options?.displayId === 'string' ? options.displayId.trim() : '';
  return displayId ? { preferredDisplayId: displayId } : undefined;
}

function resolveMatchedMachine(
  match: ExplicitMachineMatch,
  id: string,
  deps: OpenRemoteDesktopReferenceDeps,
  openResult: 'workspace' | 'machine' = 'machine',
  options?: OpenRemoteDesktopReferenceOptions,
): 'workspace' | 'machine' | 'terminal' | 'nodes' | 'offline' | 'unavailable' {
  if (match.openable && !deps.terminalOnly) {
    const openOpts = openOptionsForDisplay(options);
    if (openOpts) {
      deps.openRemoteDesktop(match.machine, openOpts);
    } else {
      deps.openRemoteDesktop(match.machine);
    }
    return openResult;
  }
  const displayName = match.machine.displayName || match.machine.refName || id;
  if (!match.machine.online) {
    deps.notifyUnavailable?.({
      reason: 'offline',
      displayName,
      machine: match.machine,
    });
    return 'offline';
  }
  if (deps.openMachineTerminal && canOpenMachineTerminal(match.machine)) {
    deps.openMachineTerminal(match.machine);
    return 'terminal';
  }
  if (deps.notifyUnavailable) {
    deps.notifyUnavailable({
      reason: 'unavailable',
      displayName,
      machine: match.machine,
    });
    return 'unavailable';
  }
  if (deps.openControlledNodes) {
    deps.openControlledNodes();
    return 'nodes';
  }
  return 'unavailable';
}

/**
 * Resolve a Remote Desktop reference ID (`nodeId`, `serverId`, `remoteDesktopHostId`,
 * unique legacy `refName`, or 10-digit public guest node ID) and open/focus its window.
 */
export async function openRemoteDesktopReference(
  rawId: string,
  deps: OpenRemoteDesktopReferenceDeps,
  options?: OpenRemoteDesktopReferenceOptions,
): Promise<OpenRemoteDesktopReferenceResult> {
  const id = sanitizeRemoteDesktopCitationId(rawId);
  if (!id) return 'ignored';
  const openOpts = openOptionsForDisplay(options);

  // 1. Check already-open workspace hosts by explicit identity first (zero-fetch focus).
  const openMachines = Object.values(deps.workspace.hosts).map((entry) => entry.machine);
  const openExplicit = matchExplicitMachineByRefId(openMachines, id);
  if (!deps.terminalOnly && openExplicit && deps.workspace.hosts[remoteDesktopHostKey(openExplicit.machine)]) {
    if (openOpts) {
      deps.openRemoteDesktop(openExplicit.machine, openOpts);
    } else {
      deps.openRemoteDesktop(openExplicit.machine);
    }
    return 'workspace';
  }

  // 2. Check cached controlled-node machine inventory by explicit identity, refetching once if needed.
  let machineList = deps.machines;
  let explicitMatch = matchExplicitMachineByRefId(machineList, id);
  if (!explicitMatch && deps.refetchMachines) {
    try {
      const refreshed = await deps.refetchMachines();
      if (Array.isArray(refreshed)) {
        machineList = refreshed;
        explicitMatch = matchExplicitMachineByRefId(machineList, id);
      }
    } catch {
      // Fall through cleanly to daemon/alias/guest fallbacks below.
    }
  }

  if (explicitMatch) {
    return resolveMatchedMachine(explicitMatch, id, deps, 'machine', options);
  }

  // 3. Check FULL daemon servers matching `id` by serverId (precedes legacy alias fallback).
  const matchedServer = (deps.servers ?? []).find((srv) => srv.id === id) ?? null;
  const selectedCapable = deps.selectedServerId === id
    && (deps.selectedServerCapabilities?.includes(REMOTE_DESKTOP_CAPABILITY) ?? false);
  if (matchedServer || selectedCapable) {
    if (deps.terminalOnly) {
      deps.notifyUnavailable?.({ reason: 'unavailable', displayName: matchedServer?.name || id });
      return 'unavailable';
    }
    if (matchedServer && matchedServer.status === 'offline' && !selectedCapable) {
      deps.notifyUnavailable?.({
        reason: 'offline',
        displayName: matchedServer.name || id,
      });
      return 'offline';
    }
    const daemonMachine = daemonRemoteDesktopMachine(id, matchedServer?.name ?? null);
    if (openOpts) {
      deps.openRemoteDesktop(daemonMachine, openOpts);
    } else {
      deps.openRemoteDesktop(daemonMachine);
    }
    return 'daemon';
  }

  // 4. Resolve unique legacy refName aliases only on authoritative inventory and never for canonical 10-digit IDs.
  const aliasMatch = matchLegacyAliasByRefName(machineList, id);
  if (aliasMatch?.kind === 'ambiguous') {
    if (deps.notifyUnavailable) {
      deps.notifyUnavailable({
        reason: 'unavailable',
        displayName: id,
      });
      return 'unavailable';
    }
    if (deps.openControlledNodes) {
      deps.openControlledNodes();
      return 'nodes';
    }
    return 'ignored';
  }
  if (aliasMatch?.kind === 'match') {
    const isAlreadyOpen = Boolean(deps.workspace.hosts[remoteDesktopHostKey(aliasMatch.machine)]);
    return resolveMatchedMachine(aliasMatch, id, deps, isAlreadyOpen ? 'workspace' : 'machine', options);
  }

  if (deps.terminalOnly) {
    deps.notifyUnavailable?.({ reason: 'unavailable', displayName: id });
    return 'unavailable';
  }

  // 5. Fallback to 10-digit public guest node ID dialog.
  if (isCanonicalRemoteDesktopConnectNodeIdString(id)) {
    deps.openRemoteDesktopById(id);
    return 'guest';
  }

  if (deps.openControlledNodes) {
    deps.openControlledNodes();
    return 'nodes';
  }
  return 'ignored';
}
