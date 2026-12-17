let nativeStartupRequests: Promise<void> | null = null;

export function getNativeStartupRequests(): Promise<void> | null {
  return nativeStartupRequests;
}

/** Keep cached UI effects from sending authenticated requests before Preferences resolves. */
export function holdNativeStartupRequests(): () => void {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  nativeStartupRequests = pending;
  return () => {
    if (nativeStartupRequests === pending) nativeStartupRequests = null;
    release();
  };
}
