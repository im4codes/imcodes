import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CODEX_MODEL_IDS, selectLatestCodexSolModel } from '../shared/models/options.js';
import { getCodexHome } from '../util/codex-rollout-path.js';
import { killProcessTree } from '../util/kill-process-tree.js';
import { spawnWithLinuxOomProtection } from '../util/linux-oom-score.js';
import type { ProviderQuotaMeta } from '../../shared/provider-quota.js';
import { formatProviderQuotaLabel } from '../../shared/provider-quota.js';
import { isMeaningfulCodexCreditsPayload } from '../../shared/codex-credit-history.js';
import { getContextStoreClient } from '../store/context-store-worker-client.js';
import { normalizeSupportedEffortLevels, type TransportEffortLevel } from '../../shared/effort-levels.js';

const CACHE_TTL_MS = 30_000;
const APP_SERVER_TIMEOUT_MS = 5_000;
const MODELS_CACHE_FILE_TTL_MS = 30_000;

export interface CodexModelInfo {
  id: string;
  name?: string;
  supportsReasoningEffort?: boolean;
  supportedEffortLevels?: TransportEffortLevel[];
  isDefault?: boolean;
}

export interface CodexRuntimeConfig {
  planLabel?: string;
  quotaLabel?: string;
  quotaUsageLabel?: string;
  quotaMeta?: ProviderQuotaMeta;
  /** Pay-as-you-go usage credit balance (bought once the plan's included quota runs out). Decimal string, e.g. "12.50". */
  creditsBalance?: string;
  creditsHasCredits?: boolean;
  creditsUnlimited?: boolean;
  availableModels?: string[];
  models?: CodexModelInfo[];
  defaultModel?: string;
  modelCatalogSource?: 'live' | 'static-fallback';
  isAuthenticated?: boolean;
  probeError?: string;
}

type CodexRuntimeConfigOptions = boolean | {
  force?: boolean;
  probe?: boolean;
  useFileCatalogOnCold?: boolean;
};

interface RateLimitWindow {
  usedPercent?: number;
  windowDurationMins?: number;
  resetsAt?: number;
}

/**
 * The pay-as-you-go usage credit balance sub-object the codex backend nests
 * under `rateLimits` — DIFFERENT from `rateLimitResetCredits`
 * (shared/codex-reset-credits.ts), which force-resets the 5h/weekly window
 * early rather than being a spendable balance. Verified against the live
 * `account/rateLimits/read` app-server RPC response shape.
 */
interface RateLimitCredits {
  hasCredits?: boolean;
  unlimited?: boolean;
  balance?: string;
}

interface RateLimitSnapshot {
  primary?: RateLimitWindow | null;
  secondary?: RateLimitWindow | null;
  planType?: string | null;
  credits?: RateLimitCredits | null;
}

function capitalize(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function fallbackCodexModels(): CodexModelInfo[] {
  return CODEX_MODEL_IDS.map((id, index) => ({
    id,
    ...(index === 0 ? { isDefault: true } : {}),
  }));
}

function decodeJwtPayload(token: string | undefined): Record<string, unknown> | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    const decoded = Buffer.from(normalized + padding, 'base64').toString('utf8');
    return JSON.parse(decoded) as Record<string, unknown>;
  } catch {
    return null;
  }
}

interface CodexAuthFileState {
  planType?: string;
  hasAuthCredentials: boolean;
}

interface CodexAccountReadResult {
  account?: Record<string, unknown> | null;
  requiresOpenaiAuth?: boolean;
}

function hasNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasRealCodexRateLimits(snapshot: RateLimitSnapshot | null | undefined): boolean {
  if (!snapshot || typeof snapshot !== 'object') return false;
  if (hasNonEmptyString(snapshot.planType)) return true;
  if (snapshot.primary != null || snapshot.secondary != null) return true;
  if (isMeaningfulCodexCreditsPayload(snapshot.credits)) return true;
  return false;
}

