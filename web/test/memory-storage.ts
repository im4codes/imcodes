const createMemoryStorage = (): Storage => {
  const store = new Map<string, string>();
  const target = {} as Storage;
  Object.defineProperties(target, {
    getItem: {
      value: (key: string) => (store.has(String(key)) ? store.get(String(key))! : null),
      configurable: true,
      writable: true,
    },
    setItem: {
      value: (key: string, value: string) => {
        store.set(String(key), String(value));
      },
      configurable: true,
      writable: true,
    },
    removeItem: {
      value: (key: string) => {
        store.delete(String(key));
      },
      configurable: true,
      writable: true,
    },
    clear: {
      value: () => {
        store.clear();
      },
      configurable: true,
      writable: true,
    },
    key: {
      value: (index: number) => Array.from(store.keys())[index] ?? null,
      configurable: true,
      writable: true,
    },
    length: {
      get: () => store.size,
      configurable: true,
    },
  });
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (Reflect.has(t, prop)) return Reflect.get(t, prop, receiver);
      if (typeof prop === 'string' && store.has(prop)) return store.get(prop);
      return undefined;
    },
    set(t, prop, value) {
      if (typeof prop === 'string' && !Reflect.has(t, prop)) {
        store.set(prop, String(value));
        return true;
      }
      return Reflect.set(t, prop, value);
    },
    has(t, prop) {
      return (typeof prop === 'string' && store.has(prop)) || Reflect.has(t, prop);
    },
    ownKeys() {
      return Array.from(store.keys());
    },
    getOwnPropertyDescriptor(t, prop) {
      if (typeof prop === 'string' && store.has(prop)) {
        return { enumerable: true, configurable: true, writable: true, value: store.get(prop) };
      }
      return Reflect.getOwnPropertyDescriptor(t, prop);
    },
    deleteProperty(t, prop) {
      if (typeof prop === 'string' && store.has(prop)) {
        store.delete(prop);
        return true;
      }
      return Reflect.deleteProperty(t, prop);
    },
  });
};

export function ensureJsdomStorage(prop: 'localStorage' | 'sessionStorage'): void {
  const current = globalThis[prop] as Storage | undefined;
  if (
    current
    && typeof current.getItem === 'function'
    && typeof current.setItem === 'function'
    && typeof current.removeItem === 'function'
    && typeof current.clear === 'function'
    && typeof current.key === 'function'
  ) {
    return;
  }
  Object.defineProperty(globalThis, prop, {
    value: createMemoryStorage(),
    writable: true,
    configurable: true,
  });
}

export function ensureJsdomWebLocks(): void {
  if (typeof navigator === 'undefined') return;
  if (navigator.locks && typeof navigator.locks.request === 'function') return;
  const heldExclusive = new Set<string>();
  const sharedCounts = new Map<string, number>();
  const tails = new Map<string, Promise<void>>();
  const locks = {
    request: async <T>(
      name: string,
      optionsOrCb: { signal?: AbortSignal; ifAvailable?: boolean; mode?: 'shared' | 'exclusive' } | ((lock: { name: string; mode: string } | null) => Promise<T>),
      maybeCb?: (lock: { name: string; mode: string } | null) => Promise<T>,
    ): Promise<T> => {
      const options = typeof optionsOrCb === 'function' ? undefined : optionsOrCb;
      const callback = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb!;
      const mode = options?.mode ?? 'exclusive';
      const signal = options?.signal;
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      if (options?.ifAvailable) {
        const busy = mode === 'exclusive'
          ? heldExclusive.has(name) || (sharedCounts.get(name) ?? 0) > 0
          : heldExclusive.has(name);
        if (busy) {
          return await callback(null);
        }
      }
      if (mode === 'shared' && !heldExclusive.has(name)) {
        sharedCounts.set(name, (sharedCounts.get(name) ?? 0) + 1);
        try {
          return await callback({ name, mode: 'shared' });
        } finally {
          const nextCount = (sharedCounts.get(name) ?? 1) - 1;
          if (nextCount <= 0) sharedCounts.delete(name);
          else sharedCounts.set(name, nextCount);
        }
      }
      const prev = tails.get(name) ?? Promise.resolve();
      let release!: () => void;
      const mine = new Promise<void>((resolve) => {
        release = resolve;
      });
      const next = prev.then(() => mine, () => mine);
      tails.set(name, next);
      try {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
          signal?.addEventListener('abort', onAbort, { once: true });
          void prev.then(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
        if (mode === 'exclusive') heldExclusive.add(name);
        else sharedCounts.set(name, (sharedCounts.get(name) ?? 0) + 1);
        return await callback({ name, mode });
      } finally {
        if (mode === 'exclusive') heldExclusive.delete(name);
        else {
          const nextCount = (sharedCounts.get(name) ?? 1) - 1;
          if (nextCount <= 0) sharedCounts.delete(name);
          else sharedCounts.set(name, nextCount);
        }
        release();
        if (tails.get(name) === next) {
          tails.delete(name);
        }
      }
    },
  };
  Object.defineProperty(navigator, 'locks', {
    value: locks,
    writable: true,
    configurable: true,
  });
}
