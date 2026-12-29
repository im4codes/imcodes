export const CODEBUDDY_PROVIDER_IDS = {
  CHINA: 'codebuddy-cn',
  INTERNATIONAL: 'codebuddy-international',
} as const;

export type CodeBuddyProviderId =
  typeof CODEBUDDY_PROVIDER_IDS[keyof typeof CODEBUDDY_PROVIDER_IDS];

export const CODEBUDDY_REGIONS = {
  CHINA: 'internal',
  INTERNATIONAL: 'external',
} as const;

export type CodeBuddyRegion = typeof CODEBUDDY_REGIONS[keyof typeof CODEBUDDY_REGIONS];

export const CODEBUDDY_ENVIRONMENT_VARIABLE = 'CODEBUDDY_INTERNET_ENVIRONMENT';
export const CODEBUDDY_CLI_PATH_ENVIRONMENT_VARIABLE = 'CODEBUDDY_CLI_PATH';
export const CODEBUDDY_BROWSER_ENVIRONMENT_VARIABLE = 'BROWSER';
/** Non-existent command sentinel passed as BROWSER during IM.codes ACP auth so CodeBuddy emits `_codebuddy.ai/authUrl` without opening an OS browser window. */
export const CODEBUDDY_NOOP_BROWSER_VALUE = 'imcodes-noop-browser';
export const CODEBUDDY_CHINA_DEFAULT_MODEL = 'hy4flash-free';

/** Legacy CodeBuddy China model IDs retired from upstream service catalogs. */
export const CODEBUDDY_CHINA_RETIRED_MODELS = new Set<string>(['hy3', 'hy3-x']);

/**
 * Offline picker fallback only. The live ACP model catalog remains authoritative.
 * Hy4flash-free is first so free-tier accounts default to a zero-credit model.
 */
export const CODEBUDDY_CHINA_MODEL_FALLBACK = [
  CODEBUDDY_CHINA_DEFAULT_MODEL,
  'hy4std',
  'hy4flash',
  'auto',
  'minimax-m4',
  'deepseek-v4.1-flash',
  'glm-5.4',
  'glm-5.3',
  'glm-5.3-flash',
  'glm-5.2',
  'space-bunny',
  'minimax-m3.1-flash',
  'kimi-k3.1-pro',
  'kimi-k3-1',
  'kimi-k2.8-preview',
  'deepseek-v4-pro',
  'step-5',
  'mimo-v2.6-pro',
] as const;

export const CODEBUDDY_INTERNATIONAL_MODEL_FALLBACK = ['auto'] as const;

export function isCodeBuddyProviderId(value: string | undefined): value is CodeBuddyProviderId {
  return value === CODEBUDDY_PROVIDER_IDS.CHINA
    || value === CODEBUDDY_PROVIDER_IDS.INTERNATIONAL;
}

export function codeBuddyRegionForProvider(providerId: CodeBuddyProviderId): CodeBuddyRegion {
  return providerId === CODEBUDDY_PROVIDER_IDS.CHINA
    ? CODEBUDDY_REGIONS.CHINA
    : CODEBUDDY_REGIONS.INTERNATIONAL;
}