async function readCodexAuthFileState(codexHome: string = join(homedir(), '.codex')): Promise<CodexAuthFileState> {
  try {
    const raw = await readFile(join(codexHome, 'auth.json'), 'utf8');
    const parsed = JSON.parse(raw) as {
      tokens?: { access_token?: unknown; id_token?: unknown };
      access_token?: unknown;
      id_token?: unknown;
      OPENAI_API_KEY?: unknown;
      CODEX_API_KEY?: unknown;
    };
    const tokenCandidates = [
      parsed.tokens?.access_token,
      parsed.tokens?.id_token,
      parsed.access_token,
      parsed.id_token,
    ];
    const hasAuthCredentials = tokenCandidates.some(hasNonEmptyString)
      || hasNonEmptyString(parsed.OPENAI_API_KEY)
      || hasNonEmptyString(parsed.CODEX_API_KEY);
    let planType: string | undefined;
    for (const token of tokenCandidates) {
      if (!hasNonEmptyString(token)) continue;
      const payload = decodeJwtPayload(token);
      const auth = payload?.['https://api.openai.com/auth'];
      if (!auth || typeof auth !== 'object') continue;
      const rawPlan = (auth as { chatgpt_plan_type?: unknown }).chatgpt_plan_type;
      if (typeof rawPlan === 'string' && rawPlan.trim()) {
        planType = rawPlan.trim();
        break;
      }
    }
    return { ...(planType ? { planType } : {}), hasAuthCredentials };
  } catch {
    return { hasAuthCredentials: false };
  }
}

export function detectCodexAuthenticated(params: {
  authFile: CodexAuthFileState;
  env?: NodeJS.ProcessEnv;
  rateLimits?: RateLimitSnapshot | null;
  accountProbe?: CodexAccountReadResult | null;
}): boolean {
  const env = params.env ?? process.env;
  const { authFile, rateLimits, accountProbe } = params;
  const hasEnvApiKey = hasNonEmptyString(env.OPENAI_API_KEY) || hasNonEmptyString(env.CODEX_API_KEY);

  // Valid local credentials or live account-scoped rate limits must never be
  // overridden by a stale singleton whose auth refresh is deferred.
  if (authFile.hasAuthCredentials) return true;
  if (hasEnvApiKey) return true;
  if (hasNonEmptyString(authFile.planType)) return true;
  if (hasRealCodexRateLimits(rateLimits)) return true;
  if (accountProbe && typeof accountProbe === 'object') {
    if (accountProbe.account != null) return true;
    if (accountProbe.requiresOpenaiAuth === false) return true;
    if (accountProbe.account == null && accountProbe.requiresOpenaiAuth === true) {
      return false;
    }
  }
  return false;
}

function buildQuotaDisplay(snapshot: RateLimitSnapshot | null | undefined): Pick<CodexRuntimeConfig, 'quotaLabel' | 'quotaMeta'> {
  const quotaLabel = formatProviderQuotaLabel(snapshot);
  return {
    ...(quotaLabel ? { quotaLabel } : {}),
    ...(snapshot ? { quotaMeta: { primary: snapshot.primary ?? undefined, secondary: snapshot.secondary ?? undefined } } : {}),
  };
}

/**
 * Pull the pay-as-you-go credit balance out of a rate-limit snapshot, if the
 * codex backend reported one (older/unauthenticated states omit it).
 */
function buildCreditsDisplay(
  snapshot: RateLimitSnapshot | null | undefined,
): Pick<CodexRuntimeConfig, 'creditsBalance' | 'creditsHasCredits' | 'creditsUnlimited'> {
  const credits = snapshot?.credits;
  if (!isMeaningfulCodexCreditsPayload(credits)) return {};
  return {
    creditsBalance: credits.balance,
    creditsHasCredits: credits.hasCredits,
    creditsUnlimited: credits.unlimited,
  };
}

const FIVE_HOUR_WINDOW_MINS = 5 * 60;
const WEEKLY_WINDOW_MINS = 7 * 24 * 60;
const WINDOW_DURATION_TOLERANCE_MINS = 15;

/**
 * Find the window matching `targetDurationMins` (5h or 7d) among `primary`/
 * `secondary` and return its "percent left". `primary`/`secondary` are NOT a
 * reliable positional (5h, weekly) pair — verified against the real
 * `account/rateLimits/read` response, whose top-level `rateLimits.primary`
 * can itself be the 7d window with `secondary: null` once the 5h window
 * stops being reported for that limitId. `windowDurationMins` is the only
 * trustworthy signal for which window is which.
 */
