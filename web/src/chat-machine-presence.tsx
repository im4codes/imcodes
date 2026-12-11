import { createContext, type ComponentChildren } from 'preact';
import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import type { RemoteDesktopServerCandidate } from './remote-desktop-open.js';
import { listControllableMachines, type MachineListItem } from './api/machines.js';

export interface ChatMachinePresence {
  machines: readonly MachineListItem[];
  servers: readonly RemoteDesktopServerCandidate[];
  onTerminalClick?: (targetId: string) => void;
  terminalLabel: string;
  subscribePresence?: () => () => void;
}

export const ChatMachinePresenceContext = createContext<ChatMachinePresence>({ machines: [], servers: [], terminalLabel: '' });

/** One account-scoped inventory for every chat citation, including subwindows.
 * A remount on account change prevents an old request from exposing stale presence.
 */
export function ChatMachinePresenceProvider({ children, servers, onTerminalClick, terminalLabel }: {
  children: ComponentChildren;
  servers?: readonly RemoteDesktopServerCandidate[];
  onTerminalClick: (targetId: string) => void;
  terminalLabel: string;
}) {
  const [machines, setMachines] = useState<readonly MachineListItem[]>([]);
  const [referenceCount, setReferenceCount] = useState(0);
  const subscribePresence = useCallback(() => {
    setReferenceCount((count) => count + 1);
    return () => setReferenceCount((count) => Math.max(0, count - 1));
  }, []);
  const hasReferences = referenceCount > 0;
  useEffect(() => {
    if (!hasReferences) return;
    let active = true;
    let loading = false;
    const refresh = async () => {
      if (loading || document.visibilityState === 'hidden') return;
      loading = true;
      try {
        const next = await listControllableMachines();
        if (active) setMachines(next);
      } catch {
        if (active) setMachines([]);
      } finally {
        loading = false;
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 5_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [hasReferences]);
  const value = useMemo(() => ({ machines, servers: servers ?? [], onTerminalClick, terminalLabel, subscribePresence }), [machines, servers, onTerminalClick, terminalLabel, subscribePresence]);
  return <ChatMachinePresenceContext.Provider value={value}>{children}</ChatMachinePresenceContext.Provider>;
}
