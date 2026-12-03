export interface QuickDataReconnectOptions {
  isReconnect?: boolean;
}

type QuickDataServerUpdateListener = (version?: string | null) => void;
type QuickDataReconnectListener = (opts?: QuickDataReconnectOptions) => void;

let _serverUpdateListener: QuickDataServerUpdateListener | null = null;
let _reconnectListener: QuickDataReconnectListener | null = null;

/**
 * Headless sync bridge for quick-data push invalidations so non-UI stores
 * (e.g. `global-task-mode-store.ts`) can trigger quick-data revalidation without
 * importing UI component modules or `react-i18next`.
 */
export function registerQuickDataSyncListeners(listeners: {
  onServerUpdate: QuickDataServerUpdateListener;
  onReconnect: QuickDataReconnectListener;
}): void {
  _serverUpdateListener = listeners.onServerUpdate;
  _reconnectListener = listeners.onReconnect;
}

export function notifyQuickDataUpdatedFromServer(version?: string | null): void {
  _serverUpdateListener?.(version);
}

export function notifyQuickDataReconnect(opts?: QuickDataReconnectOptions): void {
  _reconnectListener?.(opts);
}
