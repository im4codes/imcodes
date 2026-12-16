import { mergeProcessEnv } from '../../../shared/hook-session-credential.js';
import {
  PROVIDER_ERROR_CODES,
  type ProviderConfig,
  type ProviderDelegationNotification,
} from '../transport-provider.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  type AgentDelegationNotificationResult,
} from '../../../shared/agent-delegation.js';
import {
  TRAE_CLI_BINARY_NAME,
  TRAE_CLI_PATH_ENV,
  TRAE_CLI_PROVIDER_ID,
} from '../../../shared/trae-cli.js';
import { getPathModule, readEnvCaseInsensitive } from '../../node/cli-install-helpers.js';
import {
  type BinaryResolveAsyncDeps,
  type BinaryResolveDeps,
  expandExplicitDirsCandidates,
  expandPathBinaryCandidates,
  expandPlatformCommandNames,
  resolveProviderBinaryAsync,
  resolveProviderBinarySync,
  resolveProviderUserHome,
} from './acp-binary-path.js';
import { KimiSdkProvider, type AcpCliProviderProfile } from './kimi-sdk.js';

/** Official standalone installation directories for ByteDance TRAE CLI (`traecli`). */
export function getTraeCliStandaloneDirs(opts: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
} = {}): string[] {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const userHome = resolveProviderUserHome({ platform, env, homeDir: opts.homeDir });
  const pathMod = getPathModule(platform, userHome);
  if (platform === 'win32') {
    const localAppData = readEnvCaseInsensitive(env, 'LOCALAPPDATA')?.trim()
      || pathMod.join(userHome, 'AppData', 'Local');
    return [
      pathMod.join(localAppData, 'Programs', 'TraeCLI', 'bin'),
      pathMod.join(userHome, '.local', 'bin'),
    ];
  }
  return [
    pathMod.join(userHome, '.local', 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
  ];
}

function buildTraeBareCandidates(
  commandName: string,
  opts: {
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
    homeDir?: string;
  },
): string[] {
  return [
    ...expandPathBinaryCandidates(commandName, opts.platform, opts.env),
    ...expandExplicitDirsCandidates(
      getTraeCliStandaloneDirs({ platform: opts.platform, env: opts.env, homeDir: opts.homeDir }),
      expandPlatformCommandNames(commandName, opts.platform),
      opts.platform,
    ),
  ];
}

function getTraeOverride(
  config: ProviderConfig | { binaryPath?: string } | null | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const direct = typeof config?.binaryPath === 'string' ? config.binaryPath.trim() : '';
  if (direct) return direct;
  const envConfigured = readEnvCaseInsensitive(env, TRAE_CLI_PATH_ENV)?.trim();
  return envConfigured || undefined;
}

/** Resolve the `traecli` executable path honoring `config.binaryPath`, `TRAE_CLI_PATH`, PATH, and standalone install dirs. */
export function resolveTraeCliBinaryPath(
  config?: ProviderConfig | { binaryPath?: string } | null,
  deps: BinaryResolveDeps = {},
): string {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  return resolveProviderBinarySync({
    override: getTraeOverride(config, env),
    defaultBinary: TRAE_CLI_BINARY_NAME,
    platform,
    buildBareCandidates: (cmd) => buildTraeBareCandidates(cmd, { platform, env, homeDir: deps.homeDir }),
    isExecutableFile: deps.isExecutableFile,
  });
}

/** Async binary resolution for availability probing (zero drift with `resolveTraeCliBinaryPath`). */
export async function resolveTraeCliBinaryPathAsync(
  config?: ProviderConfig | { binaryPath?: string } | null,
  deps: BinaryResolveAsyncDeps = {},
): Promise<string | null> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  return await resolveProviderBinaryAsync({
    override: getTraeOverride(config, env),
    defaultBinary: TRAE_CLI_BINARY_NAME,
    platform,
    buildBareCandidates: (cmd) => buildTraeBareCandidates(cmd, { platform, env, homeDir: deps.homeDir }),
    isExecutableFile: deps.isExecutableFile,
  });
}

const TRAE_CLI_PROFILE: AcpCliProviderProfile = {
  id: TRAE_CLI_PROVIDER_ID,
  displayName: 'TRAE CLI',
  binary: TRAE_CLI_BINARY_NAME,
  // Intentionally omit `-y` so runtime permissions always route through ACP `requestPermission`,
  // preserving `toolExecutionGuard` + participant fail-closed checks + explicit opt-out bridging.
  args: ['acp', 'serve'],
  approval: 'auto-allow',
  loadFailure: 'error',
  privacySafeErrors: true,
  compact: {
    execution: 'unsupported',
    verified: false,
    completion: 'none',
    cancellation: 'provider-cancel',
    reason: 'TRAE CLI ACP /compact RPC has not been verified; /compact is passed through as ordinary input.',
  },
};

/**
 * ByteDance TRAE CLI ACP transport provider (`traecli acp serve`).
 * Reuses `KimiSdkProvider` with default automated permission approval and full guardrails.
 */
export class TraeCliProvider extends KimiSdkProvider {
  constructor() {
    super(TRAE_CLI_PROFILE);
    this.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
  }

  override async connect(config: ProviderConfig): Promise<void> {
    const env = config.env && typeof config.env === 'object'
      ? mergeProcessEnv(process.env, config.env as Record<string, string>)
      : process.env;
    await super.connect({
      ...config,
      binaryPath: resolveTraeCliBinaryPath(config, { env }),
    });
  }

  protected override resolveBinaryPath(config: ProviderConfig | null): string {
    const env = config?.env && typeof config.env === 'object'
      ? mergeProcessEnv(process.env, config.env as Record<string, string>)
      : process.env;
    return resolveTraeCliBinaryPath(config, { env });
  }

  protected override mapStartError(error: unknown, stderrTail: string): unknown {
    const msg = error instanceof Error ? error.message : String(error ?? '');
    const combined = `${stderrTail}\n${msg}`;
    if (/auth|login|credential|unauthorized|forbidden|未登录|请.*登录/i.test(combined)) {
      return this.makeError(
        PROVIDER_ERROR_CODES.AUTH_FAILED,
        `${this.profile.displayName} authentication is required. Complete the official CLI login and retry.`,
        false,
      );
    }
    return error;
  }

  notifyActiveDelegation(
    sessionId: string,
    notification: ProviderDelegationNotification,
  ): Promise<AgentDelegationNotificationResult> {
    return this.queueActiveAcpPrompt(sessionId, notification);
  }
}
