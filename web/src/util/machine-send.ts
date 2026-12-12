/**
 * Compose-time machine-resolution attach for the send path, mirroring
 * `alias-send.ts`. Produces the out-of-band `resolvedMachines` map (marker
 * ref_name → target serverId) that rides as a top-level field of the `send`
 * command payload, alongside `resolvedAliases`.
 *
 * Unlike aliases (a secret value expanded out of band), the `^^(name)` marker
 * stays LITERAL/visible in the delivered text so the agent sees the referenced
 * machine; only the resolution hint travels out of band, and the server
 * re-validates each serverId against the owner's machines.
 */
import { isControlledNodeId } from '@shared/controlled-node-identity.js';
import {
  buildResolvedMachines,
  sanitizeTargetMachineDisplayName,
  type MachineRef,
  type SendMachineResolution,
  type SendTargetMachine,
} from '@shared/machine-reference.js';

export interface MachineSendExtra {
  resolvedMachines?: SendMachineResolution;
  targetMachine?: SendTargetMachine;
  [k: string]: unknown;
}

/**
 * Build the `resolvedMachines` and optional `targetMachine` send-extra for
 * `bodyText` against `machineList`.
 * Returns a spread-safe empty object when the body has no resolvable markers
 * and no non-default target machine is locked so ordinary sends stay byte-identical.
 */
export function buildMachineSendExtra(
  bodyText: string,
  machineList: readonly MachineRef[],
  targetMachine?: SendTargetMachine | null,
): MachineSendExtra {
  const { resolvedMachines } = buildResolvedMachines(bodyText, machineList);
  const out: MachineSendExtra = {};
  if (Object.keys(resolvedMachines).length > 0) {
    out.resolvedMachines = resolvedMachines;
  }
  if (targetMachine && isControlledNodeId(targetMachine.nodeId)) {
    const cleanName = sanitizeTargetMachineDisplayName(targetMachine.displayName);
    out.targetMachine = {
      nodeId: targetMachine.nodeId,
      ...(cleanName ? { displayName: cleanName } : {}),
    };
  }
  return out;
}
