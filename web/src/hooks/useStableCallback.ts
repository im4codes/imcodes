import { useRef } from 'preact/hooks';

// Module-scope wrapper factory: `fn` is never in `makeStableInvoker`'s lexical
// scope, so the returned callback cannot capture either `useStableCallback`'s
// initial `fn` parameter or the caller component's JSLexicalEnvironment.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeStableInvoker<T extends (...args: any[]) => any>(
  ref: { current: T | undefined },
): T {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((...args: any[]) => ref.current?.(...args)) as T;
}

/**
 * Give a callback a permanently stable identity without ever calling a stale
 * closure or retaining prior render lexical environments.
 *
 * `ChatView` is memoized so that an open window costs nothing while its own
 * session is quiet. Storing the latest function in a ref and exposing a fixed
 * module-scope invoker keeps the identity constant while always dispatching to
 * the current closure and allowing prior render environments to be GC'd.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useStableCallback<T extends (...args: any[]) => any>(fn: T): T;
export function useStableCallback<A extends unknown[], R>(
  fn: ((...args: A) => R) | undefined,
): (...args: A) => R | undefined;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useStableCallback<T extends (...args: any[]) => any>(
  fn: T | undefined,
): T {
  const fnRef = useRef<T | undefined>(fn);
  // Assigned during render on purpose: the wrapper must dispatch to the closure
  // from the render that is committing, not the one from the previous commit.
  fnRef.current = fn;
  const invokerRef = useRef<T | null>(null);
  if (invokerRef.current === null) {
    invokerRef.current = makeStableInvoker(fnRef);
  }
  return invokerRef.current;
}
