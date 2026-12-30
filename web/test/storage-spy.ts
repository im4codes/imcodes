import { vi, type Mock } from 'vitest';

export type StorageMethodSpy<M extends 'getItem' | 'setItem'> = Mock<
  (...args: Parameters<Storage[M]>) => unknown
> & {
  mockRestore: () => void;
};

/**
 * Intercepts `getItem` or `setItem` reliably on BOTH:
 * - jsdom's real proxy-backed WebIDL `Storage` (where instance-level
 *   `vi.spyOn(localStorage, method)` is silently ignored), via a single
 *   `Storage.prototype[method]` spy routed strictly by `this === storage`; and
 * - plain own-property objects / `createMemoryStorage()` shims, via an
 *   instance-level spy.
 *
 * Pass multiple storages sharing `Storage.prototype` (e.g. `[localStorage,
 * sessionStorage]`) in one call so only one prototype spy is installed and
 * restoration never clobbers a sibling spy.
 */
export function spyOnStorageMethods<M extends 'getItem' | 'setItem'>(
  storages: readonly Storage[],
  method: M,
  override?: (
    storage: Storage,
    orig: (...args: Parameters<Storage[M]>) => ReturnType<Storage[M]>,
    ...args: Parameters<Storage[M]>
  ) => ReturnType<Storage[M]>,
): {
  spies: StorageMethodSpy<M>[];
  restore: () => void;
} {
  const recorders = storages.map(() => vi.fn<(...args: Parameters<Storage[M]>) => unknown>());
  const protoGroups = new Map<object, Map<Storage, number>>();
  const restoreFns: Array<() => void> = [];

  for (let i = 0; i < storages.length; i += 1) {
    const storage = storages[i]!;
    const recorder = recorders[i]!;
    const proto = Object.getPrototypeOf(storage) as Record<string, unknown> | null;
    const isInheritedProtoMethod = Boolean(
      proto
      && proto !== Object.prototype
      && typeof proto[method] === 'function'
      && !Object.prototype.hasOwnProperty.call(storage, method),
    );
    if (isInheritedProtoMethod && proto) {
      let group = protoGroups.get(proto);
      if (!group) {
        group = new Map<Storage, number>();
        protoGroups.set(proto, group);
      }
      group.set(storage, i);
    } else {
      const orig = storage[method];
      const origFn = (...args: Parameters<Storage[M]>): ReturnType<Storage[M]> =>
        (orig as (...a: Parameters<Storage[M]>) => ReturnType<Storage[M]>).apply(storage, args);
      const instanceSpy = vi.spyOn(storage, method as 'getItem').mockImplementation(
        function (this: Storage, ...args: unknown[]): string | null {
          const typedArgs = args as Parameters<Storage[M]>;
          recorder(...typedArgs);
          if (override) {
            return override(storage, origFn, ...typedArgs) as string | null;
          }
          return origFn(...typedArgs) as string | null;
        } as unknown as Storage['getItem'],
      );
      restoreFns.push(() => instanceSpy.mockRestore());
    }
  }

  for (const [proto, protoIndices] of protoGroups.entries()) {
    const protoRecord = proto as unknown as Storage;
    const protoOrig = protoRecord[method];
    const protoSpy = vi.spyOn(protoRecord, method as 'getItem').mockImplementation(
      function (this: Storage, ...args: unknown[]): string | null {
        const typedArgs = args as Parameters<Storage[M]>;
        const origFn = (...callArgs: Parameters<Storage[M]>): ReturnType<Storage[M]> =>
          (protoOrig as (...a: Parameters<Storage[M]>) => ReturnType<Storage[M]>).apply(this, callArgs);
        const idx = protoIndices.get(this);
        if (idx !== undefined) {
          recorders[idx]!(...typedArgs);
          if (override) {
            return override(this, origFn, ...typedArgs) as string | null;
          }
        }
        return origFn(...typedArgs) as string | null;
      } as unknown as Storage['getItem'],
    );
    restoreFns.push(() => protoSpy.mockRestore());
  }

  let restored = false;
  const restore = (): void => {
    if (restored) return;
    restored = true;
    for (let i = restoreFns.length - 1; i >= 0; i -= 1) {
      restoreFns[i]!();
    }
  };

  const spies: StorageMethodSpy<M>[] = recorders.map((recorder) => {
    const spy = recorder as StorageMethodSpy<M>;
    spy.mockRestore = restore;
    return spy;
  });

  return { spies, restore };
}

export function spyOnStorageSetItem(
  storage: Storage,
  override?: (orig: (key: string, value: string) => void, key: string, value: string) => void,
): StorageMethodSpy<'setItem'> {
  const { spies } = spyOnStorageMethods(
    [storage],
    'setItem',
    override ? (_s, orig, key, value) => override(orig, key, value) : undefined,
  );
  return spies[0]!;
}

export function spyOnStorageGetItem(
  storage: Storage,
  override?: (orig: (key: string) => string | null, key: string) => string | null,
): StorageMethodSpy<'getItem'> {
  const { spies } = spyOnStorageMethods(
    [storage],
    'getItem',
    override ? (_s, orig, key) => override(orig, key) : undefined,
  );
  return spies[0]!;
}
