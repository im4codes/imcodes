export const AUTH_OAUTH_CONFIG_PATH = '/api/auth/oauth/config' as const;

export const OAUTH_GITHUB_PLACEMENTS = ['default', 'bottom'] as const;
export type OAuthGithubPlacement = (typeof OAUTH_GITHUB_PLACEMENTS)[number];

export interface OAuthProvidersConfig {
  github: boolean;
  google: boolean;
  githubPlacement?: OAuthGithubPlacement;
}