function findWindowLeftPercent(snapshot: RateLimitSnapshot | null | undefined, targetDurationMins: number): number | undefined {
  for (const window of [snapshot?.primary, snapshot?.secondary]) {
    if (!window || typeof window.windowDurationMins !== 'number' || typeof window.usedPercent !== 'number') continue;
    if (Math.abs(window.windowDurationMins - targetDurationMins) <= WINDOW_DURATION_TOLERANCE_MINS) {
      return 100 - window.usedPercent;
    }
  }
  return undefined;
}

/**
 * Generic codex `app-server` JSON-RPC caller: spawn `codex app-server`, perform
 * the `initialize` (id=1) → `initialized` handshake, invoke `method` (id=2) with
 * optional params, and resolve with `pickResult(response)` for the id=2 reply.
 * Resolves `undefined` on timeout, spawn/stdin error, close-before-reply, or
 * when `pickResult` returns `undefined`. Codex owns token load/refresh, so we
 * never touch the OAuth token here. Shared by every app-server read/write so the
 * handshake + lifecycle guards live in exactly one place.
 */
export async function callCodexAppServerMethod<T>(
  method: string,
  params: Record<string, unknown> | undefined,
  pickResult: (msg: Record<string, any>) => T | undefined,
): Promise<T | undefined> {
  return await new Promise<T | undefined>((resolve) => {
    const child = spawnWithLinuxOomProtection('codex', ['app-server'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });

    let settled = false;
    let stdoutBuffer = '';
    let initialized = false;
    const requestId = 2;

    const killTree = () => {
      void killProcessTree(child);
    };

    const finish = (value: T | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      killTree();
      resolve(value);
    };

    const timeout = setTimeout(() => finish(undefined), APP_SERVER_TIMEOUT_MS);

    const safeWriteStdin = (payload: string) => {
      try {
        child.stdin.write(payload);
      } catch {
        finish(undefined);
      }
    };

    child.stdin.on('error', () => finish(undefined));
    child.on('error', () => finish(undefined));
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk.toString('utf8');
      while (true) {
        const nl = stdoutBuffer.indexOf('\n');
        if (nl < 0) break;
        const line = stdoutBuffer.slice(0, nl).trim();
        stdoutBuffer = stdoutBuffer.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as Record<string, any>;
          if (msg.id === 1 && msg.result && !initialized) {
            initialized = true;
            safeWriteStdin(JSON.stringify({ method: 'initialized' }) + '\n');
            safeWriteStdin(JSON.stringify({ method, id: requestId, ...(params ? { params } : {}) }) + '\n');
            continue;
          }
          if (msg.id === requestId) {
            finish(pickResult(msg));
            return;
          }
        } catch {
          // ignore malformed lines
        }
      }
    });

    child.on('close', () => {
      if (!settled) finish(undefined);
    });

    safeWriteStdin(JSON.stringify({
      method: 'initialize',
      id: 1,
      params: {
        clientInfo: {
          name: 'imcodes',
          title: 'IM Codes',
          version: '0.1.0',
        },
        capabilities: {
          experimentalApi: true,
        },
      },
    }) + '\n');
  });
}

async function readCodexRateLimitsViaAppServer(): Promise<RateLimitSnapshot | undefined> {
  return callCodexAppServerMethod(
    'account/rateLimits/read',
    undefined,
    (msg) => (msg.result?.rateLimits as RateLimitSnapshot | undefined),
  );
}

async function readCodexAccountViaAppServer(): Promise<CodexAccountReadResult | undefined> {
  return callCodexAppServerMethod(
    'account/read',
    { refreshToken: false },
    (msg) => {
      if (!msg.result || typeof msg.result !== 'object') return undefined;
      return msg.result as CodexAccountReadResult;
    },
  );
}

