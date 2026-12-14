/** Canonical transport/provider identity for ByteDance Doubao CLI (`doubao acp serve`). */
export const DOUBAO_CLI_PROVIDER_ID = 'doubao-cli' as const;
export const DOUBAO_CLI_PATH_ENV = 'DOUBAO_CLI_PATH' as const;
export const DOUBAO_CLI_BINARY_NAME = 'doubao' as const;
export const DOUBAO_CLI_NO_UPDATE_CHECK_ENV = 'DOUBAO_CLI_NO_UPDATE_CHECK' as const;

export function isDoubaoCliProviderId(value: string | undefined): value is typeof DOUBAO_CLI_PROVIDER_ID {
  return value === DOUBAO_CLI_PROVIDER_ID;
}
