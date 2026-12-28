export const OPENCODE_BUILTIN_PROVIDER_ID = 'opencode';
export const DEFAULT_EMBEDDED_CATALOG_WARMUP_MAX_WAIT_MS = 4_000;
export const DEFAULT_EMBEDDED_CATALOG_WARMUP_POLL_MS = 75;
export const EMBEDDED_CATALOG_LOCAL_PLUGIN_GRACE_MS = 1_500;

export interface OpenCodeCatalogWarmupClient {
  provider: {
    list: (input: { location: { directory: string } }) => Promise<{
      data?: ReadonlyArray<{ id?: string | null }> | null;
    } | null | undefined>;
  };
  model: {
    list: (input: { location: { directory: string } }) => Promise<{
      data?: ReadonlyArray<{ providerID?: string | null }> | null;
    } | null | undefined>;
  };
}

export interface WarmupOpenCodeEmbeddedCatalogOptions {
  directory: string;
  maxWaitMs?: number;
  pollMs?: number;
  graceMs?: number;
  signal: AbortSignal;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isFreeModelsDisabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const raw = env.OPENCODE_DISABLE_FREE_MODELS?.trim().toLowerCase() ?? '';
  return raw === '1' || raw === 'true';
}

type WarmupPollOutcome =
  | {
    kind: 'ok';
    providers: ReadonlyArray<{ id?: string | null }>;
    models: ReadonlyArray<{ providerID?: string | null }>;
  }
  | { kind: 'error' }
  | { kind: 'stop' };

function raceCatalogPoll(
  client: OpenCodeCatalogWarmupClient,
  location: { directory: string },
  remainingMs: number,
  signal: AbortSignal,
): Promise<WarmupPollOutcome> {
  if (remainingMs <= 0 || signal.aborted) {
    return Promise.resolve({ kind: 'stop' });
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal.removeEventListener('abort', onAbort);
    };

    const finish = (outcome: WarmupPollOutcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const onAbort = () => finish({ kind: 'stop' });
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => finish({ kind: 'stop' }), remainingMs);

    // Start both list calls and absorb any late settlement/rejection after timeout or abort.
    let rpcPromise: Promise<[
      { data?: ReadonlyArray<{ id?: string | null }> | null } | null | undefined,
      { data?: ReadonlyArray<{ providerID?: string | null }> | null } | null | undefined,
    ]>;
    try {
      rpcPromise = Promise.all([
        client.provider.list({ location }),
        client.model.list({ location }),
      ]);
    } catch {
      finish({ kind: 'error' });
      return;
    }

    rpcPromise.then(
      ([providersRes, modelsRes]) => {
        finish({
          kind: 'ok',
          providers: Array.isArray(providersRes?.data) ? providersRes.data : [],
          models: Array.isArray(modelsRes?.data) ? modelsRes.data : [],
        });
      },
      () => finish({ kind: 'error' }),
    );
  });
}

/**
 * Poll the embedded OpenCode host's provider & model catalogs until either:
 * - Both catalogs are non-empty AND (`OPENCODE_DISABLE_FREE_MODELS` is enabled OR the
 *   built-in `opencode` provider & at least one `opencode/*` model have registered), OR
 * - A bounded grace window (`graceMs`) elapses after the first non-empty catalog snapshot
 *   (so custom configs that explicitly disable `opencode` never block for `maxWaitMs`), OR
 * - `maxWaitMs` expires, `signal` aborts, or a list RPC throws (fail-open).
 *
 * Every in-flight poll races `min(deadline, firstNonEmptyAt + graceMs)` and `signal`,
 * cleaning up timers/listeners and safely absorbing late responses or rejections.
 */
export async function warmupOpenCodeEmbeddedCatalog(
  client: OpenCodeCatalogWarmupClient,
  options: WarmupOpenCodeEmbeddedCatalogOptions,
): Promise<void> {
  const now = options.now ?? Date.now;
  const sleepFn = options.sleep ?? abortableSleep;
  const env = options.env ?? process.env;
  const freeModelsDisabled = isFreeModelsDisabled(env);
  const maxWaitMs = Math.max(0, options.maxWaitMs ?? DEFAULT_EMBEDDED_CATALOG_WARMUP_MAX_WAIT_MS);
  const pollMs = Math.max(1, options.pollMs ?? DEFAULT_EMBEDDED_CATALOG_WARMUP_POLL_MS);
  const graceMs = Math.max(0, options.graceMs ?? EMBEDDED_CATALOG_LOCAL_PLUGIN_GRACE_MS);
  const warmupLocation = { directory: options.directory };
  const deadline = now() + maxWaitMs;
  let firstNonEmptyAt: number | null = null;

  const remainingBudget = (): number => {
    const effectiveDeadline = firstNonEmptyAt === null
      ? deadline
      : Math.min(deadline, firstNonEmptyAt + graceMs);
    return effectiveDeadline - now();
  };

  while (!options.signal.aborted) {
    const remainingBeforePoll = remainingBudget();
    if (remainingBeforePoll <= 0) break;

    const outcome = await raceCatalogPoll(client, warmupLocation, remainingBeforePoll, options.signal);
    if (outcome.kind !== 'ok') break;

    if (outcome.providers.length > 0 && outcome.models.length > 0) {
      if (freeModelsDisabled) break;
      const hasBuiltinProvider = outcome.providers.some((p) => p?.id === OPENCODE_BUILTIN_PROVIDER_ID);
      const hasBuiltinModel = outcome.models.some((m) => m?.providerID === OPENCODE_BUILTIN_PROVIDER_ID);
      if (hasBuiltinProvider && hasBuiltinModel) break;
      if (firstNonEmptyAt === null) {
        firstNonEmptyAt = now();
      }
    }

    if (options.signal.aborted) break;
    const remainingAfterPoll = remainingBudget();
    if (remainingAfterPoll <= 0) break;
    await sleepFn(Math.min(pollMs, remainingAfterPoll), options.signal);
  }
}