async function readCodexModelsViaAppServer(): Promise<CodexModelInfo[] | undefined> {
  return await new Promise<CodexModelInfo[] | undefined>((resolve) => {
    const child = spawnWithLinuxOomProtection('codex', ['app-server'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });

    let settled = false;
    let stdoutBuffer = '';
    let initialized = false;
    let nextRequestId = 2;
    let activeRequestId = nextRequestId;
    let nextCursor: string | null = null;
    const discovered: CodexModelInfo[] = [];
    const seen = new Set<string>();

    const killTree = () => {
      void killProcessTree(child);
    };

    const finish = (value: CodexModelInfo[] | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      killTree();
      resolve(value);
    };

    const timeout = setTimeout(() => finish(undefined), APP_SERVER_TIMEOUT_MS);

    const safeWriteStdin = (payload: string) => {
      try {
        child.stdin.write(payload);
      } catch {
        finish(undefined);
      }
    };

    const writeModelList = () => {
      activeRequestId = nextRequestId++;
      safeWriteStdin(JSON.stringify({
        method: 'model/list',
        id: activeRequestId,
        params: {
          includeHidden: false,
          limit: 100,
          ...(nextCursor ? { cursor: nextCursor } : {}),
        },
      }) + '\n');
    };

    child.stdin.on('error', () => finish(undefined));
    child.on('error', () => finish(undefined));
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk.toString('utf8');
      while (true) {
        const nl = stdoutBuffer.indexOf('\n');
        if (nl < 0) break;
        const line = stdoutBuffer.slice(0, nl).trim();
        stdoutBuffer = stdoutBuffer.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as Record<string, any>;
          if (msg.id === 1 && msg.result && !initialized) {
            initialized = true;
            safeWriteStdin(JSON.stringify({ method: 'initialized' }) + '\n');
            writeModelList();
            continue;
          }
          if (msg.id === activeRequestId && Array.isArray(msg.result?.data)) {
            for (const entry of msg.result.data as Array<Record<string, unknown>>) {
              const modelId = typeof entry.model === 'string' && entry.model.trim()
                ? entry.model.trim()
                : typeof entry.id === 'string' && entry.id.trim()
                  ? entry.id.trim()
                  : '';
              if (!modelId || seen.has(modelId)) continue;
              seen.add(modelId);
              const supportedEffortLevels = normalizeSupportedEffortLevels(entry.supportedReasoningEfforts);
              discovered.push({
                id: modelId,
                ...(typeof entry.displayName === 'string' && entry.displayName.trim()
                  ? { name: entry.displayName.trim() }
                  : {}),
                ...(supportedEffortLevels
                  ? {
                    supportsReasoningEffort: true,
                    supportedEffortLevels,
                  }
                  : {}),
                ...(entry.isDefault === true ? { isDefault: true } : {}),
              });
            }
            nextCursor = typeof msg.result?.nextCursor === 'string' && msg.result.nextCursor.trim()
              ? msg.result.nextCursor.trim()
              : null;
            if (nextCursor) {
              writeModelList();
              continue;
            }
            finish(discovered);
            return;
          }
        } catch {
          // ignore malformed lines
        }
      }
    });

    child.on('close', () => {
      if (!settled) finish(undefined);
    });

    safeWriteStdin(JSON.stringify({
      method: 'initialize',
      id: 1,
      params: {
        clientInfo: {
          name: 'imcodes',
          title: 'IM Codes',
          version: '0.1.0',
        },
        capabilities: {
          experimentalApi: true,
        },
      },
    }) + '\n');
  });
}

let cache: { expiresAt: number; value: CodexRuntimeConfig; hasLiveCatalog: boolean; codexHome: string } | null = null;

// ──────────────────────────────────────────────────────────────────────────
// Per-model `base_instructions` lookup
//
// codex CLI persists the upstream model catalog (including the full
// per-model `base_instructions` system prompt) to `~/.codex/models_cache.json`
// after the first successful auth. Each prompt is 12–22 KB of carefully
// tuned content that codex normally injects on its end when talking to
// the OpenAI Responses API.
//
// Starting with codex CLI 0.125 + the OpenAI Responses API protocol change
// of April 2026, the daemon-side JSON-RPC `thread/start` path (and the
// `session_startup_prewarm` it triggers) no longer auto-fills `instructions`
// from the embedded catalog. Sending a thread/start without an explicit
// `baseInstructions` field results in:
//
//   {"type":"error","status":400,"error":{"type":"invalid_request_error",
//     "message":"Instructions are required"}}
//
// Reading the prompt from this cache lets us forward the exact per-model
// prompt codex itself would have used, with no quality regression for
// catalog models. For unknown / third-party providers (e.g. minimax via
// `wire_api = "responses"`) the cache won't have a matching slug — the
// caller falls back to its provider-neutral default.
// ──────────────────────────────────────────────────────────────────────────

