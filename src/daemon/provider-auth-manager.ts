import { spawn, type ChildProcess, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AGENT_AVAILABILITY_MSG,
} from '../../shared/agent-availability.js';
import {
  CODEBUDDY_BROWSER_ENVIRONMENT_VARIABLE,
  CODEBUDDY_ENVIRONMENT_VARIABLE,
  CODEBUDDY_NOOP_BROWSER_VALUE,
  CODEBUDDY_PROVIDER_IDS,
  CODEBUDDY_REGIONS,
} from '../../shared/codebuddy.js';
import {
  DOUBAO_CLI_NO_UPDATE_CHECK_ENV,
  DOUBAO_CLI_PROVIDER_ID,
} from '../../shared/doubao-cli.js';
import {
  PROVIDER_AUTH_MAX_QR_PNG_BYTES,
  PROVIDER_AUTH_MSG,
  PROVIDER_AUTH_STATUS,
  QODER_CLI_AUTH_PROVIDER_ID,
  isAutoLoginCapableAgentType,
  isTerminalProviderAuthStatus,
  validateSafeHttpsUrl,
  validateSafePngDataUrl,
  type AutoLoginCapableAgentType,
  type ProviderAuthCancelMessage,
  type ProviderAuthStartMessage,
  type ProviderAuthStateMessage,
  type ProviderAuthStatus,
  type ProviderAuthSubmitCodeMessage,
} from '../../shared/provider-auth.js';
import {
  TRAE_AUTH_ACCOUNT_TYPES,
  TRAE_CLI_PROVIDER_ID,
  isTraeAuthAccountType,
  type TraeAuthAccountType,
} from '../../shared/trae-cli.js';
import { resolveCodeBuddyBinaryPath } from '../agent/providers/codebuddy.js';
import { resolveDoubaoCliBinaryPath } from '../agent/providers/doubao-cli.js';
import { resolveTraeCliBinaryPath } from '../agent/providers/trae-cli.js';
import {
  markQoderCliAuthConfirmed,
  resolveQoderStandaloneCliPathSync,
} from '../agent/qoder-sdk-config.js';
import {
  prepareSpawnCommand,
  resolveExecutableForSpawn,
  type PreparedSpawnCommand,
} from '../agent/transport-paths.js';
import { PROVIDER_ERROR_CODES } from '../agent/transport-provider.js';
import { killProcessTree, type KillProcessTreeOptions } from '../util/kill-process-tree.js';
import logger from '../util/logger.js';
import { getActiveServerLink } from './active-server-link.js';

const DEFAULT_FLOW_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_AUTO_TRIGGER_COOLDOWN_MS = 15_000;
const DEFAULT_POST_SUCCESS_AUTO_COOLDOWN_MS = 60_000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// eslint-disable-next-line no-control-regex
const ANSI_CSI_OSC_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;
const URL_IN_TEXT_RE = /https:\/\/[^\s<>"'`)\]]+/gi;
const QUOTED_PNG_PATH_RE = /["']((?:[A-Za-z]:\\|\/)[^"'\r\n]+\.png)["']/gi;
const BARE_PNG_PATH_RE = /((?:[A-Za-z]:\\|\/)[^\s"'<>|?*\r\n]+\.png)\b/gi;
const CODE_PROMPT_RE = /paste\s+authorization\s+code|callback\s+url|verification\s+code|enter\s+(?:the\s+)?code/i;
const TRAE_CODE_PROMPT_RE = /copy\s+the\s+code|paste\s+it\s+below/i;
const UNKNOWN_FLAG_RE = /unknown\s+(?:flag|option)|unrecognized\s+(?:argument|option)|unexpected\s+argument/i;

export interface ProviderAuthSpawnChild {
  pid?: number;
  stdin: { write: (chunk: string) => boolean; end?: () => void } | null;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  killed?: boolean;
  exitCode?: number | null;
  once: ChildProcess['once'];
  on: ChildProcess['on'];
  kill: ChildProcess['kill'];
}

export interface ProviderAuthManagerDeps {
  sendState?: (msg: ProviderAuthStateMessage) => void;
  onAuthSucceeded?: (agentId: AutoLoginCapableAgentType) => Promise<void> | void;
  resolveBinary?: (agentId: AutoLoginCapableAgentType) => string;
  prepareCommand?: (
    binaryPath: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    platform: NodeJS.Platform,
  ) => PreparedSpawnCommand;
  spawnProcess?: (
    command: string,
    args: readonly string[],
    options: SpawnOptionsWithoutStdio,
  ) => ProviderAuthSpawnChild;
  killTree?: (child: ProviderAuthSpawnChild, opts?: KillProcessTreeOptions) => Promise<void>;
  readFile?: (filePath: string) => Promise<Buffer>;
  statFile?: (filePath: string) => Promise<{ size: number; isFile: () => boolean }>;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  flowTimeoutMs?: number;
  autoCooldownMs?: number;
  postSuccessAutoCooldownMs?: number;
  extraSafeTempDirs?: readonly string[];
}

interface ActiveAuthFlow {
  flowId: string;
  agentId: AutoLoginCapableAgentType;
  trigger: 'auto' | 'manual';
  accountType?: TraeAuthAccountType;
  sessionName?: string;
  state: ProviderAuthStateMessage;
  child: ProviderAuthSpawnChild | null;
  cancelled: boolean;
  terminating: boolean;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  canAcceptCode: boolean;
  sendCode?: (input: string) => void;
  donePromise: Promise<ProviderAuthStateMessage>;
  resolveDone: (finalState: ProviderAuthStateMessage) => void;
}

export function stripAnsiAndNormalizeLineEndings(raw: string): string {
  return raw
    .replace(ANSI_CSI_OSC_RE, '')
    .replace(/\r\n?/g, '\n');
}

export function extractSafeHttpsUrls(text: string): string[] {
  const cleaned = stripAnsiAndNormalizeLineEndings(text);
  const matches = cleaned.match(URL_IN_TEXT_RE) ?? [];
  const urls: string[] = [];
  for (const raw of matches) {
    const trimmed = raw.replace(/[.,;:!?]+$/, '');
    const valid = validateSafeHttpsUrl(trimmed);
    if (valid && !urls.includes(valid)) {
      urls.push(valid);
    }
  }
  return urls;
}

export function extractCandidatePngPaths(text: string): string[] {
  const cleaned = stripAnsiAndNormalizeLineEndings(text);
  const candidates: string[] = [];
  for (const re of [QUOTED_PNG_PATH_RE, BARE_PNG_PATH_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned)) !== null) {
      const candidate = m[1]?.trim();
      if (candidate && !candidates.includes(candidate)) {
        candidates.push(candidate);
      }
    }
  }
  return candidates;
}

function getSafeTempRoots(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  extraSafeTempDirs?: readonly string[],
): string[] {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const rawRoots: Array<string | undefined> = [
    extraSafeTempDirs ? undefined : tmpdir(),
    env.TMPDIR,
    env.TEMP,
    env.TMP,
    ...(extraSafeTempDirs ?? []),
  ];
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || env.LocalAppData?.trim();
    if (localAppData) rawRoots.push(pathMod.join(localAppData, 'Temp'));
  } else {
    rawRoots.push('/tmp', '/private/tmp', '/var/folders');
  }
  const normalized: string[] = [];
  for (const root of rawRoots) {
    if (!root || !root.trim()) continue;
    const resolved = pathMod.resolve(root.trim());
    if (!normalized.includes(resolved)) normalized.push(resolved);
  }
  return normalized;
}

