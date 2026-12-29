/**
 * Fine-grained external store for active main-session starter prompt senders.
 * Keyed by `buildPaneSessionKey(serverId, sessionName, externalRelayOrigin)` so
 * SessionSettingsDialog reacts live to connect/disconnect/revoke/unmount without
 * keeping mutable sender state in App() root state.
 */
import { useLayoutEffect, useState } from 'preact/hooks';

export type StarterPromptSender = (prompt: string) => boolean;

const senders = new Map<string, StarterPromptSender>();
const listeners = new Map<string, Set<() => void>>();

function notifyKey(paneKey: string): void {
  const subs = listeners.get(paneKey);
  if (!subs) return;
  for (const listener of [...subs]) listener();
}

export function registerStarterPromptSender(
  paneKey: string,
  sender: StarterPromptSender | null,
): () => void {
  if (!paneKey) return () => {};
  const hadSender = senders.has(paneKey);
  if (!sender) {
    if (hadSender) {
      senders.delete(paneKey);
      notifyKey(paneKey);
    }
    return () => {};
  }
  senders.set(paneKey, sender);
  // Only notify when availability flips from absent -> present.
  if (!hadSender) {
    notifyKey(paneKey);
  }
  return () => {
    if (senders.get(paneKey) === sender) {
      senders.delete(paneKey);
      notifyKey(paneKey);
    }
  };
}

export function hasStarterPromptSender(paneKey: string | null | undefined): boolean {
  return Boolean(paneKey && senders.has(paneKey));
}

export function invokeStarterPromptSender(
  paneKey: string | null | undefined,
  prompt: string,
): boolean {
  if (!paneKey) return false;
  const sender = senders.get(paneKey);
  if (!sender) return false;
  return sender(prompt);
}

export function useHasStarterPromptSender(paneKey: string | null | undefined): boolean {
  const key = paneKey || '';
  const [available, setAvailable] = useState<boolean>(() => Boolean(key && senders.has(key)));
  useLayoutEffect(() => {
    if (!key) {
      setAvailable(false);
      return undefined;
    }
    setAvailable(senders.has(key));
    let subs = listeners.get(key);
    if (!subs) {
      subs = new Set();
      listeners.set(key, subs);
    }
    const onChange = () => setAvailable(senders.has(key));
    subs.add(onChange);
    return () => {
      subs?.delete(onChange);
      if (subs && subs.size === 0) listeners.delete(key);
    };
  }, [key]);
  return available;
}

export function __resetStarterPromptSenderStoreForTests(): void {
  senders.clear();
  for (const subs of listeners.values()) {
    for (const listener of [...subs]) listener();
  }
  listeners.clear();
}