interface ModelsCacheData {
  /** slug → base instructions (legacy `base_instructions` or `model_messages.instructions_template`) */
  map: Map<string, string>;
  /** Slugs in the order codex CLI listed them (newest first by convention). */
  order: string[];
  /** Visible catalog models from `~/.codex/models_cache.json` for cold-daemon passive reads. */
  models: CodexModelInfo[];
}

const modelsFileCache = new Map<string, { expiresAt: number; data: ModelsCacheData }>();

async function loadCodexModelsCache(
  cachePath: string = join(homedir(), '.codex', 'models_cache.json'),
): Promise<ModelsCacheData> {
  const now = Date.now();
  const cachedEntry = modelsFileCache.get(cachePath);
  if (cachedEntry && cachedEntry.expiresAt > now) {
    return cachedEntry.data;
  }
  const map = new Map<string, string>();
  const order: string[] = [];
  const models: CodexModelInfo[] = [];
  const seenModels = new Set<string>();
  try {
    const raw = await readFile(cachePath, 'utf8');
    const parsed = JSON.parse(raw) as {
      models?: Array<{
        slug?: unknown;
        display_name?: unknown;
        visibility?: unknown;
        supported_in_api?: unknown;
        supported_reasoning_levels?: unknown;
        base_instructions?: unknown;
        model_messages?: { instructions_template?: unknown } | null;
      }>;
    };
    for (const entry of Array.isArray(parsed.models) ? parsed.models : []) {
      if (!entry || typeof entry !== 'object') continue;
      const rawSlug = typeof entry.slug === 'string' ? entry.slug.trim() : '';
      const slug = rawSlug.toLowerCase();
      const legacyBase = typeof entry.base_instructions === 'string' && entry.base_instructions.trim().length > 0
        ? entry.base_instructions
        : '';
      const modelMessages = entry.model_messages && typeof entry.model_messages === 'object'
        ? entry.model_messages
        : undefined;
      const templateBase = typeof modelMessages?.instructions_template === 'string'
        && modelMessages.instructions_template.trim().length > 0
        ? modelMessages.instructions_template
        : '';
      const instructions = legacyBase || templateBase;
      if (slug && instructions.length > 0 && !map.has(slug)) {
        map.set(slug, instructions);
        order.push(slug);
      }
      if (
        rawSlug
        && !seenModels.has(slug)
        && entry.visibility !== 'hide'
      ) {
        seenModels.add(slug);
        const rawEfforts = Array.isArray(entry.supported_reasoning_levels)
          ? entry.supported_reasoning_levels.map((item) => (
            typeof item === 'string'
              ? item
              : (item && typeof item === 'object' ? (item as { effort?: unknown }).effort : undefined)
          ))
          : undefined;
        const supportedEffortLevels = normalizeSupportedEffortLevels(rawEfforts);
        models.push({
          id: rawSlug,
          ...(typeof entry.display_name === 'string' && entry.display_name.trim()
            ? { name: entry.display_name.trim() }
            : {}),
          ...(supportedEffortLevels
            ? {
              supportsReasoningEffort: true,
              supportedEffortLevels,
            }
            : {}),
        });
      }
    }
  } catch {
    // Missing file / parse error → empty map; caller falls back.
  }
  const data: ModelsCacheData = { map, order, models };
  modelsFileCache.set(cachePath, { expiresAt: now + MODELS_CACHE_FILE_TTL_MS, data });
  return data;
}

