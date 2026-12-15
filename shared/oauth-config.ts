export const AUTH_OAUTH_CONFIG_PATH = '/api/auth/oauth/config' as const;

export const OAUTH_GITHUB_PLACEMENTS = ['default', 'bottom'] as const;
export type OAuthGithubPlacement = (typeof OAUTH_GITHUB_PLACEMENTS)[number];

export interface OAuthProvidersConfig {
  github: boolean;
  google: boolean;
  githubPlacement?: OAuthGithubPlacement;
}

export function isOAuthGithubPlacement(value: unknown): value is OAuthGithubPlacement {
  return value === 'default' || value === 'bottom';
}

export function normalizeOAuthGithubPlacement(value: unknown): OAuthGithubPlacement {
  return value === 'bottom' ? 'bottom' : 'default';
}
