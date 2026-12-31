import { useMemo } from 'preact/hooks';
import { deriveOrgDispatchDisplayState } from '@shared/org-dispatches.js';
import { useOrgDispatches } from '../../stores/org-dispatches-store.js';
import { useOrgUnitsSnapshot } from '../../stores/org-units-store.js';
import { getOpcAppBridge } from '../../stores/opc-hub-store.js';
import { OrgDispatchChatCard } from './OrgDispatchChatCard.js';

export interface OrgDispatchChatStripProps {
  serverId?: string | null;
  sessionName?: string | null;
}

/**
 * Self-contained chat strip showing active dispatches sent from the current
 * CEO Office / department session. Renders null when there are zero org units
 * or zero matching active dispatches so ordinary sessions stay uncluttered.
 */
export function OrgDispatchChatStrip({ serverId, sessionName }: OrgDispatchChatStripProps) {
  const orgState = useOrgUnitsSnapshot();
  const hasOrgUnits = orgState.units.length > 0;
  const dispatchState = useOrgDispatches({ serverId, autoFetch: hasOrgUnits });

  const unitsById = useMemo(() => {
    const map = new Map<string, string>();
    for (const u of orgState.units) map.set(u.id, u.name);
    return map;
  }, [orgState.units]);

  const matching = useMemo(() => {
    if (!hasOrgUnits || !sessionName) return [];
    return dispatchState.dispatches
      .filter((d) => {
        if (d.fromSessionKey !== sessionName) return false;
        if (serverId && d.fromServerId && d.fromServerId !== serverId) return false;
        return !deriveOrgDispatchDisplayState(d).isTerminal;
      })
      .slice(0, 3);
  }, [dispatchState.dispatches, hasOrgUnits, serverId, sessionName]);

  if (matching.length === 0) return null;

  return (
    <div class="opc-chat-dispatch-strip" data-testid="org-dispatch-chat-strip">
      {matching.map((dispatch) => (
        <OrgDispatchChatCard
          key={`${dispatch.dispatchId}:${dispatch.targetUnitId}`}
          dispatch={dispatch}
          departmentName={unitsById.get(dispatch.targetUnitId)}
          onJumpToDepartment={(d) => {
            if (d.targetServerId && d.targetSessionKey) {
              getOpcAppBridge().jumpToSession?.(d.targetServerId, d.targetSessionKey);
            }
          }}
        />
      ))}
    </div>
  );
}
