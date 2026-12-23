import { useEffect } from 'preact/hooks';
import { globalTaskModeStore } from '../global-task-mode-store.js';
import { showDesktopNotification } from '../desktop-notifications.js';
import { emitSecurityAlertFromPushNotification } from '../security-alert-events.js';

export interface UseDesktopAndSecurityNotificationsParams {
  enabled: boolean;
  selectedServerIdRef: { current: string | null };
  activeSessionRef: { current: string | null };
  serversRef: { current: ReadonlyArray<{ id: string }> };
}

/**
 * Keep the GlobalTaskHub notification stream active for authenticated Web/PC App
 * sessions regardless of OS Notification permission so in-app security alerts
 * always surface, while delegating OS notifications to showDesktopNotification.
 */
export function useDesktopAndSecurityNotifications({
  enabled,
  selectedServerIdRef,
  activeSessionRef,
  serversRef,
}: UseDesktopAndSecurityNotificationsParams): void {
  useEffect(() => {
    if (!enabled) return;
    const releaseStream = globalTaskModeStore.acquire();
    const unsubscribeNotifications = globalTaskModeStore.subscribeNotifications((event) => {
      emitSecurityAlertFromPushNotification(event);
      const hubServers = globalTaskModeStore.getState().servers.map((s) => s.id);
      const accessible = new Set<string>([...hubServers, ...serversRef.current.map((s) => s.id)]);
      showDesktopNotification(event, {
        activeServerId: selectedServerIdRef.current,
        activeSession: activeSessionRef.current,
        accessibleServerIds: [...accessible],
      });
    });
    return () => {
      unsubscribeNotifications();
      releaseStream();
    };
  }, [enabled, selectedServerIdRef, activeSessionRef, serversRef]);
}
