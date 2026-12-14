import path from 'node:path';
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
  DOUBAO_CLI_BINARY_NAME,
  DOUBAO_CLI_NO_UPDATE_CHECK_ENV,
  DOUBAO_CLI_PATH_ENV,
  DOUBAO_CLI_PROVIDER_ID,
} from '../../../shared/doubao-cli.js';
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

/** Official native runtime root matching `@bytedance/doubao-cli/scripts/runtime.cjs`. */
export function getDoubaoNativeAppRoot(opts: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
} = {}): string {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const userHome = resolveProviderUserHome({ platform, env, homeDir: opts.homeDir });
  const pathMod = getPathModule(platform, userHome);
  if (platform === 'darwin') {
    return pathMod.join(userHome, 'Library', 'Application Support', 'doubao_cli', 'app');
  }
  if (platform === 'win32') {
    const localAppData = readEnvCaseInsensitive(env, 'LOCALAPPDATA')?.trim()
      || pathMod.join(userHome, 'AppData', 'Local');
    return pathMod.join(localAppData, 'doubao_cli', 'app');
  }
  const xdgDataHome = env.XDG_DATA_HOME?.trim() || pathMod.join(userHome, '.local', 'share');
  return pathMod.join(xdgDataHome, 'doubao_cli', 'app');
}

/** Direct native binary paths under `<appRoot>/current` (bypassing npm / `run.cjs`). */
export function getDoubaoNativeBinaryCandidates(opts: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
} = {}): string[] {
  const platform = opts.platform ?? process.platform;
  const appRoot = getDoubaoNativeAppRoot({ platform, env: opts.env, homeDir: opts.homeDir });
  const pathMod = getPathModule(platform, appRoot);
  const exe = platform === 'win32' ? `${DOUBAO_CLI_BINARY_NAME}.exe` : DOUBAO_CLI_BINARY_NAME;
  return [pathMod.join(appRoot, 'current', exe)];
}

function getDoubaoOrderedCandidates(opts: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homeDir?: string;
}): string[] {
  // Always check native `<appRoot>/current/doubao[.exe]` BEFORE `PATH` so npm/Node wrappers are bypassed.
  return [
    ...getDoubaoNativeBinaryCandidates({ platform: opts.platform, env: opts.env, homeDir: opts.homeDir }),
    ...expandPathBinaryCandidates(DOUBAO_CLI_BINARY_NAME, opts.platform, opts.env),
  ];
}

/** Resolve the `doubao` binary preferring `config.binaryPath`, `DOUBAO_CLI_PATH`, official native `current/`, then PATH. */
export function resolveDoubaoCliBinaryPath(
  config?: ProviderConfig | { binaryPath?: string } | null,
  deps: BinaryResolveDeps = {},
): string {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const direct = typeof config?.binaryPath === 'string' ? config.binaryPath.trim() : '';
  if (direct) return direct;

  const envConfigured = readEnvCaseInsensitive(env, DOUBAO_CLI_PATH_ENV)?.trim();
  if (envConfigured) {
    return resolveExplicitBinaryCandidateSync(
      envConfigured,
      platform,
      deps.isExecutableFile ?? ((p) => isExecutableFileSync(p, platform)),
    ) ?? envConfigured;
  }

  return pickFirstExecutableSync(
    getDoubaoOrderedCandidates({ platform, env, homeDir: deps.homeDir }),
    platform,
    deps.isExecutableFile,
  ) ?? DOUBAO_CLI_BINARY_NAME;
}

/** Async binary resolution for availability probing (zero drift with `resolveDoubaoCliBinaryPath`). */
export async function resolveDoubaoCliBinaryPathAsync(
  config?: ProviderConfig | { binaryPath?: string } | null,
  deps: BinaryResolveAsyncDeps = {},
): Promise<string | null> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const rawOverride = (typeof config?.binaryPath === 'string' ? config.binaryPath.trim() : '')
    || readEnvCaseInsensitive(env, DOUBAO_CLI_PATH_ENV)?.trim()
    || '';

  if (rawOverride) {
    const check = deps.isExecutableFile ?? ((filePath: string) => defaultCheckFileExecutable(filePath, platform));
    const hasSep = rawOverride.includes('/') || rawOverride.includes('\\') || path.win32.isAbsolute(rawOverride);
    if (hasSep) {
      return await resolveExplicitBinaryCandidateAsync(rawOverride, platform, check);
    }
    const appRoot = getDoubaoNativeAppRoot({ platform, env, homeDir: deps.homeDir });
    const currentDir = getPathModule(platform, appRoot).join(appRoot, 'current');
    return await pickFirstExecutableAsync(
      [
        ...expandExplicitDirsCandidates(
          [currentDir],
          [platform === 'win32' ? `${rawOverride}.exe` : rawOverride],
          platform,
        ),
        ...expandPathBinaryCandidates(rawOverride, platform, env),
      ],
      platform,
      check,
    );
  }

  return await pickFirstExecutableAsync(
    getDoubaoOrderedCandidates({ platform, env, homeDir: deps.homeDir }),
    platform,
    deps.isExecutableFile,
  );
}

const DOUBAO_CLI_PROFILE: AcpCliProviderProfile = {
  id: DOUBAO_CLI_PROVIDER_ID,
  displayName: 'Doubao CLI',
  binary: DOUBAO_CLI_BINARY_NAME,
  args: ['acp', 'serve'],
  approval: 'auto-allow',
  loadFailure: 'error',
  privacySafeErrors: true,
  compact: {
    execution: 'unsupported',
    verified: false,
    completion: 'none',
    cancellation: 'provider-cancel',
    reason: 'Doubao CLI ACP /compact RPC has not been verified; /compact is passed through as ordinary input.',
  },
};

/**
 * ByteDance Doubao CLI ACP transport provider (`doubao acp serve`).
 * Launches the native binary directly without Node/npm and injects `DOUBAO_CLI_NO_UPDATE_CHECK=1`.
 */
export class DoubaoCliProvider extends KimiSdkProvider {
  constructor() {
    super(DOUBAO_CLI_PROFILE);
    this.capabilities.activeDelegationNotification = AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE;
  }

  override async connect(config: ProviderConfig): Promise<void> {
    const env = config.env && typeof config.env === 'object'
      ? { ...(config.env as Record<string, string>) }
      : {};
    const mergedEnv = { ...process.env, ...env };
    await super.connect({
      ...config,
      binaryPath: resolveDoubaoCliBinaryPath(config, { env: mergedEnv }),
      env: {
        ...env,
        [DOUBAO_CLI_NO_UPDATE_CHECK_ENV]: '1',
      },
    });
  }

  protected override resolveBinaryPath(config: ProviderConfig | null): string {
    return resolveDoubaoCliBinaryPath(config);
  }

  protected override mapStartError(error: unknown, stderrTail: string): unknown {
    const msg = error instanceof Error ? error.message : String(error ?? '');
    const combined = `${stderrTail}\n${msg}`;
    if (/auth_unavailable|doubao\s+login|请运行\s*doubao\s*login/i.test(combined)) {
      return this.makeError(
        PROVIDER_ERROR_CODES.AUTH_FAILED,
        'Doubao CLI authentication is required. Run `doubao login` and retry.',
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