/**
 * Returns the `base_instructions` codex CLI itself would inject for `model`,
 * sourced from `~/.codex/models_cache.json`.
 *
 * Resolution order, designed to stay safe across model bumps:
 *
 *   1. Exact slug match (case-insensitive). Best case — full per-model prompt.
 *   2. If the model isn't in the cache (e.g. user picked a brand-new
 *      `gpt-5.6` that codex CLI hasn't yet refreshed catalog for, or local
 *      cache is stale), fall through to **the newest known prompt** in the
 *      cache (`models[0]` — codex orders newest first). Better to use last
 *      version's prompt than a 200-char generic fallback that loses 21 KB
 *      of carefully tuned content.
 *   3. Returns `undefined` only when the cache file itself is missing or
 *      contains no usable entries — at which point the caller will use a
 *      provider-neutral default.
 */
export async function getCodexBaseInstructions(model: string | undefined): Promise<string | undefined> {
  const { map, order } = await loadCodexModelsCache();
  if (model) {
    const exact = map.get(model.trim().toLowerCase());
    if (exact) return exact;
  }
  // Unknown model OR no model selected → use the most recently published
  // prompt we have on disk. codex's models_cache.json lists the active /
  // primary model first, so order[0] is the safest known prompt.
  if (order.length > 0) {
    const newest = map.get(order[0]!);
    if (newest) return newest;
  }
  return undefined;
}

async function readCodexRateLimitsViaSingleton(): Promise<RateLimitSnapshot | undefined> {
  try {
    const { getProvider } = await import('./provider-registry.js');
    const provider = getProvider('codex-sdk');
    if (!provider) return undefined;
    const asCodex = provider as unknown as { readRateLimits?: () => Promise<Record<string, unknown> | undefined> };
    if (typeof asCodex.readRateLimits !== 'function') return undefined;
    const payload = await asCodex.readRateLimits();
    return payload as RateLimitSnapshot | undefined;
  } catch {
    return undefined;
  }
}

async function readCodexAccountViaSingleton(): Promise<CodexAccountReadResult | undefined> {
  try {
    const { getProvider } = await import('./provider-registry.js');
    const provider = getProvider('codex-sdk');
    if (!provider) return undefined;
    const asCodex = provider as unknown as { readAccount?: () => Promise<CodexAccountReadResult | undefined> };
    if (typeof asCodex.readAccount !== 'function') return undefined;
    return await asCodex.readAccount();
  } catch {
    return undefined;
  }
}

async function readCodexModelsViaSingleton(): Promise<CodexModelInfo[] | undefined> {
  try {
    const { getProvider } = await import('./provider-registry.js');
    const provider = getProvider('codex-sdk');
    if (!provider) return undefined;
    const asCodex = provider as unknown as { readModelList?: () => Promise<CodexModelInfo[] | undefined> };
    if (typeof asCodex.readModelList !== 'function') return undefined;
    return await asCodex.readModelList();
  } catch {
    return undefined;
  }
}

