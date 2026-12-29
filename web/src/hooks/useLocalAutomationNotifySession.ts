import { useEffect, useRef } from 'preact/hooks';
import type { LocalAutomationNotifySessionEvent } from '@shared/local-automation.js';
import { getPcAppBridge, type PcAppLocalAutomationBridge } from '../native-platform.js';

export interface LocalAutomationNotifyWsLike {
  sendSessionMessage: (sessionName: string, text: string) => boolean;
}

export interface UseLocalAutomationNotifySessionOptions {
  getWsClient: (targetServerId?: string | null) => LocalAutomationNotifyWsLike | null;
  getActiveServerId: () => string | null;
  getActiveSession: () => string | null;
  bridgeOverride?: PcAppLocalAutomationBridge | null;
}

export function useLocalAutomationNotifySession({
  getWsClient,
  getActiveServerId,
  getActiveSession,
  bridgeOverride,
}: UseLocalAutomationNotifySessionOptions): void {
  const getWsClientRef = useRef(getWsClient);
  getWsClientRef.current = getWsClient;
  const getActiveServerIdRef = useRef(getActiveServerId);
  getActiveServerIdRef.current = getActiveServerId;
  const getActiveSessionRef = useRef(getActiveSession);
  getActiveSessionRef.current = getActiveSession;

  const bridge = bridgeOverride !== undefined ? bridgeOverride : getPcAppBridge()?.localAutomation ?? null;

  useEffect(() => {
    if (!bridge?.onNotifySession) return undefined;
    const unsub = bridge.onNotifySession((payload: LocalAutomationNotifySessionEvent) => {
      const message = typeof payload?.message === 'string' ? payload.message.trim() : '';
      if (!message) return;

      const explicitServerId = typeof payload.serverId === 'string' ? payload.serverId.trim() : '';
      const targetServerId = explicitServerId || (getActiveServerIdRef.current()?.trim() ?? '');
      if (!targetServerId) return;

      const explicitSession = typeof payload.sessionName === 'string' ? payload.sessionName.trim() : '';
      const targetSession = explicitSession || (getActiveSessionRef.current()?.trim() ?? '');
      if (!targetSession) return;

      // Never fall back to a different server when serverId was explicitly targeted.
      const ws = getWsClientRef.current(targetServerId);
      if (!ws) return;
      try {
        ws.sendSessionMessage(targetSession, message);
      } catch {
        // Ignore transient WS send errors from background notifications.
      }
    });
    return () => {
      unsub?.();
    };
  }, [bridge]);
}
