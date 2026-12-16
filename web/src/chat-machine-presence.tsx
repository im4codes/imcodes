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

/** Default interval for polling machine presence while chat citations are mounted and visible. */
export const MACHINE_PRESENCE_POLL_INTERVAL_MS = 30_000;

const PRESENCE_VOLATILE_MACHINE_KEYS = new Set(['lastSeenMs']);

function arePresenceValuesEqual(a: unknown, b: unknown, ignoreVolatileMachineKeys = false): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!arePresenceValuesEqual(a[i], b[i], ignoreVolatileMachineKeys)) return false;
    }
    return true;
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = ignoreVolatileMachineKeys
      ? Object.keys(recA).filter((k) => !PRESENCE_VOLATILE_MACHINE_KEYS.has(k))
      : Object.keys(recA);
    const keysB = ignoreVolatileMachineKeys
      ? Object.keys(recB).filter((k) => !PRESENCE_VOLATILE_MACHINE_KEYS.has(k))
      : Object.keys(recB);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!Object.prototype.hasOwnProperty.call(recB, key)) return false;
      if (!arePresenceValuesEqual(recA[key], recB[key], false)) return false;
    }
    return true;
  }
  return false;
}

function areMachineListsEqual(prev: readonly MachineListItem[], next: readonly MachineListItem[]): boolean {
  return arePresenceValuesEqual(prev, next, true);
}

/** One account-scoped inventory for every chat citation, including subwindows.
 * Scope-tagged snapshots prevent an old account request from exposing stale presence.
 */
export function ChatMachinePresenceProvider({ children, scope, servers, onTerminalClick, terminalLabel }: {
  children: ComponentChildren;
  scope: string;
  servers?: readonly RemoteDesktopServerCandidate[];
  onTerminalClick: (targetId: string) => void;
  terminalLabel: string;
}) {
  const [snapshot, setSnapshot] = useState<{ scope: string; machines: readonly MachineListItem[] }>({ scope, machines: [] });
  const machines = useMemo(() => snapshot.scope === scope ? snapshot.machines : [], [snapshot, scope]);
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
    let timer: number | undefined;
    const clearTimer = () => {
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };
    const refresh = async () => {
      if (loading || document.visibilityState === 'hidden') return;
      loading = true;
      try {
        const next = await listControllableMachines();
        if (active) {
          setSnapshot((prev) => (prev.scope === scope && areMachineListsEqual(prev.machines, next) ? prev : { scope, machines: next }));
        }
      } catch {
        if (active) {
          setSnapshot((prev) => (prev.scope === scope && prev.machines.length === 0 ? prev : { scope, machines: [] }));
        }
      } finally {
        loading = false;
      }
    };
    const syncSchedule = () => {
      if (document.visibilityState === 'hidden') {
        clearTimer();
        return;
      }
      void refresh();
      if (timer === undefined) {
        timer = window.setInterval(refresh, MACHINE_PRESENCE_POLL_INTERVAL_MS);
      }
    };
    syncSchedule();
    document.addEventListener('visibilitychange', syncSchedule);
    return () => {
      active = false;
      clearTimer();
      document.removeEventListener('visibilitychange', syncSchedule);
    };
  }, [hasReferences, scope]);
  const value = useMemo(() => ({ machines, servers: servers ?? [], onTerminalClick, terminalLabel, subscribePresence }), [machines, servers, onTerminalClick, terminalLabel, subscribePresence]);
  return <ChatMachinePresenceContext.Provider value={value}>{children}</ChatMachinePresenceContext.Provider>;
}
