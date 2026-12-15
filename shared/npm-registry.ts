import {
  INSTALLER_CONFIG_BASENAME,
  INSTALLER_MIRROR_NPM_REGISTRY,
  INSTALLER_OFFICIAL_NPM_REGISTRY,
  normalizeRegistryBase,
  pickUpgradeRegistry,
} from './installer-contract.js';

export const OFFICIAL_NPM_REGISTRY = INSTALLER_OFFICIAL_NPM_REGISTRY;
export const TENCENT_NPM_MIRROR_REGISTRY = INSTALLER_MIRROR_NPM_REGISTRY;

export const NPM_REGISTRY_ENV_KEYS = {
  IMCODES_NPM_REGISTRY: 'IMCODES_NPM_REGISTRY',
  NPM_CONFIG_REGISTRY: 'npm_config_registry',
  NPM_CONFIG_REGISTRY_UPPER: 'NPM_CONFIG_REGISTRY',
} as const;

export const NPM_REGISTRY_ALIASES = {
  TENCENT: 'tencent',
  MIRROR: 'mirror',
  OFFICIAL: 'official',
} as const;

export {
  INSTALLER_CONFIG_BASENAME,
  normalizeRegistryBase,
  pickUpgradeRegistry,
};

const CHINESE_LOCALE_RE = /(?:^|[_-])(?:zh|hans|cn)(?:$|[_.-])/i;
const CHINESE_TIMEZONES = new Set([
  'Asia/Shanghai',
  'Asia/Chongqing',
  'Asia/Harbin',
  'Asia/Urumqi',
  'PRC',
]);

export interface ResolveNpmRegistryOptions {
  env?: Readonly<Record<string, string | undefined>>;
  configRegistry?: unknown;
  ambientRegistry?: unknown;
  locale?: string;
  timeZone?: string;
  preferMirror?: boolean;
}

export interface NpmRegistryPlan {
  primary: string;
  fallback: string;
  candidates: readonly string[];
  explicit: boolean;
  shouldInjectChildEnv: boolean;
}

export function getNonEmptyEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  targetKey: string,
): string | undefined {
  const exact = env[targetKey];
  if (typeof exact === 'string' && exact.trim().length > 0) return exact;
  const upper = targetKey.toUpperCase();
  if (upper !== targetKey) {
    const upperVal = env[upper];
    if (typeof upperVal === 'string' && upperVal.trim().length > 0) return upperVal;
  }
  const lower = targetKey.toLowerCase();
  if (lower !== targetKey && lower !== upper) {
    const lowerVal = env[lower];
    if (typeof lowerVal === 'string' && lowerVal.trim().length > 0) return lowerVal;
  }
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && typeof value === 'string' && value.trim().length > 0) {
      return value;
    }
  }
  return undefined;
}

export function findNonEmptyEnvEntryCaseInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  targetKey: string,
): { key: string; value: string } | undefined {
  const exact = env[targetKey];
  if (typeof exact === 'string' && exact.trim().length > 0) {
    return { key: targetKey, value: exact };
  }
  const upper = targetKey.toUpperCase();
  if (upper !== targetKey) {
    const upperVal = env[upper];
    if (typeof upperVal === 'string' && upperVal.trim().length > 0) {
      return { key: upper, value: upperVal };
    }
  }
  const lower = targetKey.toLowerCase();
  if (lower !== targetKey && lower !== upper) {
    const lowerVal = env[lower];
    if (typeof lowerVal === 'string' && lowerVal.trim().length > 0) {
      return { key: lower, value: lowerVal };
    }
  }
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && typeof value === 'string' && value.trim().length > 0) {
      return { key, value };
    }
  }
  return undefined;
}

/**
 * Returns true if the caller explicitly configured any case variant of
 * `npm_config_registry` with a non-empty value.
 */
export function hasExplicitNpmRegistryEnv(
  env: Readonly<Record<string, string | undefined>> = {},
): boolean {
  const raw = getNonEmptyEnvCaseInsensitive(env, NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY);
  return typeof raw === 'string' && raw.trim().length > 0;
}

/**
 * Parse the caller's explicit `npm_config_registry` / `NPM_CONFIG_REGISTRY` if set
 * to a valid HTTP(S) registry URL, preferring non-empty lowercase then uppercase.
 */
export function readExplicitNpmRegistry(
  env: Readonly<Record<string, string | undefined>> = {},
): string | null {
  return normalizeRegistryBase(
    getNonEmptyEnvCaseInsensitive(env, NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY),
  );
}

/** Parse `IMCODES_NPM_REGISTRY` supporting full URLs or `tencent`/`mirror`/`official` aliases. */
export function resolveConfiguredNpmRegistryOverride(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === NPM_REGISTRY_ALIASES.TENCENT || trimmed === NPM_REGISTRY_ALIASES.MIRROR) {
    return TENCENT_NPM_MIRROR_REGISTRY;
  }
  if (trimmed === NPM_REGISTRY_ALIASES.OFFICIAL) {
    return OFFICIAL_NPM_REGISTRY;
  }
  return normalizeRegistryBase(value);
}

