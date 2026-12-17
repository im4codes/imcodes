import { isControlledNodeId } from '@shared/controlled-node-identity.js';
import { nfc } from '@shared/machine-reference.js';
import type { MachineListItem } from '../api/machines.js';
import type { PcAppLocalNodeStatus } from '../native-platform.js';

export type PinnedMachineKind = 'this_computer' | 'agent_node' | 'this_computer_agent_node';

export interface PinnedMachineEntry {
  kind: PinnedMachineKind;
  machine: MachineListItem | null;
  nodeId: string | null;
  displayName: string;
  online: boolean | null;
  needsInstall: boolean;
  boundToDifferentServer: boolean;
  canRebindToCurrentServer: boolean;
  identityServerOrigin: string | null;
  unsupportedPlatform: boolean;
  agentServerName: string | null;
}

export interface BuildPinnedMachineEntriesInput {
  isPcApp: boolean;
  localNodeStatus: PcAppLocalNodeStatus | null;
  serverId?: string | null;
  serverName?: string | null;
  machines: readonly MachineListItem[];
  query?: string;
}

function matchesPinnedQuery(entry: PinnedMachineEntry, needle: string): boolean {
  if (!needle) return true;
  const haystacks = [
    entry.nodeId ?? '',
    entry.displayName,
    entry.machine?.remark ?? '',
    entry.agentServerName ?? '',
    entry.kind === 'this_computer' ? 'this computer local pc 这台电脑' : '',
    entry.kind === 'agent_node' ? 'agent node host 节点 本机' : '',
    entry.kind === 'this_computer_agent_node' ? 'this computer agent node 这台电脑 本机' : '',
  ]
    .map((v) => nfc(v).toLocaleLowerCase())
    .join('\n');
  return haystacks.includes(needle);
}

/**
 * Compute pinned top entries ("This Computer" and/or "Agent Node", merged when
 * pointing to the same physical machine) shared by both the Target Machine menu
 * and the inline `^` machine autocomplete dropdown.
 */
export function buildPinnedMachineEntries(
  input: BuildPinnedMachineEntriesInput,
): { pinned: PinnedMachineEntry[]; pinnedServerIds: Set<string> } {
  const sid = input.serverId?.trim() || null;
  const agentLinkedMachine = sid
    ? (input.machines.find((m) => m.hostServerId === sid && isControlledNodeId(m.nodeId)) ?? null)
    : null;
  const agentServerName = input.serverName?.trim() || agentLinkedMachine?.displayName || sid || null;

  const thisStatus = input.isPcApp ? input.localNodeStatus : null;
  const thisByNodeId = thisStatus?.nodeId && isControlledNodeId(thisStatus.nodeId)
    ? (input.machines.find((m) => m.nodeId === thisStatus.nodeId) ?? null)
    : null;
  const thisByHostLink = !thisByNodeId && thisStatus?.localBoundServerId
    ? (input.machines.find((m) => m.hostServerId === thisStatus.localBoundServerId && isControlledNodeId(m.nodeId)) ?? null)
    : null;
  const thisMachine = thisByNodeId ?? thisByHostLink;
  const thisNodeId = thisMachine?.nodeId ?? (thisStatus?.nodeId && isControlledNodeId(thisStatus.nodeId) ? thisStatus.nodeId : null);
  const boundToDifferentServer = Boolean(!thisMachine && thisStatus?.boundToDifferentServer);
  const thisNeedsInstall = Boolean(
    input.isPcApp
      && !thisNodeId
      && !boundToDifferentServer
      && (thisStatus?.canInstallThisComputer ?? false),
  );
  const thisCanRebind = Boolean(
    input.isPcApp
      && !thisNodeId
      && boundToDifferentServer
      && (thisStatus?.canInstallThisComputer ?? false),
  );
  const thisUnsupported = Boolean(
    input.isPcApp
      && !thisNodeId
      && !boundToDifferentServer
      && thisStatus
      && !thisStatus.canInstallThisComputer,
  );

  const samePhysicalMachine = Boolean(
    input.isPcApp && (
      (thisNodeId && agentLinkedMachine?.nodeId && thisNodeId === agentLinkedMachine.nodeId)
      || (sid && thisStatus?.localBoundServerId && thisStatus.localBoundServerId === sid)
    ),
  );

  const rawPinned: PinnedMachineEntry[] = [];
  if (samePhysicalMachine) {
    const mergedMachine = thisMachine ?? agentLinkedMachine ?? null;
    const mergedNodeId = thisNodeId ?? agentLinkedMachine?.nodeId ?? null;
    rawPinned.push({
      kind: 'this_computer_agent_node',
      machine: mergedMachine,
      nodeId: mergedNodeId,
      displayName: mergedMachine?.displayName ?? agentServerName ?? '',
      online: mergedMachine?.online ?? null,
      needsInstall: mergedNodeId ? false : thisNeedsInstall,
      boundToDifferentServer,
      canRebindToCurrentServer: mergedNodeId ? false : thisCanRebind,
      identityServerOrigin: thisStatus?.identityServerOrigin ?? null,
      unsupportedPlatform: mergedNodeId ? false : thisUnsupported,
      agentServerName,
    });
  } else {
    if (input.isPcApp) {
      rawPinned.push({
        kind: 'this_computer',
        machine: thisMachine,
        nodeId: thisNodeId,
        displayName: thisMachine?.displayName ?? '',
        online: thisMachine?.online ?? null,
        needsInstall: thisNeedsInstall,
        boundToDifferentServer,
        canRebindToCurrentServer: thisCanRebind,
        identityServerOrigin: thisStatus?.identityServerOrigin ?? null,
        unsupportedPlatform: thisUnsupported,
        agentServerName: null,
      });
    }
    if (agentServerName) {
      rawPinned.push({
        kind: 'agent_node',
        machine: agentLinkedMachine,
        nodeId: agentLinkedMachine?.nodeId ?? null,
        displayName: agentLinkedMachine?.displayName ?? agentServerName,
        online: agentLinkedMachine?.online ?? null,
        needsInstall: false,
        boundToDifferentServer: false,
        canRebindToCurrentServer: false,
        identityServerOrigin: null,
        unsupportedPlatform: false,
        agentServerName,
      });
    }
  }

  const needle = nfc((input.query ?? '').trim()).toLocaleLowerCase();
  const pinned = needle ? rawPinned.filter((entry) => matchesPinnedQuery(entry, needle)) : rawPinned;
  const pinnedServerIds = new Set<string>();
  for (const entry of rawPinned) {
    if (entry.machine?.serverId) {
      pinnedServerIds.add(entry.machine.serverId);
    }
  }
  return { pinned, pinnedServerIds };
}