export async function getCodexRuntimeConfig(options: CodexRuntimeConfigOptions = false): Promise<CodexRuntimeConfig> {
  const force = typeof options === 'boolean' ? options : options.force === true;
  const probe = typeof options === 'boolean' ? true : options.probe !== false;
  const useFileCatalogOnCold = typeof options === 'object' && options.useFileCatalogOnCold === true;
  const codexHome = getCodexHome(process.env);
  const now = Date.now();
  if (!force && cache && cache.expiresAt > now && (!useFileCatalogOnCold || (cache.hasLiveCatalog && cache.codexHome === codexHome))) {
    return cache.value;
  }
  if (!probe && cache && (!useFileCatalogOnCold || (cache.hasLiveCatalog && cache.codexHome === codexHome))) {
    return cache.value;
  }

  const authFile = await readCodexAuthFileState(codexHome).catch(() => ({ hasAuthCredentials: false } as CodexAuthFileState));
  const authPlanType = authFile.planType;
  if (!probe) {
    // Never store this cold-start fallback in `cache`: live readers (the model
    // picker via provider.listModels) trust `cache` within its TTL, and the
    // frequent passive session-list/sub-session hydration would otherwise keep
    // replacing the real app-server catalog with this static/file snapshot.
    const cachedFileCatalog = useFileCatalogOnCold
      ? await loadCodexModelsCache(join(codexHome, 'models_cache.json'))
        .then((data) => data.models)
        .catch(() => [] as CodexModelInfo[])
      : [];
    const hasFileCatalog = cachedFileCatalog.length > 0;
    const models = hasFileCatalog ? cachedFileCatalog : fallbackCodexModels();
    const defaultModel = hasFileCatalog
      ? selectLatestCodexSolModel(models)
      : (models.find((model) => model.isDefault)?.id ?? models[0]?.id);
    return {
      ...(authPlanType ? { planLabel: capitalize(authPlanType) } : {}),
      availableModels: models.map((model) => model.id),
      models,
      ...(defaultModel ? { defaultModel } : {}),
      modelCatalogSource: hasFileCatalog ? 'live' : 'static-fallback',
    };
  }

  let discoveredModels: CodexModelInfo[] | undefined;
  let modelProbeError: string | undefined;
  try {
    discoveredModels = (await readCodexModelsViaSingleton())
      ?? await readCodexModelsViaAppServer();
  } catch (err) {
    modelProbeError = err instanceof Error ? err.message : String(err);
  }
  const rateLimits = (await readCodexRateLimitsViaSingleton())
    ?? await readCodexRateLimitsViaAppServer().catch(() => undefined);
  const planLabel = capitalize((rateLimits?.planType ?? authPlanType ?? undefined) || undefined);
  const quotaDisplay = buildQuotaDisplay(rateLimits);
  const creditsDisplay = buildCreditsDisplay(rateLimits);
  // This function only runs on a real (non-cached) refresh — the CACHE_TTL_MS
  // gate above already throttles every caller to at most once per 30s, so no
  // separate poll loop is needed to keep the local history reasonably dense.
  // Dispatched through the async context-store worker client (never the
  // synchronous context-store.js export directly — see
  // scripts/lint-no-sync-context-store.mjs) and never awaited: best-effort
  // telemetry that must never block or throw into this hot path.
  if (isMeaningfulCodexCreditsPayload(rateLimits?.credits)) {
    void getContextStoreClient().run('recordCodexCreditSnapshot', [{
      planType: rateLimits?.planType ?? undefined,
      balance: rateLimits!.credits!.balance,
      hasCredits: rateLimits!.credits!.hasCredits,
      unlimited: rateLimits!.credits!.unlimited,
      fiveHourLeftPercent: findWindowLeftPercent(rateLimits, FIVE_HOUR_WINDOW_MINS),
      weeklyLeftPercent: findWindowLeftPercent(rateLimits, WEEKLY_WINDOW_MINS),
    }]).catch(() => {});
  }
  const hasLiveCatalog = Boolean(discoveredModels && discoveredModels.length > 0);
  const hasLocalAuthEvidence = authFile.hasAuthCredentials
    || hasNonEmptyString(process.env.OPENAI_API_KEY)
    || hasNonEmptyString(process.env.CODEX_API_KEY)
    || hasNonEmptyString(authFile.planType)
    || hasRealCodexRateLimits(rateLimits);
  const accountProbe = !hasLocalAuthEvidence
    ? ((await readCodexAccountViaSingleton()) ?? await readCodexAccountViaAppServer().catch(() => undefined))
    : undefined;
  const isAuthenticated = detectCodexAuthenticated({
    authFile,
    env: process.env,
    rateLimits,
    accountProbe,
  });
  const models = hasLiveCatalog ? discoveredModels! : fallbackCodexModels();
  const defaultModel = models.find((model) => model.isDefault)?.id ?? models[0]?.id;
  const value: CodexRuntimeConfig = {
    ...(planLabel ? { planLabel } : {}),
    ...quotaDisplay,
    ...creditsDisplay,
    availableModels: models.map((model) => model.id),
    models,
    ...(defaultModel ? { defaultModel } : {}),
    modelCatalogSource: hasLiveCatalog ? 'live' : 'static-fallback',
    isAuthenticated,
    ...(modelProbeError ? { probeError: modelProbeError } : {}),
  };
  cache = { expiresAt: now + CACHE_TTL_MS, value, hasLiveCatalog, codexHome };
  return value;
}
