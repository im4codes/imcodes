/**
 * Strongly-typed in-process TypeScript SDK for IM.codes remote nodes,
 * Cloud Docs, and local session messaging.
 *
 * Delegates directly to `createDaemonMachineToolDeps`, `runCloudDocsCli`, and
 * the local daemon hook client — zero duplicated HTTP/WS/P2P/auth logic and
 * full managed-session fail-closed authority enforcement.
 */
import {
  computerUseDocs,
  type ComputerUseDocTopic,
  type ComputerUseOutcome,
  type ComputerUseResult,
  type ComputerUseToolName,
} from '../../shared/computer-use.js';
import type {
  MachineControlMode,
  MachineKvmFeature,
} from '../../shared/controlled-node-capabilities.js';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../../shared/imcodes-send.js';
import type { MachineFileTransferTransport } from '../../shared/machine-direct-file-transfer.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import type {
  PortForwardTransport,
  PortForwardTransportPref,
  PortForwardTunnelSummary,
} from '../../shared/port-forward.js';
import type {
  ExecWorkloadSummary,
  RemoteExecOutcome,
  RemoteExecOutputChunk,
  RemoteExecShell,
} from '../../shared/remote-exec.js';
import {
  SEND_COMMAND_HOOK_PATH,
  SEND_COMMAND_HOOK_TIMEOUT_MS,
  sendCommandText,
  validateSendCommandRequest,
} from '../../shared/send-command-mode.js';
import { SHARED_MACHINE_AUTHORITY_ACTOR_KIND } from '../../shared/shared-machine-authority.js';
import { runCloudDocsCli, type CloudDocsCliResult } from '../cli/cloud-docs.js';
import { postToHookServer } from '../cli/hook-client.js';
import { extractShellSession1Payload } from '../cli/machine-rcu.js';
import { resolveLiveHookPort } from '../daemon/hook-port.js';
import {
  createDaemonMachineToolDeps,
  loadDaemonCredential,
  type DaemonCredential,
  type DaemonMachineToolDepsOverrides,
} from '../daemon/machine-mcp-deps.js';
import type {
  ComputerUseToolResult,
  MachineExecListToolResult,
  MachineExecStopToolResult,
  MachineExecToolResult,
  MachineFileToolResult,
  MachineSummaryForTool,
  MachineToolDeps,
} from '../daemon/memory-mcp-tools.js';
import {
  createSessionSharedMachineAuthorityRefresher,
  createSessionTurnAuthorityStateLoader,
  type RefreshSharedMachineAuthorityFn,
} from '../daemon/shared-machine-authority.js';
import { detectSenderSession } from '../util/detect-session.js';
import { imcodesStateDir } from '../util/imcodes-state-dir.js';

export * from './external-mcp.js';

export type {
  CloudDocsCliResult,
  ComputerUseDocTopic,
  ComputerUseOutcome,
  ComputerUseResult,
  ComputerUseToolName,
  ComputerUseToolResult,
  ExecWorkloadSummary,
  MachineControlMode,
  MachineExecListToolResult,
  MachineExecStopToolResult,
  MachineExecToolResult,
  MachineFileToolResult,
  MachineFileTransferTransport,
  MachineKvmFeature,
  MachineSummaryForTool,
  MCPErrorReason,
  PortForwardTransport,
  PortForwardTransportPref,
  PortForwardTunnelSummary,
  RemoteExecOutcome,
  RemoteExecOutputChunk,
  RemoteExecShell,
};

export interface ImcodesSdkErrorInit {
  reason?: MCPErrorReason;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  payload?: unknown;
  cause?: unknown;
}

export class ImcodesSdkError extends Error {
  readonly reason?: MCPErrorReason;
  readonly exitCode?: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly payload?: unknown;

  constructor(message: string, init: ImcodesSdkErrorInit = {}) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = 'ImcodesSdkError';
    if (init.reason !== undefined) this.reason = init.reason;
    if (init.exitCode !== undefined) this.exitCode = init.exitCode;
    if (init.stdout !== undefined) this.stdout = init.stdout;
    if (init.stderr !== undefined) this.stderr = init.stderr;
    if (init.payload !== undefined) this.payload = init.payload;
  }
}

