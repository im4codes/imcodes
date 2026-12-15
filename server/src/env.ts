import type { Database } from './db/client.js';
import { normalizeOAuthGithubPlacement, type OAuthGithubPlacement, type OAuthProvidersConfig } from '../../shared/oauth-config.js';
import { getEmailConfigStatus } from './services/email.js';

/** Environment config loaded from process.env (no DB, that's injected at runtime). */
export interface EnvConfig {
  /** Optional server-side central HTTP file relay proxy toggle (default enabled; 'false' or '0' disables). */
  FILE_TRANSFER_HTTP_RELAY_ENABLED?: string;
  /** Explicit deployment opt-in; users must additionally select R2 in the UI. */
  USE_R2_RELAY?: string;
  R2_ACCOUNT_ID?: string;
  R2_BUCKET?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  /** Tier 1 controlled-node artifact distribution over R2 (default base URL: https://dl.im.codes; set USE_R2_ARTIFACT=false to disable). */
  USE_R2_ARTIFACT?: string;
  CONTROLLED_NODE_ARTIFACT_R2_BASE_URL?: string;
  CONTROLLED_NODE_ARTIFACT_R2_PREFIX?: string;
  /** Optional Tier 2 controlled-node artifact distribution over GitHub Releases. */
  CONTROLLED_NODE_ARTIFACT_GITHUB_REPO?: string;
  CONTROLLED_NODE_ARTIFACT_GITHUB_TAG?: string;
  CONTROLLED_NODE_ARTIFACT_GITHUB_BASE_URL?: string;
  /** Optional Windows controlled-node Step 1 transitional upgrade gating. */
  IMCODES_WINDOWS_TRANSITION_MIN_VERSION?: string;
  IMCODES_WINDOWS_TRANSITION_TARGET_VERSION?: string;
  IMCODES_WINDOWS_TRANSITION_ARTIFACT_DIR?: string;
  IMCODES_WINDOWS_TRANSITION_R2_PREFIX?: string;
  IMCODES_WINDOWS_TRANSITION_GITHUB_TAG?: string;
  // Database connection string
  DATABASE_URL: string;

  // Secrets
  JWT_SIGNING_KEY: string;
  /**
   * Symmetric secret used for platform bot credentials and controlled-node
   * download tickets. Reusing this established key keeps existing deployments
   * upgrade-compatible without introducing another required secret.
   */
  BOT_ENCRYPTION_KEY: string;

  // GitHub OAuth (optional — disables GitHub login if absent)
  AUTH_GITHUB_ENABLED?: string;
  AUTH_GITHUB_PLACEMENT?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;

  // Google OAuth (optional — falls back to AUTH_RELAY_URL if absent)
  AUTH_GOOGLE_ENABLED?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;

  // Auth relay for key-free Google/GitHub login on self-hosted servers (default: https://app.im.codes)
  AUTH_RELAY_URL?: string;

  // Office Engine selector: onlyoffice | collabora | none (unset preserves ONLYOFFICE_ENABLED / COLLABORA_ENABLED)
  OFFICE_ENGINE?: string;
  // ONLYOFFICE Document Server integration (optional)
  ONLYOFFICE_ENABLED?: string;
  ONLYOFFICE_JWT_SECRET?: string;
  ONLYOFFICE_PUBLIC_URL?: string;
  ONLYOFFICE_INTERNAL_URL?: string;
  // Collabora Online (WOPI) integration (optional)
  COLLABORA_ENABLED?: string;
  COLLABORA_PUBLIC_URL?: string;
  COLLABORA_INTERNAL_URL?: string;
  COLLABORA_WOPI_SECRET?: string;
  COLLABORA_WOPI_HOST_URL?: string;
  COLLABORA_WOPI_INTERNAL_HOST?: string;
  COLLABORA_WOPI_INTERNAL_PORT?: string;
  IMCODES_CLOUD_DOCS_DIR?: string;
  /** Default blob storage backend ('local' | 's3'; 's3_compatible' accepted as alias). Defaults to 'local'. */
  BLOB_STORAGE_BACKEND?: string;
  /** Local blob root directory override for the 'local' blob driver. */
  IMCODES_BLOB_DIR?: string;
  S3_ENDPOINT?: string;
  S3_REGION?: string;
  S3_BUCKET?: string;
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
  S3_FORCE_PATH_STYLE?: string;
  S3_ADDRESSING_STYLE?: string;
  /** AI /ops writes default to enabled when WOPI DB locks are ready. 'false' or '0' disables /ops. */
  CLOUD_DOC_AI_WRITES_ENABLED?: string;
  /**
   * Controlled-node target-group rollout control (defaults to `'true'` when unset):
   * - Unset / `'true'` / `'1'` (default): single-node and standard deploys allow grouped minting out of the box
   *   while the migration row is untouched (`updated_at = 0`) or DB `target_group_redeem_ready = TRUE`, unless
   *   an operator explicitly rolls it back in DB (`target_group_redeem_ready = FALSE`, `updated_at > 0`).
   * - `'false'` / `'0'`: force-disable grouped minting on this instance (kill-switch or Stage A multi-replica rolling opt-out).
   */
  CONTROLLED_NODE_TARGET_GROUP_ENABLED?: string;
  /** Phase 2 container preflight gate proving Collabora Calc pre-mutation sheet/cell targeting + X-COOL-WOPI-ExtendedData. */
  COLLABORA_CALC_L2_VERIFIED?: string;
  /** Attested Collabora productVersion/hash verified by container preflight for L2 Calc writes. */
  COLLABORA_CALC_L2_VERIFIED_VERSION?: string;