export function isSafeTempPngPath(
  candidatePath: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  extraSafeTempDirs?: readonly string[],
): boolean {
  if (!candidatePath || /[\r\n\0]/.test(candidatePath)) return false;
  const effectivePlatform: NodeJS.Platform = /^[A-Za-z]:\\/.test(candidatePath) ? 'win32' : platform;
  const pathMod = effectivePlatform === 'win32' ? path.win32 : path.posix;
  if (!pathMod.isAbsolute(candidatePath)) return false;
  const resolved = pathMod.resolve(candidatePath);
  if (!resolved.toLowerCase().endsWith('.png')) return false;
  const roots = getSafeTempRoots(effectivePlatform, env, extraSafeTempDirs);
  return roots.some((root) => {
    const cmpRoot = effectivePlatform === 'win32' ? root.toLowerCase() : root;
    const cmpResolved = effectivePlatform === 'win32' ? resolved.toLowerCase() : resolved;
    const sep = effectivePlatform === 'win32' ? '\\' : '/';
    const prefix = cmpRoot.endsWith(sep) ? cmpRoot : `${cmpRoot}${sep}`;
    return cmpResolved.startsWith(prefix);
  });
}

const USER_CODE_LABELED_RE = /(?:user[\s_-]*code|device[\s_-]*code|verification[\s_-]*code|one[\s_-]*time[\s_-]*code|login[\s_-]*code|auth(?:orization)?[\s_-]*code|验证码|授权码|设备码|登录码|(?:^|\b)(?:enter|type|input)\s+(?:the\s+|this\s+)?code|(?<![a-zA-Z0-9_-])code(?=\s*[:：]))\s*[:：=]?\s*([A-Za-z0-9][A-Za-z0-9-]{3,31})/gi;

export function extractLabeledUserCode(raw: string): string | undefined {
  const withoutUrls = stripAnsiAndNormalizeLineEndings(raw).replace(/https?:\/\/\S+/gi, ' ');
  let lastMatch: string | undefined;
  for (const line of withoutUrls.split('\n')) {
    USER_CODE_LABELED_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = USER_CODE_LABELED_RE.exec(line)) !== null) {
      const candidate = match[1]?.trim();
      if (!candidate || !/[A-Z0-9-]/.test(candidate)) continue;
      lastMatch = candidate.slice(0, 64);
    }
  }
  return lastMatch;
}

