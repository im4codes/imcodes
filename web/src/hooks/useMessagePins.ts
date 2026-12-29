import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { CreateMessagePinInput, MessagePin } from '@shared/message-pins.js';
import { fetchMessagePins, removeMessagePin, saveMessagePin } from '../api/message-pins.js';
import { getCurrentAuthScopeKey, registerAuthScopedCleanup } from '../stores/auth-scope.js';
import { registerTestCacheReset } from '../test-cache-reset-registry.js';

const MESSAGE_PINS_CHANGED_EVENT = 'imcodes:message-pins-changed';
const pinsCache = new Map<string, MessagePin[]>();
const pinsInflight = new Map<string, Promise<MessagePin[]>>();
let pinsCacheGeneration = 0;
let authCleanupRegistered = false;

export interface MessagePinsScope {
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
}

function pinScopeKey(serverId: string, scope?: MessagePinsScope): string {
  const authKey = getCurrentAuthScopeKey(scope?.externalRelayOrigin, scope?.accountUserId);
  return `${authKey}\0${serverId}`;
}

function ensureAuthCleanup(): void {
  if (authCleanupRegistered) return;
  authCleanupRegistered = true;
  registerAuthScopedCleanup(clearMessagePinsCache);
}

export function clearMessagePinsCache(): void {
  pinsCacheGeneration += 1;
  pinsCache.clear();
  pinsInflight.clear();
}

export function __resetMessagePinsCacheForTests(): void {
  clearMessagePinsCache();
}

registerTestCacheReset('useMessagePins', __resetMessagePinsCacheForTests);

function broadcastPinsChanged(cacheKey: string, serverId: string, pins: MessagePin[]): void {
  pinsCache.set(cacheKey, pins);
  window.dispatchEvent(new CustomEvent(MESSAGE_PINS_CHANGED_EVENT, { detail: { cacheKey, serverId, pins } }));
}

function fetchSharedMessagePins(serverId: string, cacheKey: string): Promise<MessagePin[]> {
  const cached = pinsCache.get(cacheKey);
  if (cached) return Promise.resolve(cached);
  const existing = pinsInflight.get(cacheKey);
  if (existing) return existing;
  const generation = pinsCacheGeneration;
  const request = fetchMessagePins(serverId).then((pins) => {
    if (generation !== pinsCacheGeneration) return [];
    pinsCache.set(cacheKey, pins);
    return pins;
  }).finally(() => {
    if (pinsInflight.get(cacheKey) === request) pinsInflight.delete(cacheKey);
  });
  pinsInflight.set(cacheKey, request);
  return request;
}

export interface UseMessagePinsResult {
  pins: MessagePin[];
  loading: boolean;
  mutating: boolean;
  error: string | null;
  pinMessage: (pin: CreateMessagePinInput) => Promise<MessagePin | null>;
  unpinMessage: (pin: MessagePin) => Promise<boolean>;
  clearError: () => void;
}

export function useMessagePins(
  serverId: string | null | undefined,
  sessionName: string | null | undefined,
  enabled = true,
  scope?: MessagePinsScope,
): UseMessagePinsResult {
  ensureAuthCleanup();
  const relayOrigin = scope?.externalRelayOrigin ?? null;
  const accountUserId = scope?.accountUserId;
  const cacheKey = serverId ? pinScopeKey(serverId, { externalRelayOrigin: relayOrigin, accountUserId }) : null;
  const activeCacheKeyRef = useRef<string | null>(cacheKey);
  activeCacheKeyRef.current = cacheKey;
  const [pins, setPins] = useState<MessagePin[]>([]);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled || !serverId || !cacheKey) {
      setPins((current) => current.length === 0 ? current : []);
      setLoading(false);
      return undefined;
    }
    let active = true;
    const generation = pinsCacheGeneration;
    const cached = pinsCache.get(cacheKey);
    setPins(cached ?? []);
    setLoading(!cached);
    void fetchSharedMessagePins(serverId, cacheKey).then((next) => {
      if (!active || generation !== pinsCacheGeneration || activeCacheKeyRef.current !== cacheKey) return;
      setPins(next);
      setError(null);
    }).catch((err) => {
      if (active && generation === pinsCacheGeneration && activeCacheKeyRef.current === cacheKey) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }).finally(() => {
      if (active && activeCacheKeyRef.current === cacheKey) setLoading(false);
    });
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ cacheKey?: string; serverId?: string; pins?: MessagePin[] }>).detail;
      if (detail?.cacheKey === cacheKey && Array.isArray(detail.pins)) {
        setPins(detail.pins);
        setError(null);
      }
    };
    window.addEventListener(MESSAGE_PINS_CHANGED_EVENT, handler);
    return () => {
      active = false;
      window.removeEventListener(MESSAGE_PINS_CHANGED_EVENT, handler);
    };
  }, [cacheKey, enabled, serverId]);

  const pinMessage = useCallback(async (pin: CreateMessagePinInput): Promise<MessagePin | null> => {
    if (!serverId || !sessionName || !cacheKey || mutating) return null;
    const generation = pinsCacheGeneration;
    const targetCacheKey = cacheKey;
    setMutating(true);
    setError(null);
    try {
      const saved = await saveMessagePin(serverId, sessionName, pin);
      if (generation !== pinsCacheGeneration) return null;
      const previous = pinsCache.get(targetCacheKey) ?? (activeCacheKeyRef.current === targetCacheKey ? pins : []);
      const next = [saved, ...previous.filter((candidate) => candidate.id !== saved.id)];
      if (activeCacheKeyRef.current === targetCacheKey) {
        setPins(next);
      }
      broadcastPinsChanged(targetCacheKey, serverId, next);
      return saved;
    } catch (err) {
      if (generation === pinsCacheGeneration && activeCacheKeyRef.current === targetCacheKey) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return null;
    } finally {
      if (activeCacheKeyRef.current === targetCacheKey || generation === pinsCacheGeneration) {
        setMutating(false);
      }
    }
  }, [cacheKey, mutating, pins, serverId, sessionName]);

  const unpinMessage = useCallback(async (pin: MessagePin): Promise<boolean> => {
    if (!serverId || !cacheKey || mutating) return false;
    const generation = pinsCacheGeneration;
    const targetCacheKey = cacheKey;
    setMutating(true);
    setError(null);
    try {
      await removeMessagePin(serverId, pin.id);
      if (generation !== pinsCacheGeneration) return false;
      const previous = pinsCache.get(targetCacheKey) ?? (activeCacheKeyRef.current === targetCacheKey ? pins : []);
      const next = previous.filter((candidate) => candidate.id !== pin.id);
      if (activeCacheKeyRef.current === targetCacheKey) {
        setPins(next);
      }
      broadcastPinsChanged(targetCacheKey, serverId, next);
      return true;
    } catch (err) {
      if (generation === pinsCacheGeneration && activeCacheKeyRef.current === targetCacheKey) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return false;
    } finally {
      if (activeCacheKeyRef.current === targetCacheKey || generation === pinsCacheGeneration) {
        setMutating(false);
      }
    }
  }, [cacheKey, mutating, pins, serverId]);

  return {
    pins,
    loading,
    mutating,
    error,
    pinMessage,
    unpinMessage,
    clearError: useCallback(() => setError(null), []),
  };
}
