import { apiFetch } from '../api.js';
import { AUTH_OAUTH_CONFIG_PATH, type OAuthProvidersConfig } from '@shared/oauth-config.js';

export type OAuthConfigResponse = OAuthProvidersConfig;

export async function fetchOAuthConfig(): Promise<OAuthConfigResponse> {
  return apiFetch<OAuthConfigResponse>(AUTH_OAUTH_CONFIG_PATH);
}
