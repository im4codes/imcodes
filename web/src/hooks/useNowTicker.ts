import { useEffect, useRef, useState } from 'preact/hooks';

type Listener = (value: number) => void;

type TickerStore = {
  now: number;
  timer: ReturnType<typeof setInterval> | null;
  rafId: number | null;
  listeners: Set<Listener>;
};

const stores = new Map<number, TickerStore>();
let visibilityListenerAttached = false;

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function hasAnyListeners(): boolean {
  for (const store of stores.values()) {
    if (store.listeners.size > 0) return true;
  }
  return false;
}

function getStore(intervalMs: number): TickerStore {
  let store = stores.get(intervalMs);
  if (!store) {
    store = {
      now: Date.now(),
      timer: null,
      rafId: null,
      listeners: new Set(),
    };
    stores.set(intervalMs, store);
  }
  return store;
}

function cancelPendingDispatch(store: TickerStore) {
  if (store.rafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(store.rafId);
  }
  store.rafId = null;
}

/**
 * In iOS 27 WebKit, updating 2+ composited `contain: strict; transform: translateZ(0)`
 * timer leaves in the same commit cycle invalidates the full-screen `position: fixed`
 * `<html>` backing layer on every tick. Dispatching the first listener immediately and
 * staggering remaining listeners one per animation frame keeps every timer accurate
 * at 1Hz while dropping root `<html>` repaints to zero.
 */
function dispatchTick(store: TickerStore, now: number) {
  cancelPendingDispatch(store);
  const queue = Array.from(store.listeners);
  if (queue.length === 0) return;

  const first = queue[0]!;
  if (store.listeners.has(first)) first(now);
  if (queue.length === 1) return;

  if (typeof requestAnimationFrame !== 'function' || isDocumentHidden()) {
    for (let i = 1; i < queue.length; i += 1) {
      const listener = queue[i]!;
      if (store.listeners.has(listener)) listener(now);
    }
    return;
  }

  let index = 1;
  const step = () => {
    store.rafId = null;
    if (isDocumentHidden() || store.listeners.size === 0) return;
    while (index < queue.length) {
      const listener = queue[index++]!;
      if (!store.listeners.has(listener)) continue;
      listener(store.now);
      break;
    }
    while (index < queue.length && !store.listeners.has(queue[index]!)) {
      index += 1;
    }
    if (index < queue.length) {
      store.rafId = requestAnimationFrame(step);
    }
  };
  store.rafId = requestAnimationFrame(step);
}

function startStore(intervalMs: number, store: TickerStore) {
  if (store.timer || store.listeners.size === 0 || isDocumentHidden()) return;
  store.now = Date.now();
  store.timer = setInterval(() => {
    store.now = Date.now();
    dispatchTick(store, store.now);
  }, intervalMs);
}

function stopStore(store: TickerStore) {
  if (!store.timer || store.listeners.size > 0) return;
  clearInterval(store.timer);
  store.timer = null;
  cancelPendingDispatch(store);
}

function pauseAllStores() {
  for (const store of stores.values()) {
    if (store.timer) {
      clearInterval(store.timer);
      store.timer = null;
    }
    cancelPendingDispatch(store);
  }
}

function handleVisibilityChange() {
  if (isDocumentHidden()) {
    pauseAllStores();
    return;
  }
  const now = Date.now();
  for (const [intervalMs, store] of stores.entries()) {
    if (store.listeners.size === 0) continue;
    store.now = now;
    dispatchTick(store, now);
    startStore(intervalMs, store);
  }
}

function syncVisibilityListener() {
  if (typeof document === 'undefined') return;
  const needed = hasAnyListeners();
  if (needed && !visibilityListenerAttached) {
    document.addEventListener('visibilitychange', handleVisibilityChange);
    visibilityListenerAttached = true;
  } else if (!needed && visibilityListenerAttached) {
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    visibilityListenerAttached = false;
  }
}

export function useNowTicker(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  const wasActiveRef = useRef(active);
  const currentNow = active && !wasActiveRef.current ? Date.now() : now;
  wasActiveRef.current = active;

  useEffect(() => {
    if (!active) {
      return undefined;
    }

    const store = getStore(intervalMs);
    const listener: Listener = (value) => setNow(value);
    store.listeners.add(listener);
    syncVisibilityListener();
    // Start BEFORE seeding: a store whose last listener left keeps its final
    // `now` forever, so seeding from it first would render one frame of an
    // arbitrarily stale time — visible as a nonsense elapsed value on anything
    // that counts up from a timestamp. `startStore` refreshes `now` when it was
    // stopped; when hidden, seed a fresh timestamp without running an interval.
    if (isDocumentHidden()) {
      const fresh = Date.now();
      store.now = fresh;
      setNow(fresh);
    } else {
      startStore(intervalMs, store);
      setNow(Date.now());
    }

    return () => {
      store.listeners.delete(listener);
      stopStore(store);
      syncVisibilityListener();
    };
  }, [active, intervalMs]);

  return currentNow;
}
