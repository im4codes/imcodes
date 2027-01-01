import type { OrgUnitRecord } from '@shared/org-units.js';
import type { OrgQuickLaunchServerOption } from '../../hooks/useOrgUnitQuickLaunch.js';

export function isUsableConnectedWs<T extends { connected?: boolean }>(
  ws: T | null | undefined,
): ws is T {
  return Boolean(ws && ws.connected !== false);
}

export function isOrgLaunchServerOnline(
  serverId: string | null | undefined,
  onlineServers: readonly OrgQuickLaunchServerOption[] = [],
): boolean {
  const clean = serverId?.trim() ?? '';
  if (!clean) return false;
  if (onlineServers.length === 0) return true;
  return onlineServers.some((srv) => srv.id === clean && srv.online);
}

/**
 * Resolve the single authoritative target server ID for a department action
 * (both "Activate Now" and "Equip Skills" share this exact precedence chain):
 * 1. Department's bound `headServerId` (if online)
 * 2. Root Chairman's Office `headServerId` (if online)
 * 3. Currently selected server (if online)
 * 4. First online server in `onlineServers`
 * 5. Raw fallback string so UI can surface an honest offline/disconnected state
 */
export function resolveDepartmentTargetServerId(input: {
  unit?: OrgUnitRecord | null;
  rootUnit?: OrgUnitRecord | null;
  selectedServerId?: string | null;
  onlineServers?: readonly OrgQuickLaunchServerOption[];
}): string {
  const { unit, rootUnit, selectedServerId, onlineServers = [] } = input;
  const unitSrv = unit?.headServerId?.trim() ?? '';
  const rootSrv = rootUnit?.headServerId?.trim() ?? '';
  const selSrv = selectedServerId?.trim() ?? '';

  if (unitSrv && isOrgLaunchServerOnline(unitSrv, onlineServers)) return unitSrv;
  if (rootSrv && isOrgLaunchServerOnline(rootSrv, onlineServers)) return rootSrv;
  if (selSrv && isOrgLaunchServerOnline(selSrv, onlineServers)) return selSrv;

  const firstOnline = onlineServers.find((srv) => srv.online)?.id ?? '';
  if (firstOnline) return firstOnline;

  return unitSrv || rootSrv || selSrv || '';
}