export class ImcodesTimeoutError extends ImcodesSdkError {
  constructor(message: string, init: ImcodesSdkErrorInit = {}) {
    super(message, init);
    this.name = 'ImcodesTimeoutError';
  }
}

export class ImcodesIndeterminateError extends ImcodesSdkError {
  constructor(message: string, init: ImcodesSdkErrorInit = {}) {
    super(message, init);
    this.name = 'ImcodesIndeterminateError';
  }
}

export interface SdkExecResult extends MachineExecToolResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

export interface SdkFileSendResult {
  ok: true;
  machine: string;
  remotePath: string;
  size: number;
  transport: MachineFileTransferTransport;
  attachmentId: string;
}

export interface SdkFileFetchResult {
  ok: true;
  machine: string;
  destinationPath: string;
  size: number;
  transport: MachineFileTransferTransport;
  attachmentId: string;
}

export interface SdkPortForwardOpenOptions {
  targetNode: string;
  targetPort: number;
  listenPort?: number;
  listenNode?: string;
  targetHost?: string;
  ttlSeconds?: number;
  transport?: PortForwardTransportPref;
  label?: string;
  signal?: AbortSignal;
}

export interface SdkPortForwardCloseOptions {
  tunnelId?: string;
  all?: boolean;
  node?: string;
  signal?: AbortSignal;
}

export interface SdkPortForwardCloseResult {
  ok: true;
  closedCount: number;
  closedTunnelIds: string[];
}

export interface SdkExecOptions {
  shell?: RemoteExecShell;
  timeoutMs?: number;
  onOutput?: (chunk: RemoteExecOutputChunk) => void | Promise<void>;
  signal?: AbortSignal;
  check?: boolean;
}

export interface SdkExecManyOptions {
  concurrency?: number;
  shell?: RemoteExecShell;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SdkRcuOptions {
  arguments?: Record<string, unknown>;
  timeoutMs?: number;
  signal?: AbortSignal;
  check?: boolean;
}

export interface SdkSendOptions {
  files?: string[];
  reply?: boolean;
  force?: boolean;
  command?: boolean;
}

export interface SdkSendResult {
  ok: boolean;
  target?: string;
  queued?: boolean;
  delivered?: string[];
  dispatchId?: string;
  messageId?: string;
  raw?: Record<string, unknown>;
  error?: string;
}

export interface ImcodesClientOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  loadCredential?: () => Promise<DaemonCredential | null>;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  participantTurnRequired?: () => Promise<boolean>;
  isOwnerTurnAuthority?: () => Promise<boolean>;
  createDaemonMachineToolDeps?: (overrides: DaemonMachineToolDepsOverrides) => Partial<MachineToolDeps>;
  localComputerUseCall?: DaemonMachineToolDepsOverrides['localComputerUseCall'];
  runCloudDocsCli?: typeof runCloudDocsCli;
  resolveLiveHookPort?: (home?: string) => Promise<number | null>;
  postToHookServer?: typeof postToHookServer;
  detectSenderSession?: () => Promise<string>;
}

const DEFAULT_EXEC_MANY_CONCURRENCY = 8;

function normalizeExecResult(res: MachineExecToolResult): SdkExecResult {
  const exitCode = res.exitCode ?? (res.outcome === 'completed' && res.ok ? 0 : null);
  const timedOut = Boolean(res.timedOut || res.outcome === 'node_timeout');
  const ok = Boolean(res.outcome === 'completed' && res.ok !== false && (exitCode === null || exitCode === 0));
  return {
    ...res,
    ok,
    exitCode,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    timedOut,
    truncated: Boolean(res.truncated),
  };
}