  // Optional server-side OpenAI-compatible TTS defaults
  TTS_BASE_URL?: string;
  TTS_API_KEY?: string;
  TTS_MODEL?: string;
  TTS_VOICE?: string;
  TTS_VOICES_BY_LANG?: string;
  TTS_RESPONSE_FORMAT?: string;

  // Optional server-side OpenAI-compatible ASR default service
  ASR_BASE_URL?: string;
  ASR_API_KEY?: string;
  ASR_MODEL?: string;
  ASR_NAME?: string;

  // Optional dual-channel transactional email (Amazon SES v2 + Alibaba Cloud DirectMail)
  AWS_SES_ACCESS_KEY_ID?: string;
  AWS_SES_SECRET_ACCESS_KEY?: string;
  AWS_SES_REGION?: string;
  AWS_SES_FROM?: string;
  AWS_SES_ENDPOINT?: string;

  ALIYUN_DM_ACCESS_KEY_ID?: string;
  ALIYUN_DM_ACCESS_KEY_SECRET?: string;
  /** DirectMail region (default: ap-southeast-1 Singapore, ICP-free). */
  ALIYUN_DM_REGION?: string;
  ALIYUN_DM_FROM?: string;
  ALIYUN_DM_FROM_ALIAS?: string;
  ALIYUN_DM_ENDPOINT?: string;

  EMAIL_CN_DOMAINS?: string;
  /** On SES sets ReplyToAddresses; on DirectMail enables ReplyToAddress=true using the console-configured address (ReplyAddress not set). */
  EMAIL_REPLY_TO?: string;

  // Server URL (used to build webhook URLs)
  SERVER_URL: string;

  // Security
  /** Comma-separated allowed origins for browser WebSocket connections.
   * Required in production. If unset and NODE_ENV=development, all origins are allowed.
   * Example: https://imcodes.example.com */
  ALLOWED_ORIGINS?: string;
  /** Optional comma-separated explicit browser origins allowed for doc-share relay callbacks (strictly decoupled from ALLOWED_ORIGINS). */
  DOC_SHARE_RELAY_ORIGINS?: string;

  /** Comma-separated trusted proxy CIDRs for X-Forwarded-For IP extraction.
   * Example: 10.0.0.0/8,172.16.0.0/12 */
  TRUSTED_PROXIES?: string;

  /** Header name that carries the real client IP injected by the CDN/proxy.
   * Default: cf-connecting-ip (Cloudflare). Use x-real-ip or similar for other CDNs. */
  REAL_IP_HEADER?: string;

  /** Header name that carries the original client-facing hostname set by an upstream proxy.
   * Default: x-original-host. Cloudflare overwrites X-Forwarded-Host, so a separate
   * header (set by e.g. Caddy) is needed to preserve the real domain. */
  ORIGINAL_HOST_HEADER?: string;