export function sanitizeAuthErrorMessage(raw: unknown): string {
  const rawStr = raw instanceof Error ? raw.message : String(raw ?? 'Authentication failed');
  const cleaned = stripAnsiAndNormalizeLineEndings(rawStr)
    .replace(/https:\/\/([^\s/?#]+)(\/[^\s?#]*)?\?[^\s]*/gi, 'https://$1$2?[redacted]')
    .replace(/\b(?:Bearer\s+[A-Za-z0-9._-]+|sk-[A-Za-z0-9_-]{8,}|token=[A-Za-z0-9._-]+)\b/gi, '[REDACTED]')
    .trim();
  if (!cleaned) return 'Authentication failed';
  return cleaned.slice(0, 240);
}

function defaultResolveBinary(agentId: AutoLoginCapableAgentType, env: NodeJS.ProcessEnv): string {
  switch (agentId) {
    case CODEBUDDY_PROVIDER_IDS.CHINA:
      return resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.CHINA, {}, { env });
    case CODEBUDDY_PROVIDER_IDS.INTERNATIONAL:
      return resolveCodeBuddyBinaryPath(CODEBUDDY_REGIONS.INTERNATIONAL, {}, { env });
    case DOUBAO_CLI_PROVIDER_ID:
      return resolveDoubaoCliBinaryPath({}, { env });
    case TRAE_CLI_PROVIDER_ID:
      return resolveTraeCliBinaryPath({}, { env });
    case QODER_CLI_AUTH_PROVIDER_ID: {
      const standalone = resolveQoderStandaloneCliPathSync({ env });
      if (standalone) return standalone;
      return 'qodercli';
    }
  }
}

let modelCacheInvalidator: ((reason: string) => void) | null = null;

export function registerProviderAuthModelCacheInvalidator(fn: (reason: string) => void): void {
  modelCacheInvalidator = fn;
}

export async function defaultOnAuthSucceeded(agentId: AutoLoginCapableAgentType): Promise<void> {
  if (agentId === QODER_CLI_AUTH_PROVIDER_ID) {
    markQoderCliAuthConfirmed(true);
  }
  const { getProvider } = await import('../agent/provider-registry.js');
  const existingProvider = getProvider(agentId);
  let refreshSucceeded = false;
  if (existingProvider && typeof existingProvider.refreshAuthAfterLogin === 'function') {
    try {
      await existingProvider.refreshAuthAfterLogin({ source: 'login' });
      refreshSucceeded = true;
    } catch (err) {
      logger.warn({ err, agentId }, 'provider-auth: in-place auth refresh failed');
    }
  }
  try {
    const { clearAuthFailedTransportRuntimes } = await import('../agent/session-manager.js');
    clearAuthFailedTransportRuntimes(agentId, { providerAuthRefreshed: refreshSucceeded });
  } catch (err) {
    logger.debug({ err, agentId }, 'provider-auth: failed clearing stale AUTH_FAILED runtimes');
  }
  try {
    modelCacheInvalidator?.('provider_auth_succeeded');
  } catch {
    // ignore cache invalidation failures
  }
  const link = getActiveServerLink();
  try {
    const { detectInstalledAgentsWithMetadata } = await import('../agent/agent-availability.js');
    const detected = await detectInstalledAgentsWithMetadata({ forceRefresh: true });
    link?.send({
      type: AGENT_AVAILABILITY_MSG.RESULT,
      agents: detected.agents,
      checkedAt: detected.checkedAt,
    });
  } catch (err) {
    logger.debug({ err, agentId }, 'provider-auth: agent availability refresh failed after login');
  }
}

export class ProviderAuthManager {
  private readonly activeFlows = new Map<AutoLoginCapableAgentType, ActiveAuthFlow>();
  private readonly flowsById = new Map<string, ActiveAuthFlow>();
  private readonly completedPromises = new Map<string, Promise<ProviderAuthStateMessage>>();
  private readonly lastAutoTriggerAt = new Map<AutoLoginCapableAgentType, number>();
  private readonly lastAuthSucceededAt = new Map<AutoLoginCapableAgentType, number>();
  private readonly sendState: (msg: ProviderAuthStateMessage) => void;
  private readonly onAuthSucceeded: (agentId: AutoLoginCapableAgentType) => Promise<void> | void;
  private readonly resolveBinary: (agentId: AutoLoginCapableAgentType) => string;
  private readonly prepareCommand: NonNullable<ProviderAuthManagerDeps['prepareCommand']>;
  private readonly spawnProcess: NonNullable<ProviderAuthManagerDeps['spawnProcess']>;
  private readonly killTree: NonNullable<ProviderAuthManagerDeps['killTree']>;
  private readonly readFile: NonNullable<ProviderAuthManagerDeps['readFile']>;
  private readonly statFile: NonNullable<ProviderAuthManagerDeps['statFile']>;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly flowTimeoutMs: number;
  private readonly autoCooldownMs: number;
  private readonly postSuccessAutoCooldownMs: number;
  private readonly extraSafeTempDirs?: readonly string[];

  constructor(deps: ProviderAuthManagerDeps = {}) {
    this.platform = deps.platform ?? process.platform;
    this.env = deps.env ?? process.env;
    this.now = deps.now ?? (() => Date.now());
    this.flowTimeoutMs = deps.flowTimeoutMs ?? DEFAULT_FLOW_TIMEOUT_MS;
    this.autoCooldownMs = deps.autoCooldownMs ?? DEFAULT_AUTO_TRIGGER_COOLDOWN_MS;
    this.postSuccessAutoCooldownMs = deps.postSuccessAutoCooldownMs ?? DEFAULT_POST_SUCCESS_AUTO_COOLDOWN_MS;
    this.extraSafeTempDirs = deps.extraSafeTempDirs;
    this.sendState = deps.sendState ?? ((msg) => {
      try {
        getActiveServerLink()?.send(msg);
      } catch {
        // server link unavailable
      }
    });
    this.onAuthSucceeded = deps.onAuthSucceeded ?? defaultOnAuthSucceeded;
    this.resolveBinary = deps.resolveBinary ?? ((agentId) => defaultResolveBinary(agentId, this.env));
    this.prepareCommand = deps.prepareCommand ?? ((binaryPath, args, env, platform) => (
      prepareSpawnCommand(resolveExecutableForSpawn(binaryPath, env, platform), args, env, platform)
    ));
    this.spawnProcess = deps.spawnProcess ?? ((command, args, opts) => (
      spawn(command, [...args], opts) as unknown as ProviderAuthSpawnChild
    ));
    this.killTree = deps.killTree ?? ((child, opts) => (
      killProcessTree(child as unknown as ChildProcess, opts)
    ));
    this.readFile = deps.readFile ?? ((filePath) => readFile(filePath));
    this.statFile = deps.statFile ?? ((filePath) => stat(filePath));
  }

  getActiveFlow(agentId: AutoLoginCapableAgentType): ProviderAuthStateMessage | null {
    return this.activeFlows.get(agentId)?.state ?? null;
  }

  private canStartAutoFlow(agentId: AutoLoginCapableAgentType): boolean {
    const now = this.now();
    const lastSuccess = this.lastAuthSucceededAt.get(agentId) ?? 0;
    if (lastSuccess > 0 && now - lastSuccess < this.postSuccessAutoCooldownMs) {
      return false;
    }
    const last = this.lastAutoTriggerAt.get(agentId) ?? 0;
    if (last > 0 && now - last < this.autoCooldownMs) {
      return false;
    }
    return true;
  }

  maybeStartAutoAuth(
    agentId: string,
    error: { code?: string },
    sessionName?: string,
  ): ProviderAuthStateMessage | null {
    if (error.code !== PROVIDER_ERROR_CODES.AUTH_FAILED) return null;
    if (!isAutoLoginCapableAgentType(agentId)) return null;
    return this.startAuth({
      type: PROVIDER_AUTH_MSG.START,
      agentId,
      ...(sessionName ? { sessionName } : {}),
      trigger: 'auto',
    });
  }

  startAuth(msg: ProviderAuthStartMessage): ProviderAuthStateMessage | null {
    const requestedAccountType = msg.agentId === TRAE_CLI_PROVIDER_ID && isTraeAuthAccountType(msg.accountType)
      ? msg.accountType
      : undefined;
    const existing = this.activeFlows.get(msg.agentId);
    if (existing) {
      if (
        msg.agentId === TRAE_CLI_PROVIDER_ID
        && msg.trigger !== 'auto'
        && existing.state.needsAccountType === true
        && !existing.child
        && !existing.settled
        && !existing.cancelled
        && !existing.terminating
        && requestedAccountType !== undefined
      ) {
        existing.accountType = requestedAccountType;
        existing.trigger = 'manual';
        if (msg.sessionName) existing.sessionName = msg.sessionName;
        if (existing.timer) clearTimeout(existing.timer);
        existing.timer = setTimeout(() => {
          if (existing.settled) return;
          void this.terminateFlow(existing, PROVIDER_AUTH_STATUS.FAILED, {
            error: 'Authentication timed out',
          });
        }, this.flowTimeoutMs);
        existing.timer.unref?.();
        const nextState = this.updateFlowState(existing, PROVIDER_AUTH_STATUS.STARTING, {
          accountType: requestedAccountType,
          needsAccountType: undefined,
          needsCodeInput: undefined,
        });
        void this.runFlow(existing);
        return nextState;
      }
      if (msg.trigger !== 'auto') {
        if (msg.sessionName) {
          existing.sessionName = msg.sessionName;
        }
        existing.state = {
          ...existing.state,
          ...(msg.sessionName ? { sessionName: msg.sessionName } : {}),
          updatedAt: this.now(),
        };
        this.sendState(existing.state);
      }
      return existing.state;
    }
    if (msg.trigger === 'auto' && !this.canStartAutoFlow(msg.agentId)) {
      return null;
    }

    const flowId = `pauth_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    let resolveDone!: (finalState: ProviderAuthStateMessage) => void;
    const donePromise = new Promise<ProviderAuthStateMessage>((resolve) => {
      resolveDone = resolve;
    });

    const initialState: ProviderAuthStateMessage = {
      type: PROVIDER_AUTH_MSG.STATE,
      flowId,
      agentId: msg.agentId,
      status: PROVIDER_AUTH_STATUS.STARTING,
      ...(requestedAccountType !== undefined ? { accountType: requestedAccountType } : {}),
      ...(msg.sessionName ? { sessionName: msg.sessionName } : {}),
      updatedAt: this.now(),
    };

    const flow: ActiveAuthFlow = {
      flowId,
      agentId: msg.agentId,
      trigger: msg.trigger === 'auto' ? 'auto' : 'manual',
      ...(requestedAccountType !== undefined ? { accountType: requestedAccountType } : {}),
      sessionName: msg.sessionName,
      state: initialState,
      child: null,
      cancelled: false,
      terminating: false,
      settled: false,
      timer: null,
      canAcceptCode: false,
      donePromise,
      resolveDone,
    };

    this.activeFlows.set(msg.agentId, flow);
    this.flowsById.set(flowId, flow);
    this.lastAutoTriggerAt.set(msg.agentId, this.now());

    flow.timer = setTimeout(() => {
      if (flow.settled) return;
      void this.terminateFlow(flow, PROVIDER_AUTH_STATUS.FAILED, {
        error: 'Authentication timed out',
      });
    }, this.flowTimeoutMs);
    flow.timer.unref?.();

    this.sendState(initialState);
    void this.runFlow(flow);
    return initialState;
  }

  submitCode(msg: ProviderAuthSubmitCodeMessage): boolean {
    const flow = this.flowsById.get(msg.flowId);
    if (!flow || flow.settled || flow.cancelled || !flow.sendCode) return false;
    this.updateFlowState(flow, PROVIDER_AUTH_STATUS.COMPLETING, {
      needsCodeInput: flow.state.needsCodeInput,
    });
    // Never log submitted code or callback URL with auth params.
    flow.sendCode(msg.input);
    return true;
  }

  async cancelAuth(msg: ProviderAuthCancelMessage): Promise<boolean> {
    const flow = msg.flowId !== undefined
      ? this.flowsById.get(msg.flowId)
      : (msg.agentId ? this.activeFlows.get(msg.agentId) : undefined);
    if (!flow || flow.settled) return false;
    if (msg.agentId !== undefined && flow.state.agentId !== msg.agentId) return false;
    this.lastAutoTriggerAt.set(flow.agentId, this.now());
    await this.terminateFlow(flow, PROVIDER_AUTH_STATUS.CANCELLED, {
      message: 'Authentication cancelled',
    });
    return true;
  }

  async disposeAll(): Promise<void> {
    const active = [...this.activeFlows.values()];
    await Promise.all(active.map((flow) => this.terminateFlow(flow, PROVIDER_AUTH_STATUS.CANCELLED, {
      message: 'Authentication cancelled',
    })));
  }

  waitForFlow(flowId: string): Promise<ProviderAuthStateMessage> | null {
    return this.flowsById.get(flowId)?.donePromise ?? this.completedPromises.get(flowId) ?? null;
  }

  private updateFlowState(
    flow: ActiveAuthFlow,
    status: ProviderAuthStatus,
    patch: Partial<Omit<ProviderAuthStateMessage, 'type' | 'flowId' | 'agentId' | 'status' | 'updatedAt'>> = {},
  ): ProviderAuthStateMessage {
    if (flow.settled) return flow.state;
    const next: ProviderAuthStateMessage = {
      type: PROVIDER_AUTH_MSG.STATE,
      flowId: flow.flowId,
      agentId: flow.agentId,
      status,
      ...(flow.state.authUrl ? { authUrl: flow.state.authUrl } : {}),
      ...(flow.state.qrImageDataUrl ? { qrImageDataUrl: flow.state.qrImageDataUrl } : {}),
      ...(flow.state.userCode ? { userCode: flow.state.userCode } : {}),
      ...(flow.state.needsCodeInput !== undefined ? { needsCodeInput: flow.state.needsCodeInput } : {}),
      ...(flow.state.needsAccountType !== undefined ? { needsAccountType: flow.state.needsAccountType } : {}),
      ...(flow.state.accountType !== undefined ? { accountType: flow.state.accountType } : {}),
      ...(flow.sessionName ? { sessionName: flow.sessionName } : {}),
      ...patch,
      updatedAt: this.now(),
    };
    if (next.needsAccountType !== true) {
      delete next.needsAccountType;
    }
    if (isTerminalProviderAuthStatus(status)) {
      delete next.qrImageDataUrl;
      delete next.authUrl;
      delete next.needsCodeInput;
      delete next.needsAccountType;
      delete next.userCode;
    }
    flow.state = next;
    this.sendState(next);
    return next;
  }

  private async settleFlow(
    flow: ActiveAuthFlow,
    status: typeof PROVIDER_AUTH_STATUS.SUCCEEDED | typeof PROVIDER_AUTH_STATUS.FAILED | typeof PROVIDER_AUTH_STATUS.CANCELLED,
    patch: Partial<Omit<ProviderAuthStateMessage, 'type' | 'flowId' | 'agentId' | 'status' | 'updatedAt'>> = {},
  ): Promise<void> {
    if (flow.settled) return;
    if (status === PROVIDER_AUTH_STATUS.SUCCEEDED) {
      const prevSuccess = this.lastAuthSucceededAt.get(flow.agentId);
      this.lastAuthSucceededAt.set(flow.agentId, this.now());
      if (flow.state.status !== PROVIDER_AUTH_STATUS.COMPLETING) {
        this.updateFlowState(flow, PROVIDER_AUTH_STATUS.COMPLETING, patch);
      }
      try {
        await this.onAuthSucceeded(flow.agentId);
      } catch (err) {
        logger.debug({ err, agentId: flow.agentId }, 'provider-auth: post-auth refresh hook failed');
      }
      if (flow.settled || flow.cancelled || flow.terminating) {
        if (prevSuccess === undefined) this.lastAuthSucceededAt.delete(flow.agentId);
        else this.lastAuthSucceededAt.set(flow.agentId, prevSuccess);
        return;
      }
      this.lastAuthSucceededAt.set(flow.agentId, this.now());
    }
    const finalState = this.updateFlowState(flow, status, patch);
    flow.settled = true;
    if (flow.timer) {
      clearTimeout(flow.timer);
      flow.timer = null;
    }
    this.activeFlows.delete(flow.agentId);
    this.flowsById.delete(flow.flowId);
    this.completedPromises.set(flow.flowId, flow.donePromise);
    if (this.completedPromises.size > 64) {
      const oldestKey = this.completedPromises.keys().next().value;
      if (oldestKey) this.completedPromises.delete(oldestKey);
    }
    this.lastAutoTriggerAt.set(flow.agentId, this.now());
    flow.resolveDone(finalState);
  }

  private async terminateFlow(
    flow: ActiveAuthFlow,
    status: typeof PROVIDER_AUTH_STATUS.FAILED | typeof PROVIDER_AUTH_STATUS.CANCELLED,
    patch: { message?: string; error?: string },
  ): Promise<void> {
    if (flow.settled || flow.terminating) return;
    flow.terminating = true;
    flow.cancelled = status === PROVIDER_AUTH_STATUS.CANCELLED;
    const child = flow.child;
    flow.child = null;
    if (child) {
      await this.killTree(child, {
        ownsProcessGroup: this.platform !== 'win32',
      }).catch(() => {});
    }
    await this.settleFlow(flow, status, patch);
  }

  private spawnPrepared(
    binaryPath: string,
    args: readonly string[],
    extraEnv: Record<string, string> = {},
  ): ProviderAuthSpawnChild {
    const childEnv: NodeJS.ProcessEnv = { ...this.env };
    if (this.platform === 'win32') {
      const overrideKeysLower = new Set(Object.keys(extraEnv).map((k) => k.toLowerCase()));
      for (const existingKey of Object.keys(childEnv)) {
        if (overrideKeysLower.has(existingKey.toLowerCase())) {
          delete childEnv[existingKey];
        }
      }
    }
    Object.assign(childEnv, extraEnv);
    const prepared = this.prepareCommand(binaryPath, args, childEnv, this.platform);
    const spawnOpts: SpawnOptionsWithoutStdio = {
      shell: false,
      windowsHide: true,
      detached: this.platform !== 'win32',
      ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    };
    return this.spawnProcess(prepared.command, prepared.args, spawnOpts);
  }

  private async runFlow(flow: ActiveAuthFlow): Promise<void> {
    try {
      if (flow.agentId === CODEBUDDY_PROVIDER_IDS.CHINA || flow.agentId === CODEBUDDY_PROVIDER_IDS.INTERNATIONAL) {
        await this.runCodeBuddyFlow(flow, flow.agentId);
        return;
      }
      if (flow.agentId === DOUBAO_CLI_PROVIDER_ID) {
        await this.runDoubaoFlow(flow);
        return;
      }
      if (flow.agentId === TRAE_CLI_PROVIDER_ID) {
        await this.runTraeFlow(flow);
        return;
      }
      if (flow.agentId === QODER_CLI_AUTH_PROVIDER_ID) {
        await this.runQoderFlow(flow);
        return;
      }
      await this.settleFlow(flow, PROVIDER_AUTH_STATUS.FAILED, {
        error: `Unsupported provider auth agent: ${String(flow.agentId)}`,
      });
    } catch (err) {
      if (!flow.settled) {
        await this.terminateFlow(flow, PROVIDER_AUTH_STATUS.FAILED, {
          error: sanitizeAuthErrorMessage(err),
        });
      }
    }
  }

  private async runCodeBuddyFlow(
    flow: ActiveAuthFlow,
    agentId: typeof CODEBUDDY_PROVIDER_IDS.CHINA | typeof CODEBUDDY_PROVIDER_IDS.INTERNATIONAL,
  ): Promise<void> {
    const region = agentId === CODEBUDDY_PROVIDER_IDS.CHINA
      ? CODEBUDDY_REGIONS.CHINA
      : CODEBUDDY_REGIONS.INTERNATIONAL;
    const preferredMethodId = region === CODEBUDDY_REGIONS.CHINA ? 'internal' : 'external';
    const binaryPath = this.resolveBinary(agentId);
    const child = this.spawnPrepared(binaryPath, ['--acp'], {
      [CODEBUDDY_ENVIRONMENT_VARIABLE]: region,
      [CODEBUDDY_BROWSER_ENVIRONMENT_VARIABLE]: CODEBUDDY_NOOP_BROWSER_VALUE,
    });
    flow.child = child;

    let stdoutBuffer = '';
    let stderrTail = '';
    let initMethodId = preferredMethodId;
    let initAlreadyAuthenticated = false;
    let initResolve!: () => void;
    let initReject!: (err: Error) => void;
    let authResolve!: () => void;
    let authReject!: (err: Error) => void;
    const initPromise = new Promise<void>((res, rej) => { initResolve = res; initReject = rej; });
    const authPromise = new Promise<void>((res, rej) => { authResolve = res; authReject = rej; });
    // Avoid unhandled rejection if initPromise rejects before authPromise is awaited.
    authPromise.catch(() => {});

    const sendRpc = (payload: Record<string, unknown>) => {
      if (flow.settled || !child.stdin) return;
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutBuffer += String(chunk);
      let idx: number;
      while ((idx = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, idx).replace(/\r$/, '').trim();
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        if (!line) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (msg.method === '_codebuddy.ai/authUrl') {
          const params = msg.params as Record<string, unknown> | undefined;
          const authUrl = validateSafeHttpsUrl(params?.authUrl);
          if (authUrl && !flow.settled) {
            this.updateFlowState(flow, PROVIDER_AUTH_STATUS.AWAITING_USER, { authUrl });
          }
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            const errObj = msg.error as Record<string, unknown>;
            initReject(new Error(String(errObj.message ?? 'ACP initialize failed')));
          } else {
            const result = msg.result as Record<string, unknown> | undefined;
            const authObj = result?.auth && typeof result.auth === 'object'
              ? (result.auth as Record<string, unknown>)
              : undefined;
            if (
              result?.authenticated === true
              || result?.isAuthenticated === true
              || result?.authState === 'authenticated'
              || authObj?.authenticated === true
              || authObj?.isAuthenticated === true
            ) {
              initAlreadyAuthenticated = true;
            }
            const authMethods = Array.isArray(result?.authMethods) ? result.authMethods : [];
            const matched = authMethods.find((m) => (
              m && typeof m === 'object' && (m as Record<string, unknown>).id === preferredMethodId
            ));
            if (matched && typeof (matched as Record<string, unknown>).id === 'string') {
              initMethodId = (matched as Record<string, unknown>).id as string;
            }
            initResolve();
          }
          continue;
        }
        if (msg.id === 2) {
          if (msg.error) {
            const errObj = msg.error as Record<string, unknown>;
            authReject(new Error(String(errObj.message ?? 'CodeBuddy authentication failed')));
          } else {
            authResolve();
          }
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrTail = `${stderrTail}${String(chunk)}`.slice(-2048);
    });

    child.once('error', (err) => {
      initReject(err);
      authReject(err);
    });

    child.once('close', (code) => {
      if (flow.settled || flow.cancelled || flow.terminating) return;
      const err = new Error(stderrTail.trim() || `CodeBuddy login exited with code ${String(code ?? 'null')}`);
      initReject(err);
      authReject(err);
    });

    sendRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'imcodes', version: '1.0.0' },
      },
    });

    await initPromise;
    if (flow.settled || flow.cancelled) return;

    // Avoid calling ACP `authenticate` when initialize already reports an
    // active authenticated session on an auto-triggered flow — CodeBuddy CLI
    // logs out and revokes the server session when re-authenticating an
    // already logged-in session.
    if (flow.trigger === 'auto' && initAlreadyAuthenticated) {
      await this.killTree(child, { ownsProcessGroup: this.platform !== 'win32' }).catch(() => {});
      flow.child = null;
      await this.settleFlow(flow, PROVIDER_AUTH_STATUS.SUCCEEDED);
      return;
    }

    sendRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'authenticate',
      params: { methodId: initMethodId },
    });

    await authPromise;
    if (flow.settled || flow.cancelled) return;

    await this.killTree(child, { ownsProcessGroup: this.platform !== 'win32' }).catch(() => {});
    flow.child = null;
    await this.settleFlow(flow, PROVIDER_AUTH_STATUS.SUCCEEDED);
  }

  private async runDoubaoFlow(flow: ActiveAuthFlow): Promise<void> {
    const binaryPath = this.resolveBinary(DOUBAO_CLI_PROVIDER_ID);
    const child = this.spawnPrepared(binaryPath, ['login', '--qr=png'], {
      [DOUBAO_CLI_NO_UPDATE_CHECK_ENV]: '1',
    });
    flow.child = child;

    let combinedTail = '';
    const loadedPngPaths = new Set<string>();
    let pendingPngRead: Promise<void> = Promise.resolve();

    const handleOutputChunk = (rawChunk: Buffer | string) => {
      combinedTail = `${combinedTail}${String(rawChunk)}`.slice(-8192);
      if (flow.settled || flow.cancelled) return;
      const urls = extractSafeHttpsUrls(combinedTail);
      const authUrl = urls[urls.length - 1];
      if (authUrl && authUrl !== flow.state.authUrl) {
        this.updateFlowState(flow, PROVIDER_AUTH_STATUS.AWAITING_USER, { authUrl });
      }
      const pngPaths = extractCandidatePngPaths(combinedTail);
      for (const candidate of pngPaths) {
        if (loadedPngPaths.has(candidate)) continue;
        if (!isSafeTempPngPath(candidate, this.platform, this.env, this.extraSafeTempDirs)) continue;
        loadedPngPaths.add(candidate);
        pendingPngRead = pendingPngRead.then(async () => {
          if (flow.settled || flow.cancelled) return;
          try {
            const info = await this.statFile(candidate);
            if (!info.isFile() || info.size <= PNG_MAGIC.length || info.size > PROVIDER_AUTH_MAX_QR_PNG_BYTES) {
              return;
            }
            const bytes = await this.readFile(candidate);
            if (bytes.length < PNG_MAGIC.length || !bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
              return;
            }
            const qrImageDataUrl = validateSafePngDataUrl(`data:image/png;base64,${bytes.toString('base64')}`);
            if (qrImageDataUrl && !flow.settled && !flow.cancelled) {
              this.updateFlowState(flow, PROVIDER_AUTH_STATUS.AWAITING_USER, { qrImageDataUrl });
            }
          } catch {
            // PNG may be written slightly after print or cleaned up after auth
          }
        });
      }
    };

    child.stdout?.on('data', handleOutputChunk);
    child.stderr?.on('data', handleOutputChunk);

    await this.awaitCliLoginExit(flow, child, () => combinedTail, 'Doubao login failed', pendingPngRead);
  }

  private async runTraeFlow(flow: ActiveAuthFlow): Promise<void> {
    if (!flow.accountType) {
      this.updateFlowState(flow, PROVIDER_AUTH_STATUS.AWAITING_USER, {
        needsAccountType: true,
      });
      return;
    }

    const binaryPath = this.resolveBinary(TRAE_CLI_PROVIDER_ID);
    const accountFlag = flow.accountType === TRAE_AUTH_ACCOUNT_TYPES.ENTERPRISE
      ? '--enterprise'
      : '--personal';

    const runAttempt = async (args: readonly string[], allowLegacyFallback: boolean): Promise<boolean> => {
      const child = this.spawnPrepared(binaryPath, args);
      flow.child = child;
      flow.canAcceptCode = true;
      flow.sendCode = (input: string) => {
        if (!child.stdin || flow.settled || flow.cancelled) return;
        child.stdin.write(`${input.trim()}\n`);
      };

      let combinedTail = '';
      let sawAuthUrl = false;
      const handleOutputChunk = (rawChunk: Buffer | string) => {
        combinedTail = `${combinedTail}${String(rawChunk)}`.slice(-8192);
        if (flow.settled || flow.cancelled) return;
        const cleaned = stripAnsiAndNormalizeLineEndings(combinedTail);
        const urls = extractSafeHttpsUrls(cleaned);
        const authUrl = urls[urls.length - 1];
        if (authUrl) sawAuthUrl = true;
        const promptSeen = CODE_PROMPT_RE.test(cleaned) || TRAE_CODE_PROMPT_RE.test(cleaned);
        if ((authUrl && authUrl !== flow.state.authUrl) || (promptSeen && !flow.state.needsCodeInput)) {
          this.updateFlowState(flow, PROVIDER_AUTH_STATUS.AWAITING_USER, {
            ...(authUrl ? { authUrl } : {}),
            needsCodeInput: true,
            needsAccountType: undefined,
            accountType: flow.accountType,
          });
        }
      };

      child.stdout?.on('data', handleOutputChunk);
      child.stderr?.on('data', handleOutputChunk);

      return this.awaitCliLoginExit(
        flow,
        child,
        () => combinedTail,
        'TRAE login failed',
        undefined,
        allowLegacyFallback
          ? (code) => code !== 0 && code !== null && !sawAuthUrl && UNKNOWN_FLAG_RE.test(combinedTail)
          : undefined,
      );
    };

    const retryLegacy = await runAttempt(['login', accountFlag], true);
    if (retryLegacy && !flow.settled && !flow.cancelled && !flow.terminating) {
      await runAttempt(['login'], false);
    }
  }

  private async runQoderFlow(flow: ActiveAuthFlow): Promise<void> {
    const binaryPath = this.resolveBinary(QODER_CLI_AUTH_PROVIDER_ID);
    const child = this.spawnPrepared(binaryPath, ['login']);
    flow.child = child;

    let combinedTail = '';
    const handleOutputChunk = (rawChunk: Buffer | string) => {
      combinedTail = `${combinedTail}${String(rawChunk)}`.slice(-8192);
      if (flow.settled || flow.cancelled) return;
      const cleaned = stripAnsiAndNormalizeLineEndings(combinedTail);
      const urls = extractSafeHttpsUrls(cleaned);
      const authUrl = urls[urls.length - 1];
      const userCode = extractLabeledUserCode(cleaned);
      const promptSeen = CODE_PROMPT_RE.test(cleaned);
      if (promptSeen && !flow.sendCode) {
        flow.canAcceptCode = true;
        flow.sendCode = (input: string) => {
          if (!child.stdin || flow.settled || flow.cancelled) return;
          child.stdin.write(`${input.trim()}\n`);
        };
      }
      if (
        (authUrl && authUrl !== flow.state.authUrl)
        || (userCode && userCode !== flow.state.userCode)
        || (promptSeen && !flow.state.needsCodeInput)
      ) {
        this.updateFlowState(flow, PROVIDER_AUTH_STATUS.AWAITING_USER, {
          ...(authUrl ? { authUrl } : {}),
          ...(userCode ? { userCode } : {}),
          ...(promptSeen ? { needsCodeInput: true } : {}),
        });
      }
    };

    child.stdout?.on('data', handleOutputChunk);
    child.stderr?.on('data', handleOutputChunk);

    await this.awaitCliLoginExit(flow, child, () => combinedTail, 'Qoder login failed');
  }

  private async awaitCliLoginExit(
    flow: ActiveAuthFlow,
    child: ProviderAuthSpawnChild,
    getTail: () => string,
    defaultError: string,
    beforeSettle?: Promise<void>,
    shouldRetry?: (code: number | null) => boolean,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let finished = false;
      const finishError = (err: unknown) => {
        if (finished) return;
        finished = true;
        void (async () => {
          if (beforeSettle) await beforeSettle.catch(() => {});
          if (!flow.settled && !flow.cancelled && !flow.terminating) {
            await this.settleFlow(flow, PROVIDER_AUTH_STATUS.FAILED, {
              error: sanitizeAuthErrorMessage(err),
            });
          }
          resolve(false);
        })();
      };

      child.once('error', (err) => {
        flow.child = null;
        finishError(err);
      });
      child.once('close', (code) => {
        flow.child = null;
        if (finished) return;
        finished = true;
        void (async () => {
          if (beforeSettle) await beforeSettle.catch(() => {});
          if (flow.settled || flow.cancelled || flow.terminating) {
            resolve(false);
            return;
          }
          if (code === 0) {
            await this.settleFlow(flow, PROVIDER_AUTH_STATUS.SUCCEEDED);
            resolve(false);
            return;
          }
          if (shouldRetry?.(code)) {
            resolve(true);
            return;
          }
          const tail = stripAnsiAndNormalizeLineEndings(getTail()).trim();
          await this.settleFlow(flow, PROVIDER_AUTH_STATUS.FAILED, {
            error: sanitizeAuthErrorMessage(tail || `${defaultError} (exit ${String(code ?? 'null')})`),
          });
          resolve(false);
        })();
      });
    });
  }
}

export const providerAuthManager = new ProviderAuthManager();
