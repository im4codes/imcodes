import path from 'node:path';
import type {
  ProviderConfig,
  ProviderDelegationNotification,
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
import { defaultCheckFileExecutable, getPathModule, readEnvCaseInsensitive } from '../../node/cli-install-helpers.js';
import {
  type BinaryResolveAsyncDeps,
  type BinaryResolveDeps,
  expandExplicitDirsCandidates,
  expandPathBinaryCandidates,
  isExecutableFileSync,
  pickFirstExecutableAsync,
  pickFirstExecutableSync,
  resolveExplicitBinaryCandidateAsync,
  resolveExplicitBinaryCandidateSync,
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

function getTraeCliOrderedCandidates(opts: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homeDir?: string;
}): string[] {
  const winNames = ['traecli.exe', 'traecli.cmd', 'traecli.bat'];
  const fileNames = opts.platform === 'win32' ? winNames : [TRAE_CLI_BINARY_NAME];
  return [
    ...expandPathBinaryCandidates(TRAE_CLI_BINARY_NAME, opts.platform, opts.env),
    ...expandExplicitDirsCandidates(
      getTraeCliStandaloneDirs({ platform: opts.platform, env: opts.env, homeDir: opts.homeDir }),
      fileNames,
      opts.platform,
    ),
  ];
}

/** Resolve the `traecli` executable path honoring `config.binaryPath`, `TRAE_CLI_PATH`, PATH, and standalone install dirs. */
export function resolveTraeCliBinaryPath(
  config?: ProviderConfig | { binaryPath?: string } | null,
  deps: BinaryResolveDeps = {},
): string {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const direct = typeof config?.binaryPath === 'string' ? config.binaryPath.trim() : '';
  if (direct) return direct;

  const envConfigured = readEnvCaseInsensitive(env, TRAE_CLI_PATH_ENV)?.trim();
  if (envConfigured) {
    return resolveExplicitBinaryCandidateSync(
      envConfigured,
      platform,
      deps.isExecutableFile ?? ((p) => isExecutableFileSync(p, platform)),
    ) ?? envConfigured;
  }

  return pickFirstExecutableSync(
    getTraeCliOrderedCandidates({ platform, env, homeDir: deps.homeDir }),
    platform,
    deps.isExecutableFile,
  ) ?? TRAE_CLI_BINARY_NAME;
}

/** Async binary resolution for availability probing (zero drift with `resolveTraeCliBinaryPath`). */
export async function resolveTraeCliBinaryPathAsync(
  config?: ProviderConfig | { binaryPath?: string } | null,
  deps: BinaryResolveAsyncDeps = {},
): Promise<string | null> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const rawOverride = (typeof config?.binaryPath === 'string' ? config.binaryPath.trim() : '')
    || readEnvCaseInsensitive(env, TRAE_CLI_PATH_ENV)?.trim()
    || '';

  if (rawOverride) {
    const check = deps.isExecutableFile ?? ((filePath: string) => defaultCheckFileExecutable(filePath, platform));
    const hasSep = rawOverride.includes('/') || rawOverride.includes('\\') || path.win32.isAbsolute(rawOverride);
    if (hasSep) {
      return await resolveExplicitBinaryCandidateAsync(rawOverride, platform, check);
    }
    return await pickFirstExecutableAsync(
      [
        ...expandPathBinaryCandidates(rawOverride, platform, env),
        ...expandExplicitDirsCandidates(
          getTraeCliStandaloneDirs({ platform, env, homeDir: deps.homeDir }),
          platform === 'win32' ? [`${rawOverride}.exe`, `${rawOverride}.cmd`, `${rawOverride}.bat`, rawOverride] : [rawOverride],
          platform,
        ),
      ],
      platform,
      check,
    );
  }

  return await pickFirstExecutableAsync(
    getTraeCliOrderedCandidates({ platform, env, homeDir: deps.homeDir }),
    platform,
    deps.isExecutableFile,
  );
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
      ? { ...process.env, ...(config.env as Record<string, string>) }
      : process.env;
    await super.connect({
      ...config,
      binaryPath: resolveTraeCliBinaryPath(config, { env }),
    });
  }

  protected override resolveBinaryPath(config: ProviderConfig | null): string {
    return resolveTraeCliBinaryPath(config);
  }

  notifyActiveDelegation(
    sessionId: string,
    notification: ProviderDelegationNotification,
  ): Promise<AgentDelegationNotificationResult> {
    return this.queueActiveAcpPrompt(sessionId, notification);
  }
}