  /** Fixed WebAuthn rpId to use for all passkey operations.
   * Must be a registrable domain suffix of every origin that will use passkeys.
   * Example: set to "im.codes" so both app.im.codes and hk.im.codes share passkeys.
   * If unset, rpId is derived from the request host. */
  WEBAUTHN_RP_ID?: string;

  // Network
  /** Host to bind the HTTP server on. Default: 0.0.0.0 (logs a warning). */
  BIND_HOST?: string;
  /** Port to listen on. Default: 19138 */
  PORT?: string;

  // Optional authenticated TURN relay
  TURN_ENABLED?: string;
  TURN_HOST?: string;
  TURN_PORT?: string;
  TURN_EXTERNAL_IP?: string;
  TURN_SHARED_SECRET?: string;
  TURN_CREDENTIAL_TTL_SECONDS?: string;
  TURN_RELAY_MIN_PORT?: string;
  TURN_RELAY_MAX_PORT?: string;
  TURN_BITRATE_CAP_BPS?: string;

  // APNs push notifications (iOS)
  /** APNs auth key (.p8 file content, base64 encoded) */
  APNS_KEY?: string;
  /** APNs key ID (from Apple Developer portal) */
  APNS_KEY_ID?: string;
  /** Apple Team ID */
  APNS_TEAM_ID?: string;
  /** APNs bundle ID (e.g. app.imcodes) */
  APNS_BUNDLE_ID?: string;

  // FCM HTTP v1 push notifications (Android, International edition)
  /** Firebase service-account JSON (raw or base64-encoded). */
  FCM_SERVICE_ACCOUNT_JSON?: string;
  /** Optional project_id override for FCM HTTP v1. */
  FCM_PROJECT_ID?: string;

  // JPush 极光推送 (Android, Mainland China edition — aggregates Huawei /
  // Xiaomi / OPPO / vivo / Honor vendor channels)
  /** JPush AppKey (from https://www.jiguang.cn console, also embedded in the Mainland China flavor APK) */
  JPUSH_APP_KEY?: string;
  /** JPush Master Secret (server-only; used for Basic auth to JPush REST API). MUST NOT be exposed in any client build. */
  JPUSH_MASTER_SECRET?: string;

  // Push relay for self-hosted servers without APNs keys (default: https://app.im.codes)
  PUSH_RELAY_URL?: string;
  /** Optional shared bearer secret protecting POST /api/push/relay when configured. */
  PUSH_RELAY_SECRET?: string;
  /** Optional bearer secret sent by a self-hosted instance to its explicitly configured PUSH_RELAY_URL. */
  PUSH_RELAY_CLIENT_SECRET?: string;

  // Password auth
  /** Default admin password when auto-creating admin user. Default: 'imcodes' */
  DEFAULT_ADMIN_PASSWORD?: string;
  /** Deployment toggle for email-verified registration, password change, and forgot-password reset ('true' to enable). */
  EMAIL_AUTH_ENABLED?: string;

  // Landing page
  /** Host that serves the landing page instead of the app (e.g. im.codes). */
  LANDING_HOST?: string;

  // Database pool
  /** Maximum PostgreSQL pool connections (default: 25). */
  DB_POOL_MAX?: string;
  /** PostgreSQL pool acquire timeout in ms (default: 5000). */
  DB_POOL_CONNECTION_TIMEOUT_MS?: string;
  /** PostgreSQL idle client timeout in ms (default: 30000). */
  DB_POOL_IDLE_TIMEOUT_MS?: string;
  /** PostgreSQL per-statement timeout in ms (default: 15000). */
  DB_STATEMENT_TIMEOUT_MS?: string;

  // Enterprise plugin (optional; closed-source / private extension package)
  IMCODES_ENTERPRISE_SERVER_ENTRY?: string;
  IMCODES_ENTERPRISE_MIGRATIONS_DIR?: string;

  /**
   * Controls whether the server runs pending SQL migrations on startup.
   * Default: enabled (`true`). Set to `false` or `0` to require out-of-band CLI
   * migrations (`migrate up`) and verify schema state fail-closed at startup.
   */
  IMCODES_AUTO_MIGRATE?: string;

  /** Optional JSON map of trusted server-side SSH alias endpoints ({"alias":{"hostname":"...","port":2222}}). */
  SSH_ALIAS_ENDPOINTS_JSON?: string;