function throwForExecResult(machine: string, command: string, res: SdkExecResult): never {
  const detail = res.error ?? res.diagnostic ?? res.stderr.trim() ?? res.reason ?? res.outcome;
  const init: ImcodesSdkErrorInit = {
    reason: res.reason,
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    payload: res,
  };
  if (res.outcome === 'node_timeout' || res.timedOut) {
    throw new ImcodesTimeoutError(`exec timed out on ${machine}: ${detail}`, init);
  }
  if (res.outcome === 'dispatched_no_result') {
    throw new ImcodesIndeterminateError(`exec outcome indeterminate on ${machine}: ${detail}`, init);
  }
  const summary = res.exitCode !== null
    ? `exec failed on ${machine} (exit ${res.exitCode}): ${command}`
    : `exec failed on ${machine} (${res.outcome}): ${detail}`;
  throw new ImcodesSdkError(summary, init);
}

export class ImcodesClient {
  private readonly env: NodeJS.ProcessEnv;
  private readonly options: ImcodesClientOptions;

  constructor(options: ImcodesClientOptions = {}) {
    this.options = options;
    this.env = options.env ?? process.env;
  }

  private buildAuthorityConfig() {
    const useCustomAuthority = this.options.loadSharedMachineAuthority !== undefined
      || this.options.participantTurnRequired !== undefined
      || this.options.isOwnerTurnAuthority !== undefined;
    // Always evaluate managed-session authority live against real `env` so
    // long-lived clients never hold stale turn state and `homeDir` can never
    // bypass participant/owner enforcement.
    const turnAuthorityLoader = useCustomAuthority
      ? null
      : createSessionTurnAuthorityStateLoader({ env: this.env });
    const loadSharedMachineAuthority = this.options.loadSharedMachineAuthority
      ?? (async () => (await turnAuthorityLoader!()).authority);
    const participantTurnRequired = this.options.participantTurnRequired
      ?? (turnAuthorityLoader
        ? async () => (await turnAuthorityLoader()).isParticipantScoped
        : undefined);
    const isOwnerTurnAuthority = this.options.isOwnerTurnAuthority
      ?? (turnAuthorityLoader
        ? async () => {
            const state = await turnAuthorityLoader();
            return !state.isParticipantScoped
              && (state.authority == null || state.actorKind === SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER);
          }
        : undefined);
    const refreshSharedMachineAuthority = this.options.refreshSharedMachineAuthority
      ?? (useCustomAuthority ? undefined : createSessionSharedMachineAuthorityRefresher({ env: this.env }));
    return {
      loadSharedMachineAuthority,
      participantTurnRequired,
      isOwnerTurnAuthority,
      refreshSharedMachineAuthority,
    };
  }

  private getMachineDeps(): Partial<MachineToolDeps> {
    const authority = this.buildAuthorityConfig();
    const loadCredential = this.options.loadCredential
      ?? (() => loadDaemonCredential({ homeDir: this.options.homeDir, env: this.env }));
    const factory = this.options.createDaemonMachineToolDeps ?? createDaemonMachineToolDeps;
    return factory({
      loadCredential,
      loadSharedMachineAuthority: authority.loadSharedMachineAuthority,
      ...(authority.refreshSharedMachineAuthority
        ? { refreshSharedMachineAuthority: authority.refreshSharedMachineAuthority }
        : {}),
      ...(authority.participantTurnRequired
        ? { participantTurnRequired: authority.participantTurnRequired }
        : {}),
      ...(authority.isOwnerTurnAuthority
        ? { isOwnerTurnAuthority: authority.isOwnerTurnAuthority }
        : {}),
      ...(this.options.localComputerUseCall
        ? { localComputerUseCall: this.options.localComputerUseCall }
        : {}),
    });
  }

