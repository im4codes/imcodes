/** Canonical transport/provider identity for ByteDance TRAE CLI (`traecli acp serve`). */
export const TRAE_CLI_PROVIDER_ID = 'trae-cli' as const;
export const TRAE_CLI_PATH_ENV = 'TRAE_CLI_PATH' as const;
export const TRAE_CLI_BINARY_NAME = 'traecli' as const;

export function isTraeCliProviderId(value: string | undefined): value is typeof TRAE_CLI_PROVIDER_ID {
  return value === TRAE_CLI_PROVIDER_ID;
}