/** Detect Chinese locale / mainland CN timezone hints from env or explicit options. */
export function isChineseLocaleHint(
  env: Readonly<Record<string, string | undefined>> = {},
  locale?: string,
  timeZone?: string,
): boolean {
  const localeCandidates = [
    locale,
    env.IMCODES_LOCALE,
    env.LC_ALL,
    env.LC_MESSAGES,
    env.LANG,
    env.LANGUAGE,
  ];
  for (const candidate of localeCandidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    const normalized = trimmed.split('.')[0]?.split('@')[0]?.trim() ?? '';
    if (/^zh(?:$|[_-])/i.test(normalized) || CHINESE_LOCALE_RE.test(normalized)) {
      return true;
    }
  }
  const tz = (typeof timeZone === 'string' && timeZone.trim())
    || (typeof env.TZ === 'string' && env.TZ.trim())
    || '';
  if (tz && CHINESE_TIMEZONES.has(tz)) {
    return true;
  }
  return false;
}

/**
 * Resolve primary & fallback npm registries while strictly respecting explicit
 * user `npm_config_registry` / `NPM_CONFIG_REGISTRY`.
 */
export function resolveNpmRegistryPlan(options: ResolveNpmRegistryOptions = {}): NpmRegistryPlan {
  const env = options.env ?? {};
  const explicit = readExplicitNpmRegistry(env);
  if (explicit) {
    const fallback = explicit === TENCENT_NPM_MIRROR_REGISTRY
      ? OFFICIAL_NPM_REGISTRY
      : TENCENT_NPM_MIRROR_REGISTRY;
    return {
      primary: explicit,
      fallback,
      candidates: explicit === fallback ? [explicit] : [explicit, fallback],
      explicit: true,
      shouldInjectChildEnv: false,
    };
  }

  // Respect malformed non-empty explicit npm_config_registry as well (never overwrite user config).
  if (hasExplicitNpmRegistryEnv(env)) {
    return {
      primary: OFFICIAL_NPM_REGISTRY,
      fallback: TENCENT_NPM_MIRROR_REGISTRY,
      candidates: [OFFICIAL_NPM_REGISTRY, TENCENT_NPM_MIRROR_REGISTRY],
      explicit: true,
      shouldInjectChildEnv: false,
    };
  }

  const override = resolveConfiguredNpmRegistryOverride(
    getNonEmptyEnvCaseInsensitive(env, NPM_REGISTRY_ENV_KEYS.IMCODES_NPM_REGISTRY),
  );
  if (override) {
    const fallback = override === TENCENT_NPM_MIRROR_REGISTRY
      ? OFFICIAL_NPM_REGISTRY
      : TENCENT_NPM_MIRROR_REGISTRY;
    return {
      primary: override,
      fallback,
      candidates: [override, fallback],
      explicit: false,
      shouldInjectChildEnv: true,
    };
  }

  const configRegistry = normalizeRegistryBase(options.configRegistry)
    ?? normalizeRegistryBase(options.ambientRegistry);
  if (configRegistry) {
    const fallback = configRegistry === TENCENT_NPM_MIRROR_REGISTRY
      ? OFFICIAL_NPM_REGISTRY
      : TENCENT_NPM_MIRROR_REGISTRY;
    return {
      primary: configRegistry,
      fallback,
      candidates: [configRegistry, fallback],
      explicit: false,
      shouldInjectChildEnv: true,
    };
  }

  if (options.preferMirror === true || isChineseLocaleHint(env, options.locale, options.timeZone)) {
    return {
      primary: TENCENT_NPM_MIRROR_REGISTRY,
      fallback: OFFICIAL_NPM_REGISTRY,
      candidates: [TENCENT_NPM_MIRROR_REGISTRY, OFFICIAL_NPM_REGISTRY],
      explicit: false,
      shouldInjectChildEnv: true,
    };
  }

  return {
    primary: OFFICIAL_NPM_REGISTRY,
    fallback: TENCENT_NPM_MIRROR_REGISTRY,
    candidates: [OFFICIAL_NPM_REGISTRY, TENCENT_NPM_MIRROR_REGISTRY],
    explicit: false,
    shouldInjectChildEnv: false,
  };
}

/** Return the next fallback registry URL when an npm/npx operation fails against `currentRegistry`. */
export function pickFallbackNpmRegistry(currentRegistry?: string | null): string {
  const normalized = normalizeRegistryBase(currentRegistry);
  if (normalized === TENCENT_NPM_MIRROR_REGISTRY) {
    return OFFICIAL_NPM_REGISTRY;
  }
  return TENCENT_NPM_MIRROR_REGISTRY;
}

/**
 * On POSIX (`tmux` / shell session spawns), an already-running terminal multiplexer
 * server may pass an inherited opposite-case `npm_config_registry` or
 * `NPM_CONFIG_REGISTRY` to newly spawned or respawned panes. When a session sets a
 * non-empty registry, mirror that selected value onto both keys within the POSIX
 * session environment so child `npm`/`npx` processes never fall back to stale server state.
 * Windows remains single-key.
 */
export function synchronizePosixSessionNpmRegistryEnv(
  env: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (platform === 'win32') return env;
  const active = findNonEmptyEnvEntryCaseInsensitive(env, NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY);
  if (!active) return env;
  return {
    ...env,
    [NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY]: active.value,
    [NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY_UPPER]: active.value,
  };
}