  /** Comma-separated SHA-256 certificate fingerprints for Android App Links verification (`/.well-known/assetlinks.json`). */
  ANDROID_APP_SHA256_CERT_FINGERPRINTS?: string;

  // Runtime
  NODE_ENV?: string;
  ENVIRONMENT?: string;
}

export type ServerSshAliasContext = {
  username?: string;
  port?: string;
  hasExplicitPort?: boolean;
};

export type ServerSshAliasResult = {
  hostname: string;
  port?: string | number | null;
};

export type ServerSshAliasResolver = (
  alias: string,
  context?: ServerSshAliasContext,
) => ServerSshAliasResult | null | Promise<ServerSshAliasResult | null>;

/** Full Env type used in Hono context — includes the injected Database instance. */
export interface Env extends EnvConfig {
  /** Injected at app startup via createDatabase(). */
  DB: Database;
  /** Optional server-trusted SSH alias resolver for repository-alias equivalence checks (never client-supplied). */
  resolveSshAliasEndpoint?: ServerSshAliasResolver;
}

/** Build a trusted server-side SSH alias resolver from `SSH_ALIAS_ENDPOINTS_JSON` when configured. */
export function createConfiguredSshAliasResolver(rawJson: string | undefined): ServerSshAliasResolver | undefined {
  const trimmed = rawJson?.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const entries = new Map<string, { hostname: string; port?: string | number | null }>();
  for (const [rawKey, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
    if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
    const rec = rawVal as Record<string, unknown>;
    if (typeof rec.hostname !== 'string' || !rec.hostname.trim()) continue;
    const atIdx = rawKey.indexOf('@');
    const normalizedKey = atIdx > 0
      ? `${rawKey.slice(0, atIdx).trim()}@${rawKey.slice(atIdx + 1).trim().toLowerCase()}`
      : rawKey.trim().toLowerCase();
    if (!normalizedKey) continue;
    const portVal = typeof rec.port === 'number' || typeof rec.port === 'string' || rec.port === null
      ? rec.port
      : undefined;
    entries.set(normalizedKey, {
      hostname: rec.hostname.trim(),
      ...(portVal !== undefined ? { port: portVal } : {}),
    });
  }
  if (entries.size === 0) return undefined;
  return (alias: string, context?: ServerSshAliasContext) => {
    const bare = alias.trim().toLowerCase();
    const user = context?.username?.trim();
    if (user) {
      const userScoped = entries.get(`${user}@${bare}`);
      if (userScoped) return userScoped;
    }
    return entries.get(bare) ?? null;
  };
}

/** Parse and validate env from process.env. Exits on missing required vars. */
export function loadEnv(): EnvConfig {
  const required = ['DATABASE_URL', 'JWT_SIGNING_KEY'] as const;
  for (const key of required) {
    if (!process.env[key]) {
      console.error(`[startup] Missing required environment variable: ${key}`);
      process.exit(1);
    }
  }

  return {
    FILE_TRANSFER_HTTP_RELAY_ENABLED: process.env.FILE_TRANSFER_HTTP_RELAY_ENABLED,
    USE_R2_RELAY: process.env.USE_R2_RELAY,
    R2_ACCOUNT_ID: process.env.R2_ACCOUNT_ID,
    R2_BUCKET: process.env.R2_BUCKET,
    R2_ACCESS_KEY_ID: process.env.R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY,
    USE_R2_ARTIFACT: process.env.USE_R2_ARTIFACT,
    CONTROLLED_NODE_ARTIFACT_R2_BASE_URL: process.env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL,
    CONTROLLED_NODE_ARTIFACT_R2_PREFIX: process.env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX,
    CONTROLLED_NODE_ARTIFACT_GITHUB_REPO: process.env.CONTROLLED_NODE_ARTIFACT_GITHUB_REPO,
    CONTROLLED_NODE_ARTIFACT_GITHUB_TAG: process.env.CONTROLLED_NODE_ARTIFACT_GITHUB_TAG,
    CONTROLLED_NODE_ARTIFACT_GITHUB_BASE_URL: process.env.CONTROLLED_NODE_ARTIFACT_GITHUB_BASE_URL,
    IMCODES_WINDOWS_TRANSITION_MIN_VERSION: process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION,
    IMCODES_WINDOWS_TRANSITION_TARGET_VERSION: process.env.IMCODES_WINDOWS_TRANSITION_TARGET_VERSION,
    IMCODES_WINDOWS_TRANSITION_ARTIFACT_DIR: process.env.IMCODES_WINDOWS_TRANSITION_ARTIFACT_DIR,
    IMCODES_WINDOWS_TRANSITION_R2_PREFIX: process.env.IMCODES_WINDOWS_TRANSITION_R2_PREFIX,
    IMCODES_WINDOWS_TRANSITION_GITHUB_TAG: process.env.IMCODES_WINDOWS_TRANSITION_GITHUB_TAG,
    DATABASE_URL: process.env.DATABASE_URL!,
    JWT_SIGNING_KEY: process.env.JWT_SIGNING_KEY!,
    BOT_ENCRYPTION_KEY: process.env.BOT_ENCRYPTION_KEY ?? '',
    AUTH_GITHUB_ENABLED: process.env.AUTH_GITHUB_ENABLED,
    AUTH_GITHUB_PLACEMENT: process.env.AUTH_GITHUB_PLACEMENT,
    GITHUB_CLIENT_ID: process.env.GITHUB_CLIENT_ID,
    GITHUB_CLIENT_SECRET: process.env.GITHUB_CLIENT_SECRET,
    AUTH_GOOGLE_ENABLED: process.env.AUTH_GOOGLE_ENABLED,
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    AUTH_RELAY_URL: process.env.AUTH_RELAY_URL ?? 'https://app.im.codes',
    OFFICE_ENGINE: process.env.OFFICE_ENGINE,
    ONLYOFFICE_ENABLED: process.env.ONLYOFFICE_ENABLED,
    ONLYOFFICE_JWT_SECRET: process.env.ONLYOFFICE_JWT_SECRET,
    ONLYOFFICE_PUBLIC_URL: process.env.ONLYOFFICE_PUBLIC_URL,
    ONLYOFFICE_INTERNAL_URL: process.env.ONLYOFFICE_INTERNAL_URL ?? 'http://onlyoffice:80',
    COLLABORA_ENABLED: process.env.COLLABORA_ENABLED,
    COLLABORA_PUBLIC_URL: process.env.COLLABORA_PUBLIC_URL,
    COLLABORA_INTERNAL_URL: process.env.COLLABORA_INTERNAL_URL ?? 'http://collabora:9980',
    COLLABORA_WOPI_SECRET: process.env.COLLABORA_WOPI_SECRET,
    COLLABORA_WOPI_HOST_URL: process.env.COLLABORA_WOPI_HOST_URL,
    COLLABORA_WOPI_INTERNAL_HOST: process.env.COLLABORA_WOPI_INTERNAL_HOST,
    COLLABORA_WOPI_INTERNAL_PORT: process.env.COLLABORA_WOPI_INTERNAL_PORT,
    IMCODES_CLOUD_DOCS_DIR: process.env.IMCODES_CLOUD_DOCS_DIR,
    BLOB_STORAGE_BACKEND: process.env.BLOB_STORAGE_BACKEND,
    IMCODES_BLOB_DIR: process.env.IMCODES_BLOB_DIR,
    S3_ENDPOINT: process.env.S3_ENDPOINT,
    S3_REGION: process.env.S3_REGION,
    S3_BUCKET: process.env.S3_BUCKET,
    S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID,
    S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY,
    S3_FORCE_PATH_STYLE: process.env.S3_FORCE_PATH_STYLE,
    S3_ADDRESSING_STYLE: process.env.S3_ADDRESSING_STYLE,
    TTS_BASE_URL: process.env.TTS_BASE_URL,
    TTS_API_KEY: process.env.TTS_API_KEY,
    TTS_MODEL: process.env.TTS_MODEL,
    TTS_VOICE: process.env.TTS_VOICE,
    TTS_VOICES_BY_LANG: process.env.TTS_VOICES_BY_LANG,
    TTS_RESPONSE_FORMAT: process.env.TTS_RESPONSE_FORMAT,
    ASR_BASE_URL: process.env.ASR_BASE_URL,
    ASR_API_KEY: process.env.ASR_API_KEY,
    ASR_MODEL: process.env.ASR_MODEL,
    ASR_NAME: process.env.ASR_NAME,
    AWS_SES_ACCESS_KEY_ID: process.env.AWS_SES_ACCESS_KEY_ID,
    AWS_SES_SECRET_ACCESS_KEY: process.env.AWS_SES_SECRET_ACCESS_KEY,
    AWS_SES_REGION: process.env.AWS_SES_REGION || 'us-east-1',
    AWS_SES_FROM: process.env.AWS_SES_FROM,
    AWS_SES_ENDPOINT: process.env.AWS_SES_ENDPOINT,
    ALIYUN_DM_ACCESS_KEY_ID: process.env.ALIYUN_DM_ACCESS_KEY_ID,
    ALIYUN_DM_ACCESS_KEY_SECRET: process.env.ALIYUN_DM_ACCESS_KEY_SECRET,
    ALIYUN_DM_REGION: process.env.ALIYUN_DM_REGION || 'ap-southeast-1',
    ALIYUN_DM_FROM: process.env.ALIYUN_DM_FROM,
    ALIYUN_DM_FROM_ALIAS: process.env.ALIYUN_DM_FROM_ALIAS,
    ALIYUN_DM_ENDPOINT: process.env.ALIYUN_DM_ENDPOINT,
    EMAIL_CN_DOMAINS: process.env.EMAIL_CN_DOMAINS,
    EMAIL_REPLY_TO: process.env.EMAIL_REPLY_TO,
    EMAIL_AUTH_ENABLED: process.env.EMAIL_AUTH_ENABLED,
    SERVER_URL: process.env.SERVER_URL ?? `http://localhost:${process.env.PORT ?? 19138}`,
    ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
    DOC_SHARE_RELAY_ORIGINS: process.env.DOC_SHARE_RELAY_ORIGINS,
    TRUSTED_PROXIES: process.env.TRUSTED_PROXIES,
    REAL_IP_HEADER: process.env.REAL_IP_HEADER,
    ORIGINAL_HOST_HEADER: process.env.ORIGINAL_HOST_HEADER,
    WEBAUTHN_RP_ID: process.env.WEBAUTHN_RP_ID,
    BIND_HOST: process.env.BIND_HOST,
    PORT: process.env.PORT,
    TURN_ENABLED: process.env.TURN_ENABLED,
    TURN_HOST: process.env.TURN_HOST,
    TURN_PORT: process.env.TURN_PORT,
    TURN_EXTERNAL_IP: process.env.TURN_EXTERNAL_IP,
    TURN_SHARED_SECRET: process.env.TURN_SHARED_SECRET,
    TURN_CREDENTIAL_TTL_SECONDS: process.env.TURN_CREDENTIAL_TTL_SECONDS,
    TURN_RELAY_MIN_PORT: process.env.TURN_RELAY_MIN_PORT,
    TURN_RELAY_MAX_PORT: process.env.TURN_RELAY_MAX_PORT,
    TURN_BITRATE_CAP_BPS: process.env.TURN_BITRATE_CAP_BPS,
    APNS_KEY: process.env.APNS_KEY,
    APNS_KEY_ID: process.env.APNS_KEY_ID,
    APNS_TEAM_ID: process.env.APNS_TEAM_ID,
    APNS_BUNDLE_ID: process.env.APNS_BUNDLE_ID ?? 'app.imcodes',
    FCM_SERVICE_ACCOUNT_JSON: process.env.FCM_SERVICE_ACCOUNT_JSON,
    FCM_PROJECT_ID: process.env.FCM_PROJECT_ID,
    JPUSH_APP_KEY: process.env.JPUSH_APP_KEY,
    JPUSH_MASTER_SECRET: process.env.JPUSH_MASTER_SECRET,
    PUSH_RELAY_URL: process.env.PUSH_RELAY_URL,
    PUSH_RELAY_SECRET: process.env.PUSH_RELAY_SECRET,
    PUSH_RELAY_CLIENT_SECRET: process.env.PUSH_RELAY_CLIENT_SECRET,
    DEFAULT_ADMIN_PASSWORD: process.env.DEFAULT_ADMIN_PASSWORD,
    LANDING_HOST: process.env.LANDING_HOST,
    DB_POOL_MAX: process.env.DB_POOL_MAX,
    DB_POOL_CONNECTION_TIMEOUT_MS: process.env.DB_POOL_CONNECTION_TIMEOUT_MS,
    DB_POOL_IDLE_TIMEOUT_MS: process.env.DB_POOL_IDLE_TIMEOUT_MS,
    DB_STATEMENT_TIMEOUT_MS: process.env.DB_STATEMENT_TIMEOUT_MS,
    IMCODES_ENTERPRISE_SERVER_ENTRY: process.env.IMCODES_ENTERPRISE_SERVER_ENTRY,
    IMCODES_ENTERPRISE_MIGRATIONS_DIR: process.env.IMCODES_ENTERPRISE_MIGRATIONS_DIR,
    IMCODES_AUTO_MIGRATE: process.env.IMCODES_AUTO_MIGRATE,
    CLOUD_DOC_AI_WRITES_ENABLED: process.env.CLOUD_DOC_AI_WRITES_ENABLED?.trim() || 'true',
    CONTROLLED_NODE_TARGET_GROUP_ENABLED: process.env.CONTROLLED_NODE_TARGET_GROUP_ENABLED?.trim() || 'true',
    SSH_ALIAS_ENDPOINTS_JSON: process.env.SSH_ALIAS_ENDPOINTS_JSON,
    ANDROID_APP_SHA256_CERT_FINGERPRINTS: process.env.ANDROID_APP_SHA256_CERT_FINGERPRINTS,
    NODE_ENV: process.env.NODE_ENV,
    ENVIRONMENT: process.env.ENVIRONMENT,
  };
}

/**
 * True unless `IMCODES_AUTO_MIGRATE` is explicitly disabled (`false` or `0`).
 */
export function isAutoMigrateEnabled(env: Partial<EnvConfig>): boolean {
  const raw = env.IMCODES_AUTO_MIGRATE?.trim().toLowerCase();
  return raw !== 'false' && raw !== '0';
}

export function isCloudDocAiWritesEnabled(env: Pick<EnvConfig, 'CLOUD_DOC_AI_WRITES_ENABLED'>): boolean {
  const flag = env.CLOUD_DOC_AI_WRITES_ENABLED?.trim().toLowerCase();
  return flag !== 'false' && flag !== '0';
}

/**
 * True unless `FILE_TRANSFER_HTTP_RELAY_ENABLED` is explicitly disabled (`false` or `0`).
 */
export function isHttpFileRelayEnabled(
  env: Partial<Pick<EnvConfig, 'FILE_TRANSFER_HTTP_RELAY_ENABLED'>> | undefined,
): boolean {
  const flag = env?.FILE_TRANSFER_HTTP_RELAY_ENABLED?.trim().toLowerCase();
  return flag !== 'false' && flag !== '0';
}

/**
 * True only when both the deployment opt-in (`EMAIL_AUTH_ENABLED=true`) AND at least
 * one transactional email provider is validly configured.
 */
export function isEmailAuthEnabled(env: Partial<EnvConfig>): boolean {
  return env.EMAIL_AUTH_ENABLED?.trim().toLowerCase() === 'true' && getEmailConfigStatus(env).configured;
}

function isOAuthProviderEnabled(flagRaw: string | undefined, clientIdRaw: string | undefined): boolean {
  const flag = flagRaw?.trim().toLowerCase();
  if (flag === 'false' || flag === '0') return false;
  if (flag === 'true' || flag === '1') return true;
  return Boolean(clientIdRaw?.trim());
}

/**
 * Determine which primary OAuth providers are available on this deployment.
 * Explicit `AUTH_*_ENABLED=false|0` always disables; `true|1` enables (for relay-backed
 * deployments without local client IDs); otherwise enabled when the client ID is configured.
 */
export function getOAuthProvidersStatus(env: Partial<EnvConfig>): OAuthProvidersConfig & { githubPlacement: OAuthGithubPlacement } {
  return {
    github: isOAuthProviderEnabled(env.AUTH_GITHUB_ENABLED, env.GITHUB_CLIENT_ID),
    google: isOAuthProviderEnabled(env.AUTH_GOOGLE_ENABLED, env.GOOGLE_CLIENT_ID),
    githubPlacement: normalizeOAuthGithubPlacement(env.AUTH_GITHUB_PLACEMENT?.trim().toLowerCase()),
  };
}