  async machines(opts: { includeOffline?: boolean; signal?: AbortSignal } = {}): Promise<MachineSummaryForTool[]> {
    const deps = this.getMachineDeps();
    if (!deps.listMachines) {
      throw new ImcodesSdkError('listMachines is not available on this node', {
        reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
      });
    }
    return deps.listMachines({
      includeOffline: Boolean(opts.includeOffline),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }

  async exec(machine: string, command: string, opts: SdkExecOptions = {}): Promise<SdkExecResult> {
    const deps = this.getMachineDeps();
    if (!deps.execRemote) {
      throw new ImcodesSdkError('execRemote is not available on this node', {
        reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
      });
    }
    const raw = await deps.execRemote({
      machine,
      command,
      ...(opts.shell ? { shell: opts.shell } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.onOutput ? { onOutput: opts.onOutput } : {}),
    });
    const res = normalizeExecResult(raw);
    if (opts.check && !res.ok) {
      throwForExecResult(machine, command, res);
    }
    return res;
  }

  async execMany(
    machines: readonly string[],
    command: string,
    opts: SdkExecManyOptions = {},
  ): Promise<Record<string, SdkExecResult>> {
    const rawConcurrency = opts.concurrency ?? DEFAULT_EXEC_MANY_CONCURRENCY;
    if (!Number.isInteger(rawConcurrency) || rawConcurrency < 1) {
      throw new ImcodesSdkError('concurrency must be a positive integer', {
        reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      });
    }
    const results: Record<string, SdkExecResult> = {};
    if (machines.length === 0) return results;

    let cursor = 0;
    const workerCount = Math.min(rawConcurrency, machines.length);
    const runWorker = async (): Promise<void> => {
      while (cursor < machines.length) {
        const idx = cursor++;
        const machine = machines[idx]!;
        try {
          results[machine] = await this.exec(machine, command, {
            ...(opts.shell ? { shell: opts.shell } : {}),
            ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
            ...(opts.signal ? { signal: opts.signal } : {}),
          });
        } catch (err) {
          const reason = err instanceof ImcodesSdkError ? err.reason : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
          const error = err instanceof Error ? err.message : String(err);
          results[machine] = {
            outcome: err instanceof ImcodesIndeterminateError
              ? 'dispatched_no_result'
              : err instanceof ImcodesTimeoutError
                ? 'node_timeout'
                : 'not_dispatched',
            ok: false,
            exitCode: null,
            stdout: '',
            stderr: '',
            timedOut: err instanceof ImcodesTimeoutError,
            truncated: false,
            error,
            ...(reason ? { reason } : {}),
          };
        }
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    return results;
  }

  async execList(
    machine: string,
    opts: { signal?: AbortSignal } = {},
  ): Promise<Extract<MachineExecListToolResult, { ok: true }>> {
    const deps = this.getMachineDeps();
    if (!deps.execRemoteList) {
      throw new ImcodesSdkError('execRemoteList is not available on this node', {
        reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
      });
    }
    const res = await deps.execRemoteList({
      machine,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!res.ok) {
      throw new ImcodesSdkError(res.error ?? res.reason, { reason: res.reason, payload: res });
    }
    return res;
  }

  async execStop(
    machine: string,
    opts: { workload?: string; all?: boolean; signal?: AbortSignal } = {},
  ): Promise<Extract<MachineExecStopToolResult, { ok: true }>> {
    const deps = this.getMachineDeps();
    if (!deps.execRemoteStop) {
      throw new ImcodesSdkError('execRemoteStop is not available on this node', {
        reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
      });
    }
    const res = await deps.execRemoteStop({
      machine,
      ...(opts.workload !== undefined ? { workload: opts.workload } : {}),
      ...(opts.all ? { all: true } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!res.ok) {
      throw new ImcodesSdkError(res.error ?? res.reason, { reason: res.reason, payload: res });
    }
    return res;
  }

  async fileSend(
    machine: string,
    sourcePath: string,
    opts: { signal?: AbortSignal } = {},
  ): Promise<SdkFileSendResult> {
    const deps = this.getMachineDeps();
    if (!deps.sendFileToMachine) {
      throw new ImcodesSdkError('sendFileToMachine is not available on this node', {
        reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
      });
    }
    const res = await deps.sendFileToMachine({
      machine,
      sourcePath,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!res.ok) {
      throw new ImcodesSdkError(res.error ?? res.reason, { reason: res.reason, payload: res });
    }
    if (!res.remotePath || !res.transport) {
      throw new ImcodesSdkError('machine file transfer returned incomplete metadata', {
        reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
        payload: res,
      });
    }
    return {
      ok: true,
      machine,
      remotePath: res.remotePath,
      size: res.size,
      transport: res.transport,
      attachmentId: res.attachmentId,
    };
  }

  async fileFetch(
    machine: string,
    sourcePath: string,
    destinationPath: string,
    opts: { overwrite?: boolean; signal?: AbortSignal } = {},
  ): Promise<SdkFileFetchResult> {
    const deps = this.getMachineDeps();
    if (!deps.fetchFileFromMachine) {
      throw new ImcodesSdkError('fetchFileFromMachine is not available on this node', {
        reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
      });
    }
    const res = await deps.fetchFileFromMachine({
      machine,
      sourcePath,
      destinationPath,
      overwrite: Boolean(opts.overwrite),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!res.ok) {
      throw new ImcodesSdkError(res.error ?? res.reason, { reason: res.reason, payload: res });
    }
    if (!res.destinationPath || !res.transport) {
      throw new ImcodesSdkError('machine file transfer returned incomplete metadata', {
        reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
        payload: res,
      });
    }
    return {
      ok: true,
      machine,
      destinationPath: res.destinationPath,
      size: res.size,
      transport: res.transport,
      attachmentId: res.attachmentId,
    };
  }

  async portForwardOpen(opts: SdkPortForwardOpenOptions): Promise<PortForwardTunnelSummary> {
    const deps = this.getMachineDeps();
    if (!deps.portForwardOpen) {
      throw new ImcodesSdkError('portForwardOpen is not available on this node', {
        reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
      });
    }
    const res = await deps.portForwardOpen({
      targetNode: opts.targetNode,
      targetPort: opts.targetPort,
      ...(opts.listenPort !== undefined ? { listenPort: opts.listenPort } : {}),
      ...(opts.listenNode !== undefined ? { listenNode: opts.listenNode } : {}),
      ...(opts.targetHost !== undefined ? { targetHost: opts.targetHost } : {}),
      ...(opts.ttlSeconds !== undefined ? { ttlSeconds: opts.ttlSeconds } : {}),
      ...(opts.transport !== undefined ? { transport: opts.transport } : {}),
      ...(opts.label !== undefined ? { label: opts.label } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!res.ok) {
      throw new ImcodesSdkError(res.error ?? res.reason, { reason: res.reason, payload: res });
    }
    return res.tunnel;
  }

  async portForwardList(
    opts: { node?: string; signal?: AbortSignal } = {},
  ): Promise<PortForwardTunnelSummary[]> {
    const deps = this.getMachineDeps();
    if (!deps.portForwardList) {
      throw new ImcodesSdkError('portForwardList is not available on this node', {
        reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
      });
    }
    const res = await deps.portForwardList({
      ...(opts.node !== undefined ? { node: opts.node } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!res.ok) {
      throw new ImcodesSdkError(res.error ?? res.reason, { reason: res.reason, payload: res });
    }
    return res.tunnels;
  }

  async portForwardClose(opts: SdkPortForwardCloseOptions): Promise<SdkPortForwardCloseResult> {
    const deps = this.getMachineDeps();
    if (!deps.portForwardClose) {
      throw new ImcodesSdkError('portForwardClose is not available on this node', {
        reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
      });
    }
    const res = await deps.portForwardClose({
      ...(opts.tunnelId !== undefined ? { tunnelId: opts.tunnelId } : {}),
      ...(opts.all ? { all: true } : {}),
      ...(opts.node !== undefined ? { node: opts.node } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!res.ok) {
      throw new ImcodesSdkError(res.error ?? res.reason, { reason: res.reason, payload: res });
    }
    return {
      ok: true,
      closedCount: res.closedCount,
      closedTunnelIds: res.closedTunnelIds,
    };
  }

  async withPortForward<T>(
    opts: SdkPortForwardOpenOptions,
    fn: (tunnel: PortForwardTunnelSummary) => Promise<T> | T,
  ): Promise<T> {
    const tunnel = await this.portForwardOpen(opts);
    let bodyFailed = false;
    try {
      return await fn(tunnel);
    } catch (err) {
      bodyFailed = true;
      throw err;
    } finally {
      try {
        // Never forward the caller's AbortSignal to cleanup: if the caller
        // aborted while the tunnel was open, close must still run to avoid leaking it.
        await this.portForwardClose({
          tunnelId: tunnel.tunnelId,
        });
      } catch (closeErr) {
        if (!bodyFailed) throw closeErr;
      }
    }
  }

  async rcu(
    machine: string,
    tool: ComputerUseToolName,
    opts: SdkRcuOptions = {},
  ): Promise<ComputerUseToolResult> {
    const deps = this.getMachineDeps();
    if (!deps.computerUseCall) {
      throw new ImcodesSdkError('computerUseCall is not available on this node', {
        reason: MCP_ERROR_REASONS.FEATURE_DISABLED,
      });
    }
    const res = await deps.computerUseCall({
      machine,
      tool,
      ...(opts.arguments !== undefined ? { arguments: opts.arguments } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (opts.check) {
      const shellPayload = tool === 'shell_session1' ? extractShellSession1Payload(res) : null;
      if (res.outcome !== 'completed' || res.result?.ok === false) {
        const detail = res.error ?? res.result?.error ?? shellPayload?.error ?? res.diagnostic ?? res.reason ?? res.outcome;
        const init: ImcodesSdkErrorInit = {
          reason: res.reason,
          ...(shellPayload?.stdout !== undefined ? { stdout: shellPayload.stdout } : {}),
          ...(shellPayload?.stderr !== undefined ? { stderr: shellPayload.stderr } : {}),
          payload: res,
        };
        if (res.outcome === 'dispatched_no_result') {
          throw new ImcodesIndeterminateError(`rcu outcome indeterminate on ${machine} (${tool}): ${detail}`, init);
        }
        if (res.result?.timedOut === true || shellPayload?.timedOut === true) {
          throw new ImcodesTimeoutError(`rcu timed out on ${machine} (${tool}): ${detail}`, { ...init, exitCode: 124 });
        }
        throw new ImcodesSdkError(`rcu failed on ${machine} (${tool}): ${detail}`, init);
      }
      if (shellPayload) {
        const exitCode = typeof shellPayload.exitCode === 'number' && Number.isInteger(shellPayload.exitCode)
          ? shellPayload.exitCode
          : null;
        if (shellPayload.timedOut === true) {
          const detail = shellPayload.error ?? 'shell_session1 command timed out';
          throw new ImcodesTimeoutError(`rcu timed out on ${machine} (${tool}): ${detail}`, {
            exitCode: 124,
            ...(shellPayload.stdout !== undefined ? { stdout: shellPayload.stdout } : {}),
            ...(shellPayload.stderr !== undefined ? { stderr: shellPayload.stderr } : {}),
            payload: res,
          });
        }
        if (exitCode !== null && exitCode !== 0) {
          const detail = shellPayload.error ?? shellPayload.stderr?.trim() ?? `exit ${exitCode}`;
          throw new ImcodesSdkError(`rcu failed on ${machine} (${tool}): ${detail}`, {
            exitCode,
            ...(shellPayload.stdout !== undefined ? { stdout: shellPayload.stdout } : {}),
            ...(shellPayload.stderr !== undefined ? { stderr: shellPayload.stderr } : {}),
            payload: res,
          });
        }
      }
    }
    return res;
  }

  async rcuShellSession1(
    machine: string,
    command: string,
    opts: Omit<SdkRcuOptions, 'arguments'> = {},
  ): Promise<ComputerUseToolResult> {
    return this.rcu(machine, 'shell_session1', {
      ...opts,
      arguments: { command },
    });
  }

  rcuDocs(topic: ComputerUseDocTopic = 'overview'): string {
    return computerUseDocs(topic);
  }

  async cloudDocs(
    args: string[],
    opts: { signal?: AbortSignal } = {},
  ): Promise<CloudDocsCliResult> {
    const authority = this.buildAuthorityConfig();
    const runner = this.options.runCloudDocsCli ?? runCloudDocsCli;
    const forwarded = this.options.homeDir && !args.includes('--home')
      ? [...args, '--home', this.options.homeDir]
      : args;
    return runner(forwarded, {
      env: this.env,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(this.options.loadCredential
        ? { loadCredential: () => this.options.loadCredential!() }
        : {}),
      loadSharedMachineAuthority: authority.loadSharedMachineAuthority,
      ...(authority.refreshSharedMachineAuthority
        ? { refreshSharedMachineAuthority: authority.refreshSharedMachineAuthority }
        : {}),
    });
  }

  async send(
    target: string,
    message: string,
    opts: SdkSendOptions = {},
  ): Promise<SdkSendResult> {
    if (!target.trim()) {
      throw new ImcodesSdkError('target is required', { reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    }
    let bodyMessage = message;
    if (opts.command) {
      const invalid = validateSendCommandRequest({
        message,
        reply: opts.reply,
        files: opts.files,
      });
      if (invalid) {
        throw new ImcodesSdkError(invalid, { reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
      }
      bodyMessage = sendCommandText(message);
    } else if (!message) {
      throw new ImcodesSdkError('message is required', { reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    }
    const hookPortResolver = this.options.resolveLiveHookPort
      ?? ((home?: string) => resolveLiveHookPort(home ? { home } : undefined));
    const hookPort = await hookPortResolver(imcodesStateDir(this.env));
    if (!hookPort) {
      throw new ImcodesSdkError('daemon hook server is not available', {
        reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
      });
    }
    const detectSender = this.options.detectSenderSession ?? detectSenderSession;
    const detectedFrom = await detectSender().catch(() => '');
    if (opts.reply && !detectedFrom) {
      throw new ImcodesSdkError(
        'reply requires a managed sender session (IMCODES_SESSION)',
        { reason: MCP_ERROR_REASONS.VALIDATION_FAILED },
      );
    }
    const from = detectedFrom || IMCODES_EXTERNAL_CLI_SENDER;
    const poster = this.options.postToHookServer ?? postToHookServer;
    const path = opts.command ? SEND_COMMAND_HOOK_PATH : '/send';
    const body: Record<string, unknown> = opts.command
      ? {
          from,
          to: target,
          message: bodyMessage,
          ...(opts.force ? { force: true } : {}),
          depth: 0,
        }
      : {
          from,
          to: target,
          message: bodyMessage,
          ...(opts.files && opts.files.length > 0 ? { files: opts.files } : {}),
          ...(opts.reply ? { reply: true } : {}),
          ...(opts.force ? { force: true } : {}),
          depth: 0,
        };
    const raw = await poster(
      hookPort,
      path,
      body,
      {},
      {
        timeoutMs: SEND_COMMAND_HOOK_TIMEOUT_MS,
        strictStatus: true,
      },
    );
    const ok = raw.ok === true;
    return {
      ok,
      ...(typeof raw.target === 'string' ? { target: raw.target } : {}),
      ...(typeof raw.queued === 'boolean' ? { queued: raw.queued } : {}),
      ...(Array.isArray(raw.delivered) ? { delivered: raw.delivered.filter((x): x is string => typeof x === 'string') } : {}),
      ...(typeof raw.dispatchId === 'string' ? { dispatchId: raw.dispatchId } : {}),
      ...(typeof raw.messageId === 'string' ? { messageId: raw.messageId } : {}),
      ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
      raw,
    };
  }
}

export function createImcodesClient(options: ImcodesClientOptions = {}): ImcodesClient {
  return new ImcodesClient(options);
}

/** Lazy default client bound to the ambient environment; performs no I/O until invoked. */
export const imcodes: ImcodesClient = createImcodesClient();
