/** Canonical transport/provider identity for ByteDance TRAE CLI (`traecli acp serve`). */
export const TRAE_CLI_PROVIDER_ID = 'trae-cli' as const;
export const TRAE_CLI_PATH_ENV = 'TRAE_CLI_PATH' as const;
export const TRAE_CLI_BINARY_NAME = 'traecli' as const;

export const TRAE_AUTH_ACCOUNT_TYPES = {
  PERSONAL: 'personal',
  ENTERPRISE: 'enterprise',
} as const;

export type TraeAuthAccountType = typeof TRAE_AUTH_ACCOUNT_TYPES[keyof typeof TRAE_AUTH_ACCOUNT_TYPES];

export function isTraeAuthAccountType(value: unknown): value is TraeAuthAccountType {
  return value === TRAE_AUTH_ACCOUNT_TYPES.PERSONAL || value === TRAE_AUTH_ACCOUNT_TYPES.ENTERPRISE;
}

export function isTraeCliProviderId(value: string | undefined): value is typeof TRAE_CLI_PROVIDER_ID {
  return value === TRAE_CLI_PROVIDER_ID;
}
