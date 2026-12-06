import { sanitizeRemoteDesktopCitationId } from '../../shared/remote-desktop-reference.js';
import { REMOTE_DESKTOP_CAPABILITY } from '../../shared/remote-desktop.js';
import { nfc } from '../../shared/machine-reference.js';
import { daemonRemoteDesktopMachine, type MachineListItem } from './api/machines.js';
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

export interface OpenRemoteDesktopReferenceDeps {
  workspace: RemoteDesktopWorkspaceState;
  machines: readonly MachineListItem[];
  refetchMachines?: () => Promise<readonly MachineListItem[] | null>;
  servers?: readonly RemoteDesktopServerCandidate[];
  selectedServerId?: string | null;
  selectedServerCapabilities?: readonly string[];
  openRemoteDesktop: (machine: MachineListItem) => void;
  openRemoteDesktopById: (initialPublicNodeId?: string) => void;
  openControlledNodes?: () => void;
  notifyUnavailable?: (info: RemoteDesktopUnavailableInfo) => void;
}

const PUBLIC_GUEST_NODE_ID_RE = /^[5-9]\d{9}$/;

type MachineRefMatchResult =
  | { kind: 'match'; machine: MachineListItem; openable: boolean; explicitId: boolean }
  | { kind: 'ambiguous' }
  | null;

function matchMachineByRefId(
  machines: readonly MachineListItem[],
  id: string,
): MachineRefMatchResult {
  const byNodeId = machines.find((m) => m.nodeId === id);
  if (byNodeId) return { kind: 'match', machine: byNodeId, openable: canOpenRemoteDesktopMachine(byNodeId), explicitId: true };

  const byHostLink = machines.find((m) => m.hostServerId === id && canOpenRemoteDesktopMachine(m));
  if (byHostLink) return { kind: 'match', machine: byHostLink, openable: true, explicitId: true };

  const byServerId = machines.find((m) => m.serverId === id);
  if (byServerId) return { kind: 'match', machine: byServerId, openable: canOpenRemoteDesktopMachine(byServerId), explicitId: true };

  const byRemoteDesktopHostId = machines.find((m) => m.remoteDesktopHostId === id);
  if (byRemoteDesktopHostId) {
    return {
      kind: 'match',
      machine: byRemoteDesktopHostId,
      openable: canOpenRemoteDesktopMachine(byRemoteDesktopHostId),
      explicitId: true,
    };
  }

  const byHostLinkAny = machines.find((m) => m.hostServerId === id);
  if (byHostLinkAny) return { kind: 'match', machine: byHostLinkAny, openable: false, explicitId: true };

  const idNfc = nfc(id);
  const byRefName = machines.filter((m) => typeof m.refName === 'string' && m.refName.length > 0 && nfc(m.refName) === idNfc);
  if (byRefName.length === 1) {
    return {
      kind: 'match',
      machine: byRefName[0]!,
      openable: canOpenRemoteDesktopMachine(byRefName[0]!),
      explicitId: false,
    };
  }
  if (byRefName.length > 1) {
    return { kind: 'ambiguous' };
  }

  return null;
}

/**
 * Resolve a Remote Desktop reference ID (`nodeId`, `serverId`, `remoteDesktopHostId`,
 * unique legacy `refName`, or 10-digit public guest node ID) and open/focus its window.
 */
export async function openRemoteDesktopReference(
  rawId: string,
  deps: OpenRemoteDesktopReferenceDeps,
): Promise<'workspace' | 'machine' | 'daemon' | 'guest' | 'nodes' | 'offline' | 'unavailable' | 'ignored'> {
  const id = sanitizeRemoteDesktopCitationId(rawId);
  if (!id) return 'ignored';

  // 1. Check already-open workspace hosts first so clicking immediately focuses/unminimizes that tab.
  //    For legacy alias (`refName`) matches, only short-circuit if the alias cannot be ambiguous in inventory.
  const openMachines = Object.values(deps.workspace.hosts).map((entry) => entry.machine);
  const openMatch = matchMachineByRefId(openMachines, id);
  if (openMatch?.kind === 'match' && deps.workspace.hosts[remoteDesktopHostKey(openMatch.machine)]) {
    const canShortCircuitAlias = openMatch.explicitId
      || (!deps.refetchMachines && matchMachineByRefId(deps.machines, id)?.kind !== 'ambiguous');
    if (canShortCircuitAlias) {
      deps.openRemoteDesktop(openMatch.machine);
      return 'workspace';
    }
  }

  // 2. Check cached controlled-node machine inventory, refetching once if not yet matched.
  let machineList = deps.machines;
  let match = matchMachineByRefId(machineList, id);
  if (!match && deps.refetchMachines) {
    try {
      const refreshed = await deps.refetchMachines();
      if (Array.isArray(refreshed)) {
        machineList = refreshed;
        match = matchMachineByRefId(machineList, id);
      }
    } catch {
      // Fall through cleanly to daemon/guest fallbacks below.
    }
  }

  if (match?.kind === 'ambiguous') {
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

  if (match?.kind === 'match') {
    if (match.openable) {
      deps.openRemoteDesktop(match.machine);
      return 'machine';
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

  // 3. Check FULL daemon servers matching `id` by serverId.
  const matchedServer = (deps.servers ?? []).find((srv) => srv.id === id) ?? null;
  const selectedCapable = deps.selectedServerId === id
    && (deps.selectedServerCapabilities?.includes(REMOTE_DESKTOP_CAPABILITY) ?? false);
  if (matchedServer || selectedCapable) {
    if (matchedServer && matchedServer.status === 'offline' && !selectedCapable) {
      deps.notifyUnavailable?.({
        reason: 'offline',
        displayName: matchedServer.name || id,
      });
      return 'offline';
    }
    deps.openRemoteDesktop(
      daemonRemoteDesktopMachine(id, matchedServer?.name ?? null),
    );
    return 'daemon';
  }

  // 4. Fallback to 10-digit public guest node ID dialog.
  if (PUBLIC_GUEST_NODE_ID_RE.test(id)) {
    deps.openRemoteDesktopById(id);
    return 'guest';
  }

  if (deps.openControlledNodes) {
    deps.openControlledNodes();
    return 'nodes';
  }
  return 'ignored';
}
