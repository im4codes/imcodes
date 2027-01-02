/**
 * Sub-session manager — creates/stops/rebuilds tmux sessions for sub-sessions.
 */

import { newSession, killSession, sessionExists, getPaneId } from '../agent/tmux.js';
import * as tmuxModule from '../agent/tmux.js';
import {
  getDriver,
  getTransportRuntime,
  launchTransportSession,
  stopTransportRuntimeSession,
} from '../agent/session-manager.js';
import {
  bindProcessSessionCodexProxy,
  buildProcessPresetLaunchOptions,
  resolveProcessPresetLaunchState,
} from './codex-process-preset.js';
import {
  beginSessionCodexProxyLaunch,
  buildSessionProxyOwnerToken,
  unregisterSessionCodexProxyRoute,
} from './codex-responses-proxy.js';
import type { AgentType } from '../agent/detect.js';
import { isTransportAgent } from '../agent/detect.js';
import { timelineStore } from './timeline-store.js';
import { timelineEmitter } from './timeline-emitter.js';
import { createRuntimeEpoch, upsertSession, getSession, removeSession, type SessionRecord } from '../store/session-store.js';
import { authorizeClosedSessionRemoval } from '../store/session-removal-auth.js';
import { EXECUTION_CLONE_KIND } from '../../shared/execution-clone.js';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolveStructuredSessionBootstrap } from '../agent/structured-session-bootstrap.js';
import type { TransportEffortLevel } from '../../shared/effort-levels.js';
import { usesProviderResumeId } from '../agent/transport-resume-opts.js';
import { isCodeBuddyProviderId } from '../../shared/codebuddy.js';
import { clearProcessAutomationQueue } from './process-automation-queue.js';
import { HERMES_AGENT_PROVIDER_ID } from '../../shared/hermes-agent.js';
import { TRAE_CLI_PROVIDER_ID } from '../../shared/trae-cli.js';
import { DOUBAO_CLI_PROVIDER_ID } from '../../shared/doubao-cli.js';
import { AGY_DEFAULT_MODEL_ID, AGY_SDK_PROVIDER_ID, sanitizeAgyStartupModel } from '../../shared/agy-agent.js';
import { isClaudeCodeSdkAgentType, isSessionAgentType, unsupportedAgentTypeError } from '../../shared/agent-types.js';

import logger from '../util/logger.js';
import { getAgentVersion } from '../agent/agent-version.js';
import { closeSingleSession, type CloseFailure, type CloseTreeResult } from '../agent/session-close.js';
import { emitSessionInlineError } from './session-error.js';
import { syncActiveProjectSubscriptions } from './session-identity-server-sync.js';
import { resolveSubSessionCwd } from './subsession-cwd.js';
import { clearResend } from './transport-resend-queue.js';
import {
  claimProcessRestartContinuationRecovery,
  clearSessionRestartContinuation,
  consumeRestartContinuation,
  dispatchProcessRestartContinuation,
  emitSystemContinueUserMessage,
  hasActiveProcessRestartContinuationRecovery,
  retireRestartContinuation,
  shouldAutoRespawnDeadProcessSubSession,
} from './restart-continuation.js';
import { isIncognitoSession } from '../../shared/session-incognito-types.js';
import { isIncognitoSessionName, notifySessionTeardown, setSessionIncognito } from '../../shared/session-incognito-context.js';
import { getTransportQueueStore } from './transport-queue-store.js';
import { getDefaultTimelineDetailStore } from './timeline-detail-store.js';
import { hookCredentialEnv, mintHookCredential } from './hook-session-credential.js';
import { registerTmuxSessionResource, releaseSessionResources, resourceOwnerEnv } from './session-resource-service.js';
import { cleanupShellHistoryFile, isShellLikeAgentType, shellHistoryEnv } from '../agent/shell-history.js';
import { markSessionLaunchIdentity } from '../../shared/session-resource-lifecycle.js';
import { isNativeAgentFenceRequiredForLaunch } from './native-collaboration-guard.js';
import { cleanupSessionSharedMachineAuthorityOnRemoval } from './shared-machine-authority-context.js';
import { processLaunchFence } from '../agent/native-agent-fence.js';
import { resolveVersionedTransportConfig } from '../../shared/supervision-config.js';
import * as identityResolver from './session-identity-resolver.js';
import type { IdentityAuthorizationSnapshot, IdentitySessionRef } from './session-identity-resolver.js';
import { deliverProcessInitialContext } from './process-initial-context.js';
import { identityPromptHash } from '../util/identity-prompt-hash.js';
import type { TaskPairCreatedSessionMetadata } from '../../shared/task-pair.js';
import { IMCODES_SESSION_LABEL_ENV } from '../../shared/imcodes-send.js';
import { getLiveSessionTerminalBackend, resolvePreferredShellBackend, rustPtyHost } from './rust-pty-host.js';

export interface SubSessionRecord {
  id: string;
  type: string;
  shellBin?: string | null;
  cwd?: string | null;
  label?: string | null;
  ccSessionId?: string | null;
  codexSessionId?: string | null;
  codexModel?: string | null;
  geminiSessionId?: string | null;
  opencodeSessionId?: string | null;
  runtimeType?: 'process' | 'transport' | null;
  providerId?: string | null;
  providerSessionId?: string | null;
  providerResumeId?: string | null;
  requestedModel?: string | null;
  activeModel?: string | null;
  /** Qwen model ID — threaded into launchTransportSession so the Qwen family
   *  doesn't fall back to its OAuth default when a clone/restore record only
   *  carries qwenModel. */
  qwenModel?: string | null;
  transportConfig?: Record<string, unknown> | null;
  transportConfigVersion?: number | null;
  configVersion?: number | null;
  parentSession?: string | null;
  /** CC env preset name (e.g. "MiniMax", "DeepSeek"). Resolves to env vars at launch. */
  ccPreset?: string | null;
  /** Durable server/web spelling used by subsession.rebuild_all. */
  ccPresetId?: string | null;
  /** Extra init prompt injected after session starts. */
  ccInitPrompt?: string | null;
  /** Session description/persona — injected as background info on start and respawn. */
  description?: string | null;
  /** Exact session-scoped Agent identity contract injected as stable system context. */
  identityPrompt?: string | null;
  /** Stable digest used to keep auto-provisioned Agent identity associations disjoint. */
  provisionedIdentityHash?: string | null;
  /** Marker for a sub-session that pair_create created (creator, pair, role); stored on the session record at launch. */
  pairCreatedMetadata?: TaskPairCreatedSessionMetadata | null;
  effort?: TransportEffortLevel;
  fresh?: boolean;
  incognito?: boolean;
}

export function subSessionName(id: string): string { return `deck_sub_${id}`; }

/** After a transport launch: the record fields the launch layer does not carry (provisioned identity digest, pair-created marker). */
function stampProvisionedSession(sessionName: string, sub: SubSessionRecord): void {
  if (!sub.provisionedIdentityHash && !sub.pairCreatedMetadata) return;
  const created = getSession(sessionName);
  if (!created) return;
  upsertSession({
    ...created,
    ...(sub.provisionedIdentityHash ? { provisionedIdentityHash: sub.provisionedIdentityHash } : {}),
    ...(sub.pairCreatedMetadata ? { pairCreatedMetadata: sub.pairCreatedMetadata } : {}),
    updatedAt: Date.now(),
  });
}

function parentProjectName(sub: SubSessionRecord, fallbackSessionName: string): string {
  const parentName = typeof sub.parentSession === 'string' && sub.parentSession.trim()
    ? sub.parentSession.trim()
    : undefined;
  const parent = parentName ? getSession(parentName) : undefined;
  return parent?.projectName ?? parentName ?? fallbackSessionName;
}

export function normalizeShellBinForHost(shellBin?: string | null): string | undefined {
  if (!shellBin) return undefined;

  if (process.platform === 'win32') {
    // On Windows accept bare commands (pwsh.exe, cmd.exe) and existing paths.
    if (!/[\\/]/.test(shellBin)) return shellBin;
    return existsSync(shellBin) ? shellBin : undefined;
  }

  // Unix/macOS: never try to execute Windows-style paths or .exe binaries.
  if (/^[a-zA-Z]:[\\/]/.test(shellBin)) return undefined;
  if (shellBin.includes('\\')) return undefined;
  if (/\.exe$/i.test(shellBin)) return undefined;

  // Absolute/relative unix path: keep only if it exists locally.
  if (shellBin.includes('/')) {
    return existsSync(shellBin) ? shellBin : undefined;
  }

  // Bare command name (fish, zsh, bash, pwsh, etc.) is allowed.
  return shellBin;
}

function resolveSubSessionRebuildTransport(
  existing: SessionRecord | undefined,
  sub: SubSessionRecord,
  layerExistingOnUnversionedInit: boolean,
) {
  return resolveVersionedTransportConfig({
    existingConfig: existing?.transportConfig,
    existingVersion: existing?.transportConfigVersion,
    hasIncomingConfig: Object.prototype.hasOwnProperty.call(sub, 'transportConfig') && sub.transportConfig !== undefined,
    incomingConfig: sub.transportConfig,
    incomingVersion: sub.transportConfigVersion ?? sub.configVersion,
    layerExistingOnUnversionedInit,
  });
}

export async function startSubSession(sub: SubSessionRecord): Promise<void> {
  const sessionName = subSessionName(sub.id);
  const agentType = sub.type as AgentType;
  const projectName = parentProjectName(sub, sessionName);
  const storedBeforeLaunch = getSession(sessionName);

  // Sub-sessions run inside their parent project. If the record carries no
  // usable cwd — a fresh create without one, or a restore whose projectDir was
  // persisted empty by this very bug — inherit it from the parent so the
  // shell/agent launches in the project instead of the terminal backend's
  // default directory. Every downstream consumer keys off sub.cwd: the tmux
  // `-c` start-directory, the `cd`-prefixed launch command, node-pty's spawn
  // cwd on Windows, and the persisted projectDir.
  sub.cwd = resolveSubSessionCwd(
    sub.cwd,
    sub.parentSession ? getSession(sub.parentSession)?.projectDir : undefined,
    storedBeforeLaunch?.projectDir,
  ) ?? sub.cwd;

  // Provider-family-independent forced-fresh flag. When a record explicitly
  // requests `fresh:true` (e.g. an execution clone), the launch path MUST start
  // a brand-new provider/CLI session and MUST NOT carry any stored runtime
  // identity (provider/CLI session ids, resume tokens, bind keys) for ANY
  // provider family. This is computed once and gates both the transport and
  // process branches below.
  const forceFresh = sub.fresh === true;

  if (!isSessionAgentType(agentType)) {
    throw unsupportedAgentTypeError(String(agentType));
  }

  if (isTransportAgent(agentType)) {
    if (await getTransportRuntime(sessionName)) return;
    const providerResumeFamily = usesProviderResumeId(agentType);
    const providerResumeId = providerResumeFamily ? (sub.providerResumeId ?? undefined) : undefined;
    const resolvedTransport = resolveSubSessionRebuildTransport(storedBeforeLaunch, sub, false);
    if (forceFresh) {
      // Forced fresh: never bind/resume an existing provider session. No
      // identity ids reach the launch layer for any transport family (qwen,
      // cursor-headless, copilot-sdk, gemini-sdk, openclaw, *-sdk). A brand-new
      // provider session is created (skipCreate:false), and claude-code-sdk
      // still needs a freshly generated ccSessionId.
      await launchTransportSession({
        name: sessionName,
        projectName,
        role: 'w1',
        agentType,
        projectDir: sub.cwd ?? process.cwd(),
        label: sub.label ?? undefined,
        description: sub.description ?? undefined,
        identityPrompt: sub.identityPrompt ?? undefined,
        requestedModel: agentType === AGY_SDK_PROVIDER_ID
          ? sanitizeAgyStartupModel(sub.requestedModel)
          : (sub.requestedModel ?? undefined),
        qwenModel: sub.qwenModel ?? undefined,
        transportConfig: resolvedTransport.transportConfig,
        ...(resolvedTransport.transportConfigVersion !== undefined
          ? { transportConfigVersion: resolvedTransport.transportConfigVersion }
          : {}),
        skipCreate: false,
        fresh: true,
        ...(isClaudeCodeSdkAgentType(agentType) ? { ccSessionId: randomUUID() } : {}),
        ...(sub.effort ? { effort: sub.effort } : {}),
        ...(sub.ccPreset ? { ccPreset: sub.ccPreset } : {}),
        userCreated: true,
        parentSession: sub.parentSession ?? undefined,
      });
      stampProvisionedSession(sessionName, sub);
      return;
    }
    await launchTransportSession({
      name: sessionName,
      projectName,
      role: 'w1',
      agentType,
      projectDir: sub.cwd ?? process.cwd(),
      label: sub.label ?? undefined,
      description: sub.description ?? undefined,
      identityPrompt: sub.identityPrompt ?? undefined,
      requestedModel: agentType === AGY_SDK_PROVIDER_ID
        ? sanitizeAgyStartupModel(sub.requestedModel)
        : (sub.requestedModel ?? undefined),
      qwenModel: sub.qwenModel ?? undefined,
      transportConfig: resolvedTransport.transportConfig,
      ...(resolvedTransport.transportConfigVersion !== undefined
        ? { transportConfigVersion: resolvedTransport.transportConfigVersion }
        : {}),
      bindExistingKey: providerResumeFamily ? undefined : (sub.providerSessionId ?? undefined),
      skipCreate: providerResumeFamily ? !!providerResumeId : !!sub.providerSessionId,
      ...(providerResumeId
        ? { providerResumeId }
        : {}),
      ...(sub.providerSessionId ? { ccSessionId: sub.ccSessionId ?? undefined, codexSessionId: sub.codexSessionId ?? undefined, fresh: sub.fresh } : {}),
      ...(!sub.providerSessionId && isClaudeCodeSdkAgentType(agentType) ? { ccSessionId: randomUUID(), fresh: true } : {}),
      ...((agentType === 'codex-sdk' && !sub.providerSessionId)
        || ((agentType === 'kimi-sdk' || agentType === HERMES_AGENT_PROVIDER_ID || agentType === 'grok-sdk' || agentType === AGY_SDK_PROVIDER_ID || agentType === 'deepseek-harness' || agentType === 'pi' || isCodeBuddyProviderId(agentType) || agentType === TRAE_CLI_PROVIDER_ID || agentType === DOUBAO_CLI_PROVIDER_ID) && !providerResumeId)
        ? { fresh: true }
        : {}),
      ...(sub.effort ? { effort: sub.effort } : {}),
      // Carry the preset through the transport launch so Qwen doesn't revert
      // to the OAuth `coder-model` when the sub-session record says the run
      // is routed through a MiniMax/GLM/Kimi preset. The non-transport branch
      // below already resolves preset env via sub.ccPreset.
      ...(sub.ccPreset ? { ccPreset: sub.ccPreset } : {}),
      userCreated: true,
      parentSession: sub.parentSession ?? undefined,
    });
    stampProvisionedSession(sessionName, sub);
    return;
  }

  if (agentType === 'shell' || agentType === 'script') {
    const normalizedShellBin = normalizeShellBinForHost(sub.shellBin);
    if (sub.shellBin && !normalizedShellBin) {
      logger.warn({ sessionName, shellBin: sub.shellBin, platform: process.platform }, 'Ignoring incompatible shellBin for current host');
    }
    sub.shellBin = normalizedShellBin ?? undefined;
  }
  const driver = getDriver(agentType);
  const agentVersion = await getAgentVersion(agentType, sub.shellBin ?? undefined);

  if (await sessionExists(sessionName)) return;
  if (storedBeforeLaunch) {
    const previousResources = await releaseSessionResources(storedBeforeLaunch);
    if (previousResources.failed > 0) {
      throw new Error(`session resource cleanup failed for ${previousResources.failed} resource(s)`);
    }
  }

  // Forced fresh (process families): never feed stored identity ids into the
  // bootstrap resolver or launch opts. Drop them up front so bootstrap mints
  // brand-new ids and the launch never resumes a prior CLI session.
  if (forceFresh) {
    sub.ccSessionId = undefined;
    sub.codexSessionId = undefined;
    sub.geminiSessionId = undefined;
    sub.opencodeSessionId = undefined;
  }

  const resolved = await resolveStructuredSessionBootstrap({
    sessionName,
    agentType,
    projectDir: sub.cwd ?? process.cwd(),
    isNewSession: true,
    ...(forceFresh ? {} : {
      ccSessionId: sub.ccSessionId,
      codexSessionId: sub.codexSessionId,
    }),
  });
  sub.ccSessionId = resolved.ccSessionId ?? sub.ccSessionId ?? undefined;
  sub.codexSessionId = resolved.codexSessionId ?? sub.codexSessionId ?? undefined;

  // CC: if JSONL exists (restart), use --resume to continue the conversation.
  // If no JSONL (new session), use --session-id. Never delete the JSONL.
  // Forced-fresh clones never resume — keep useResume false so the freshly
  // minted ccSessionId launches a brand-new conversation.
  let useResume = false;
  if (!forceFresh && agentType === 'claude-code' && sub.ccSessionId && sub.cwd) {
    const { preClaimFile, findJsonlPathBySessionId } = await import('./jsonl-watcher.js');
    const jsonlPath = findJsonlPathBySessionId(sub.cwd, sub.ccSessionId);
    preClaimFile(sessionName, jsonlPath);
    const { existsSync } = await import('node:fs');
    if (existsSync(jsonlPath)) useResume = true;
  }

  // Decided from managed authority (a Brain's child, a marker, a live
  // assignment) on the path that launches the process.
  const nativeAgentsFenced = isNativeAgentFenceRequiredForLaunch({
    sessionName,
    role: 'w1',
    parentSession: sub.parentSession ?? undefined,
  });
  const launchOpts = {
    cwd: sub.cwd ?? undefined,
    nativeAgentsFenced,
    ...(sub.shellBin ? { shellBin: sub.shellBin } : {}),
    ...(sub.ccSessionId ? { ccSessionId: sub.ccSessionId } : {}),
    ...(sub.codexModel ? { codexModel: sub.codexModel } : {}),
    ...(sub.codexSessionId ? { codexSessionId: sub.codexSessionId ?? undefined } : {}),
    ...(sub.geminiSessionId ? { geminiSessionId: sub.geminiSessionId } : {}),
    ...(sub.opencodeSessionId ? { opencodeSessionId: sub.opencodeSessionId } : {}),
    ...(sub.fresh ? { fresh: true } : {}),
  } as any;
  let knownOpenCodeSessionIds: string[] | undefined;
  if (agentType === 'opencode' && !sub.opencodeSessionId && sub.cwd) {
    const { listOpenCodeSessions } = await import('./opencode-history.js');
    knownOpenCodeSessionIds = (await listOpenCodeSessions(sub.cwd, 50)).map((session) => session.id);
  }
  const launchStart = Date.now();

  // Resolve CC env preset if specified
  const resourceSessionInstanceId = storedBeforeLaunch?.sessionInstanceId ?? randomUUID();
  const resourceRuntimeEpoch = createRuntimeEpoch();
  // The pane launched below is always a new process, so it gets a new hook credential.
  const hookCredential = mintHookCredential();
  const explicitSubProcessModel = sub.codexModel?.trim() || sub.requestedModel?.trim() || undefined;
  const launchPresetState = await resolveProcessPresetLaunchState({
    agentType,
    ccPreset: sub.ccPreset,
    requestedModel: explicitSubProcessModel,
    ccSessionId: sub.ccSessionId ?? undefined,
    syncContextWindow: true,
  });
  const resolvedSubPresetModel = launchPresetState.resolvedModel;
  const presetInitMessage = launchPresetState.presetInitMessage;
  const launchEnv: Record<string, string> = {
    ...launchPresetState.env,
    IMCODES_SESSION: sessionName,
    ...resourceOwnerEnv({ sessionName, sessionInstanceId: resourceSessionInstanceId, runtimeEpoch: resourceRuntimeEpoch }),
    ...hookCredentialEnv(hookCredential),
  };
  const effectiveLaunchOpts = {
    ...launchOpts,
    ...buildProcessPresetLaunchOptions(agentType, launchPresetState),
  };
  const resolvedLaunchCmd = useResume
    ? (driver.buildResumeCommand(sessionName, effectiveLaunchOpts) ?? driver.buildLaunchCommand(sessionName, effectiveLaunchOpts))
    : driver.buildLaunchCommand(sessionName, effectiveLaunchOpts);
  const winLaunch = useResume
    ? (driver.buildWinResumeSpec?.(sessionName, effectiveLaunchOpts) ?? driver.buildWinLaunchSpec?.(sessionName, effectiveLaunchOpts))
    : driver.buildWinLaunchSpec?.(sessionName, effectiveLaunchOpts);
  Object.assign(launchEnv, {
    IMCODES_SESSION: sessionName,
    ...resourceOwnerEnv({ sessionName, sessionInstanceId: resourceSessionInstanceId, runtimeEpoch: resourceRuntimeEpoch }),
    ...hookCredentialEnv(hookCredential),
    ...shellHistoryEnv(sessionName, agentType, sub.shellBin),
  });

  const isShellLike = isShellLikeAgentType(agentType);
  const shellBackend: 'rust-pty' | 'tmux' = isShellLike ? await resolvePreferredShellBackend() : 'tmux';
  const useRustPty = shellBackend === 'rust-pty';
  const sessionProxyOwnerToken = buildSessionProxyOwnerToken({
    sessionInstanceId: resourceSessionInstanceId,
    runtimeEpoch: resourceRuntimeEpoch,
  });
  const previousProxyOwnerToken = buildSessionProxyOwnerToken(storedBeforeLaunch);
  const releaseProxyLaunch = beginSessionCodexProxyLaunch(sessionName, sessionProxyOwnerToken);
  let registeredProxyOwnerToken: string | undefined;
  let subLaunchCommitted = false;
  const releaseRecovery = (!sub.fresh && !isShellLike)
    ? claimProcessRestartContinuationRecovery(sessionName, resourceRuntimeEpoch)
    : undefined;
  let recoveryHandedOff = false;
  try {
    const safeBackend = Object.keys(tmuxModule).includes('BACKEND')
      ? String((tmuxModule as Record<string, unknown>).BACKEND)
      : undefined;
    const proxyBinding = await bindProcessSessionCodexProxy({
      sessionName,
      agentType,
      launchPresetState,
      env: launchEnv,
      ownerToken: sessionProxyOwnerToken,
      previousOwnerToken: previousProxyOwnerToken,
      useRustPty,
      ...(safeBackend ? { backend: safeBackend } : {}),
      ccPreset: sub.ccPreset,
      ccSessionId: sub.ccSessionId ?? undefined,
    });
    registeredProxyOwnerToken = proxyBinding.registeredOwnerToken;

    let paneId: string | undefined;
    if (useRustPty) {
      await rustPtyHost.openSession(sessionName, {
        shellBin: sub.shellBin,
        agentType,
        cwd: sub.cwd ?? undefined,
        env: {
          ...launchEnv,
          [IMCODES_SESSION_LABEL_ENV]: sub.label?.trim() || sessionName,
        },
      });
    } else {
      await newSession(sessionName, resolvedLaunchCmd, {
        cwd: sub.cwd ?? undefined,
        env: launchEnv,
        ...(winLaunch ? { winLaunch } : {}),
      });
      paneId = await getPaneId(sessionName);
    }

    if (agentType === 'opencode' && !sub.opencodeSessionId && sub.cwd) {
      const { waitForOpenCodeSessionId } = await import('./opencode-history.js');
      sub.opencodeSessionId = await waitForOpenCodeSessionId(sub.cwd, {
        updatedAfter: launchStart,
        exactDirectory: sub.cwd,
        knownSessionIds: knownOpenCodeSessionIds,
      });
    }

    // Rebind active subscriber to the new backend (tmux pipe-pane OR rustPtyHost + STREAM_RESET)
    // so an open sub-session window continues receiving output across restarts or backend switches.
    void import('./command-handler.js')
      .then(async (ch) => {
        if (typeof ch.rebindActiveTerminalSubscription === 'function') {
          await ch.rebindActiveTerminalSubscription(sessionName);
          return;
        }
        if (!useRustPty) {
          const { terminalStreamer } = await import('./terminal-streamer.js');
          void terminalStreamer.rebindSession(sessionName);
        }
      })
      .catch(() => {
        if (!useRustPty) {
          void import('./terminal-streamer.js')
            .then(({ terminalStreamer }) => terminalStreamer.rebindSession(sessionName))
            .catch(() => {});
        }
      });

    // Auto-dismiss startup prompts, then resolve and inject init message (never for interactive shell/script panes)
    const hasResolverExport = (exportName: string): boolean => Object.keys(identityResolver).includes(exportName);
    const baselineSubIdentity = !isShellLike && sub.identityPrompt != null
      ? (hasResolverExport('filterIdentityPromptForSession') && typeof identityResolver.filterIdentityPromptForSession === 'function'
          ? identityResolver.filterIdentityPromptForSession(sub.identityPrompt, { name: sessionName, projectName })
          : sub.identityPrompt)
      : undefined;
    const stripRuntimeFieldsForMock = (ref: IdentitySessionRef): IdentitySessionRef => ({
      name: ref.name,
      ...(ref.projectName !== undefined ? { projectName: ref.projectName } : {}),
    });
    const resolveSubIdentityWithGuard = async (
      sessionRef: IdentitySessionRef,
      explicitPrompt?: string,
    ): Promise<{ prompt: string | undefined; plainPrompt: string | undefined; snapshot: IdentityAuthorizationSnapshot | null }> => {
      if (explicitPrompt !== undefined) {
        if (hasResolverExport('filterIdentityPromptForSessionWithSnapshotAsync')
          && typeof identityResolver.filterIdentityPromptForSessionWithSnapshotAsync === 'function') {
          const res = await identityResolver.filterIdentityPromptForSessionWithSnapshotAsync(explicitPrompt, sessionRef);
          return { prompt: res.prompt, plainPrompt: res.plainPrompt, snapshot: res.snapshot };
        }
        if (hasResolverExport('filterIdentityPromptForSessionAsync')
          && typeof identityResolver.filterIdentityPromptForSessionAsync === 'function') {
          const prompt = await identityResolver.filterIdentityPromptForSessionAsync(explicitPrompt, stripRuntimeFieldsForMock(sessionRef));
          return { prompt, plainPrompt: baselineSubIdentity, snapshot: null };
        }
        return { prompt: explicitPrompt, plainPrompt: explicitPrompt, snapshot: null };
      }
      if (hasResolverExport('resolveEffectiveIdentityPromptWithSnapshot')
        && typeof identityResolver.resolveEffectiveIdentityPromptWithSnapshot === 'function') {
        const res = await identityResolver.resolveEffectiveIdentityPromptWithSnapshot(sessionRef);
        return { prompt: res.prompt, plainPrompt: res.plainPrompt, snapshot: res.snapshot };
      }
      const prompt = await identityResolver.resolveEffectiveIdentityPrompt(stripRuntimeFieldsForMock(sessionRef));
      return { prompt, plainPrompt: prompt, snapshot: null };
    };
    const injectInit = async () => {
      try {
        // Wait for CC to pass trust-folder / settings-error dialogs
        if (driver.postLaunch) {
          const { capturePane, sendKey } = await import('../agent/tmux.js');
          await driver.postLaunch(
            () => capturePane(sessionName),
            (key: string) => sendKey(sessionName, key),
          ).catch(() => {});
        }
        if (isShellLike) return;
        const subResolved = await resolveSubIdentityWithGuard(
          {
            name: sessionName,
            projectName,
            sessionInstanceId: resourceSessionInstanceId,
            runtimeEpoch: resourceRuntimeEpoch,
            state: 'idle',
          },
          sub.identityPrompt ?? undefined,
        );
        if (sub.fresh) {
          retireRestartContinuation(sessionName);
        }
        try {
          await deliverProcessInitialContext({
            sessionName,
            expectedInstanceId: resourceSessionInstanceId,
            expectedRuntimeEpoch: resourceRuntimeEpoch,
            description: sub.description ?? undefined,
            resolvedIdentity: subResolved,
            extraPartsAfterIdentity: [presetInitMessage, sub.ccInitPrompt ?? undefined],
          });
        } catch { /* ignore */ }
        if (!sub.fresh) {
          try {
            const { sendKeys } = await import('../agent/tmux.js');
            await dispatchProcessRestartContinuation({
              sessionName,
              currentSession: getSession(sessionName),
              sendKeys: (name, keys) => sendKeys(name, keys),
              emitUserMessage: (name, commandId) =>
                emitSystemContinueUserMessage(timelineEmitter.emit.bind(timelineEmitter), name, commandId, 'process'),
            });
          } catch (err) {
            logger.warn({ err, sessionName }, 'Process sub-session restart continuation failed');
          }
        }
      } finally {
        releaseRecovery?.();
      }
    };
    timelineEmitter.emit(sessionName, 'session.state', { state: 'started' });

    const resolvedProcessTransport = resolveSubSessionRebuildTransport(storedBeforeLaunch, sub, true);
    const record = markSessionLaunchIdentity<SessionRecord>({
      name: sessionName, projectName, agentType: sub.type, agentVersion, role: 'w1', state: 'idle',
      sessionInstanceId: resourceSessionInstanceId,
      // Reaching this write means a previously absent process authority was
      // created above. Preserve the logical identity but install a new epoch.
      runtimeEpoch: resourceRuntimeEpoch,
      paneId,
      ...(isShellLike ? { terminalBackend: shellBackend } : {}),
      projectDir: sub.cwd ?? '', label: sub.label ?? undefined,
      ccSessionId: sub.ccSessionId ?? undefined,
      codexSessionId: sub.codexSessionId ?? undefined,
      geminiSessionId: sub.geminiSessionId ?? undefined,
      opencodeSessionId: sub.opencodeSessionId ?? undefined,
      parentSession: sub.parentSession ?? undefined,
      ccPreset: sub.ccPreset ?? undefined,
      ...(launchPresetState.contextWindow ? { presetContextWindow: launchPresetState.contextWindow } : {}),
      ...((agentType === 'claude-code' || agentType === 'codex') && resolvedSubPresetModel ? {
        requestedModel: resolvedSubPresetModel,
        activeModel: resolvedSubPresetModel,
        modelDisplay: resolvedSubPresetModel,
      } : {}),
      description: sub.description ?? undefined,
      ...(baselineSubIdentity && !isShellLike ? { appliedIdentityHash: identityPromptHash(baselineSubIdentity) } : {}),
      provisionedIdentityHash: sub.provisionedIdentityHash ?? undefined,
      ...(sub.pairCreatedMetadata ? { pairCreatedMetadata: sub.pairCreatedMetadata } : {}),
      // shellBin (already host-normalized above) persisted for shell/script so a
      // clone/restore that inherited it keeps a runnable launch binary. Config,
      // not identity.
      ...((agentType === 'shell' || agentType === 'script') && sub.shellBin ? { shellBin: sub.shellBin } : {}),
      ...(sub.effort ? { effort: sub.effort } : {}),
      ...(resolvedProcessTransport.transportConfig !== undefined
        ? { transportConfig: resolvedProcessTransport.transportConfig }
        : {}),
      ...(resolvedProcessTransport.transportConfigVersion !== undefined
        ? { transportConfigVersion: resolvedProcessTransport.transportConfigVersion }
        : {}),
      nativeAgentLaunchFence: {
        fence: processLaunchFence(agentType, {
          nativeAgentsFenced,
          resumesExistingConversation: useResume || Boolean(sub.codexSessionId) || !sub.fresh,
        }),
        sessionInstanceId: resourceSessionInstanceId,
        runtimeEpoch: resourceRuntimeEpoch,
        decidedAt: Date.now(),
      },
      hookCredential,
      restarts: 0, restartTimestamps: [], createdAt: storedBeforeLaunch?.createdAt ?? Date.now(), updatedAt: Date.now()
    });
    try {
      if (!useRustPty) await registerTmuxSessionResource(record);
    } catch (error) {
      if (useRustPty) await rustPtyHost.closeSession(sessionName, 'resource_register_failed').catch(() => {});
      else await killSession(sessionName).catch(() => {});
      throw error;
    }
    upsertSession(record);
    subLaunchCommitted = true;
    recoveryHandedOff = true;
    void injectInit();
  } catch (error) {
    if (!subLaunchCommitted && registeredProxyOwnerToken) {
      unregisterSessionCodexProxyRoute(sessionName, {
        expectedOwnerToken: registeredProxyOwnerToken,
        requireExactOwnerMatch: true,
      });
    }
    if (!recoveryHandedOff) releaseRecovery?.();
    throw error;
  } finally {
    releaseProxyLaunch();
  }

  // Start Watchers
  if (agentType === 'claude-code' && sub.ccSessionId && sub.cwd) {
    const { startWatchingFile, findJsonlPathBySessionId } = await import('./jsonl-watcher.js');
    startWatchingFile(sessionName, findJsonlPathBySessionId(sub.cwd, sub.ccSessionId), sub.ccSessionId);
  } else if (agentType === 'codex' && sub.codexSessionId) {
    const { startWatchingById } = await import('./codex-watcher.js');
    void startWatchingById(sessionName, sub.codexSessionId, sub.codexModel ?? undefined);
  } else if (agentType === 'opencode' && sub.cwd) {
    const { startWatching } = await import('./opencode-watcher.js');
    void startWatching(sessionName, sub.cwd, sub.opencodeSessionId ?? undefined);
  }
}

function buildSubSessionCloseFailureMessage(failure: CloseFailure): string {
  return `Sub-session close failed during ${failure.stage}: ${failure.message}`;
}

export async function stopSubSession(
  sessionName: string,
  serverLink?: { send(msg: object): void } | null,
): Promise<CloseTreeResult> {
  const record = getSession(sessionName);
  if (!record) {
    unregisterSessionCodexProxyRoute(sessionName);
    const id = sessionName.replace(/^deck_sub_/, '');
    if (serverLink && id !== sessionName) {
      try { serverLink.send({ type: 'subsession.closed', id, sessionName }); } catch { /* ignore */ }
    }
    if (serverLink) {
      void syncActiveProjectSubscriptions(serverLink).catch(() => {});
    }
    clearResend(sessionName, 'session_removed');
    clearProcessAutomationQueue(sessionName, 'session_removed');
    clearSessionRestartContinuation(sessionName);
    cleanupSessionSharedMachineAuthorityOnRemoval(sessionName);
    timelineEmitter.forgetSession(sessionName);
    notifySessionTeardown(sessionName);
    getTransportQueueStore().discardSessionQueueState(sessionName);
    getDefaultTimelineDetailStore().forgetSession(sessionName);
    setSessionIncognito(sessionName, false);
    return { ok: true, closed: [], failed: [] };
  }

  return closeSingleSession(record, {
    emitStopping: () => {
      timelineEmitter.emit(sessionName, 'session.state', { state: 'stopping' });
    },
    stopWatchers: async () => {
      (await import('./jsonl-watcher.js')).stopWatching(sessionName);
      (await import('./codex-watcher.js')).stopWatching(sessionName);
      (await import('./opencode-watcher.js')).stopWatching(sessionName);
    },
    stopTransportRuntime: async () => {
      await stopTransportRuntimeSession(sessionName);
      // Transport runtime is down. If this record is an execution clone, mark
      // it completed for the daemon GC sweep BEFORE removeSession (which runs
      // later in persistSuccess) so the sweep can reap it. This is the correct
      // lifecycle hook for transport teardown — NOT transport-relay onComplete,
      // which fires per model turn. Only reached when stopTransportRuntimeSession
      // resolved (a throw would be recorded as a runtime-stage failure and skip
      // persistSuccess entirely). Guarded with a dynamic import + try/catch so
      // this file compiles even while completeExecutionCloneOnRuntimeExit is
      // still being added by a parallel change.
      try {
        const cloneModule = await import('./execution-clone.js');
        if (
          cloneModule.isExecutionClone(record)
          && typeof (cloneModule as { completeExecutionCloneOnRuntimeExit?: unknown }).completeExecutionCloneOnRuntimeExit === 'function'
        ) {
          await (cloneModule as unknown as {
            completeExecutionCloneOnRuntimeExit: (r: SessionRecord, reason: string) => unknown | Promise<unknown>;
          }).completeExecutionCloneOnRuntimeExit(record, 'destroyed');
        }
      } catch (err) {
        logger.warn(
          { sessionName, err },
          'Execution-clone runtime-exit completion hook failed (non-fatal)',
        );
      }
    },
    killProcessRuntime: async () => {
      if (rustPtyHost.hasSession(sessionName)) {
        await rustPtyHost.closeSession(sessionName, 'subsession_stopped');
        return;
      }
      await killSession(sessionName);
    },
    verifyClosed: async () => {
      const runtime = getTransportRuntime(sessionName);
      if (runtime) throw new Error('transport runtime still active');
      if (rustPtyHost.hasSession(sessionName)) throw new Error('rust pty sub-session still active');
      if (record.runtimeType !== 'transport' && getLiveSessionTerminalBackend(sessionName, record) !== 'rust-pty' && await sessionExists(sessionName)) {
        throw new Error('session still exists after kill');
      }
    },
    cleanupResources: async () => {
      const result = await releaseSessionResources(record);
      if (result.failed > 0) throw new Error(`session resource cleanup failed for ${result.failed} resource(s)`);
    },
    emitSuccess: async () => {
      timelineEmitter.emit(sessionName, 'session.state', { state: 'stopped' });
    },
    persistSuccess: async () => {
      const id = sessionName.replace(/^deck_sub_/, '');
      if (serverLink && id !== sessionName) {
        serverLink.send({ type: 'subsession.closed', id, sessionName });
      }
      if (serverLink) {
        void syncActiveProjectSubscriptions(serverLink);
      }
      clearResend(sessionName, 'session_removed');
      clearProcessAutomationQueue(sessionName, 'session_removed');
      clearSessionRestartContinuation(sessionName);
      authorizeClosedSessionRemoval(sessionName);
      removeSession(sessionName);
      cleanupSessionSharedMachineAuthorityOnRemoval(sessionName);
      // Authoritatively unbind any removed Advisory Council seat from its parent
      // Brain (serialized under the parent's lock, persisting & emitting sync).
      void import('../../shared/advisory-council.js')
        .then(({ getAdvisorMetadataFromSession, isAdvisoryAdvisorSubSession }) => {
          const meta = getAdvisorMetadataFromSession(record);
          if (!isAdvisoryAdvisorSubSession(record) && meta === null) return undefined;
          const parentBrain = meta?.parentBrainSession?.trim() || record.parentSession?.trim() || '';
          if (parentBrain) {
            return import('./advisory-council-provision.js')
              .then(({ unbindRemovedAdvisorSession }) => unbindRemovedAdvisorSession(parentBrain, sessionName))
              .then((res) => {
                if (!res) {
                  return import('./session-identity-sync.js').then(({ requestSessionIdentityResync }) => requestSessionIdentityResync());
                }
                return undefined;
              });
          }
          return import('./session-identity-sync.js').then(({ requestSessionIdentityResync }) => requestSessionIdentityResync());
        })
        .catch(() => {});
      if (record.agentType === 'shell') {
        cleanupShellHistoryFile(sessionName);
      }
      timelineEmitter.forgetSession(sessionName);
      notifySessionTeardown(sessionName);
      if (isIncognitoSession(record) || isIncognitoSessionName(sessionName)) {
        getTransportQueueStore().discardSessionQueueState(sessionName);
        getDefaultTimelineDetailStore().forgetSession(sessionName);
      }
    },
    emitFailure: async (_record, failure) => {
      const message = buildSubSessionCloseFailureMessage(failure);
      emitSessionInlineError(sessionName, message);
      timelineEmitter.emit(sessionName, 'session.state', { state: 'error', error: message });
    },
    persistFailure: async (_record, failure) => {
      upsertSession({
        ...record,
        state: 'error',
        error: buildSubSessionCloseFailureMessage(failure),
        updatedAt: Date.now(),
      });
      logger.warn({ sessionName, stage: failure.stage, message: failure.message }, 'Sub-session shutdown failed');
    },
  });
}

/**
 * Is this rebuild a no-op for an already-correct record?
 *
 * `updatedAt` is excluded deliberately: the rebuild stamps it with `now` on
 * every pass, so comparing it would report a change for a record where nothing
 * of substance moved — which is exactly how a replayed rebuild turned into
 * continuous store churn. Every other field participates, so a real change is
 * still written.
 */
/**
 * The state a rebuild may assign without undoing a deliberate decision.
 *
 * `error` is set by the restart-loop breaker in session-manager after
 * MAX_RESTARTS failures in the window, and the health sweep skips sessions in
 * that state — that pair is the whole stop mechanism. Rebuild is REPLAYED on
 * every server reconnect, and it forced `idle` unconditionally, so each replay
 * cleared the marker, the sweep respawned the session, it died again, and the
 * breaker re-fired. Measured on a live daemon: two sub-sessions producing
 * "Restart loop detected" 8 times in 300s, forever. Preserve the terminal
 * marker; everything else may be re-derived.
 */
function rebuiltSessionState(
  stored: SessionRecord | undefined,
  fallback: SessionRecord['state'] = 'idle',
): SessionRecord['state'] {
  return stored?.state === 'error' ? 'error' : fallback;
}

function sameRebuiltTransportRecord(
  existing: SessionRecord | undefined,
  next: SessionRecord,
): boolean {
  if (!existing) return false;
  const keys = new Set<string>([
    ...Object.keys(existing as unknown as Record<string, unknown>),
    ...Object.keys(next as unknown as Record<string, unknown>),
  ]);
  keys.delete('updatedAt');
  const a = existing as unknown as Record<string, unknown>;
  const b = next as unknown as Record<string, unknown>;
  for (const key of keys) {
    const left = a[key];
    const right = b[key];
    if (left === right) continue;
    // Structural compare for the few object-valued fields (transportConfig,
    // restartTimestamps). Cheap because these records are small and flat.
    if (JSON.stringify(left ?? null) !== JSON.stringify(right ?? null)) return false;
  }
  return true;
}

export async function rebuildSubSessions(subSessions: SubSessionRecord[]): Promise<void> {
  const { startWatchingFile, findJsonlPathBySessionId, ensureClaudeSessionFile, preClaimFile, isWatching } = await import('./jsonl-watcher.js');
  const { startWatchingById, isWatching: isCodexWatching, isFileClaimedByOther } = await import('./codex-watcher.js');

  for (const sub of subSessions) {
    const sessionName = subSessionName(sub.id);
    // Execution clones are ephemeral and not reattachable after a daemon restart
    // (parent runs are in-memory). Never rebuild them — the startup sweep destroys
    // them. Rebuilding would spread stale `...existing` identity into a new record.
    if (getSession(sessionName)?.executionCloneMetadata?.kind === EXECUTION_CLONE_KIND) {
      continue;
    }
    const projectName = parentProjectName(sub, sessionName);
    const existing = getSession(sessionName);
    // The web/server projection deliberately calls this durable identifier
    // `ccPresetId`, while local SessionRecord and runtime assembly call it
    // `ccPreset`. Treat an explicitly supplied wire value (including null) as
    // authoritative after restart; only fall back to the local record when an
    // older rebuild caller omitted both spellings entirely.
    const hasWirePreset = Object.prototype.hasOwnProperty.call(sub, 'ccPresetId');
    const hasLegacyPreset = Object.prototype.hasOwnProperty.call(sub, 'ccPreset');
    const suppliedPreset = hasWirePreset ? sub.ccPresetId : hasLegacyPreset ? sub.ccPreset : undefined;
    const normalizedSuppliedPreset = typeof suppliedPreset === 'string' && suppliedPreset.trim()
      ? suppliedPreset.trim()
      : undefined;
    const rebuildCcPreset = hasWirePreset || hasLegacyPreset
      ? normalizedSuppliedPreset
      : existing?.ccPreset;
    const existingRuntime = getTransportRuntime(sessionName);
    if (!existingRuntime && (isIncognitoSession(sub) || isIncognitoSession(existing) || isIncognitoSessionName(sessionName))) {
      continue;
    }
    const runtimeOwner = existingRuntime?.recipientIdentity;
    // A reconnect DTO is a projection, not a runtime-replacement command.
    // AG's local route and learned native handle belong to this exact live
    // owner. Replaying an older route would rotate the store epoch behind
    // the runtime and make its next lazy native start look foreign.
    const ownsLiveAgy = existing?.agentType === AGY_SDK_PROVIDER_ID
      && !!runtimeOwner
      && existing.sessionInstanceId === runtimeOwner.sessionInstanceId
      && existing.runtimeEpoch === runtimeOwner.runtimeEpoch
      && existing.providerSessionId === existingRuntime?.providerSessionId;
    if (isTransportAgent(sub.type) || ownsLiveAgy) {
      const now = Date.now();
      const targetAgentType = ownsLiveAgy ? existing.agentType : sub.type;
      const isAgySub = targetAgentType === AGY_SDK_PROVIDER_ID;
      const inheritedRequestedModel = isAgySub && existing && existing.agentType !== AGY_SDK_PROVIDER_ID
        ? undefined
        : existing?.requestedModel;
      const rebuiltRequestedModel = isAgySub
        ? sanitizeAgyStartupModel(sub.requestedModel ?? inheritedRequestedModel)
        : (sub.requestedModel ?? existing?.requestedModel);
      const candidateActiveModel = sub.activeModel ?? existing?.activeModel;
      const rebuiltActiveModel = isAgySub && !ownsLiveAgy
        ? (rebuiltRequestedModel ?? AGY_DEFAULT_MODEL_ID)
        : (isAgySub && ownsLiveAgy ? (existing.activeModel ?? candidateActiveModel) : candidateActiveModel);
      const resolvedTransport = resolveSubSessionRebuildTransport(existing, sub, false);
      const nextRecord: SessionRecord = {
        ...existing,
        name: sessionName,
        projectName,
        role: 'w1',
        agentType: sub.type,
        projectDir: sub.cwd ?? existing?.projectDir ?? process.cwd(),
        state: rebuiltSessionState(existing, existingRuntime ? (existing?.state ?? 'idle') : 'idle'),
        runtimeType: 'transport',
        providerId: sub.providerId ?? sub.type,
        restarts: existing?.restarts ?? 0,
        restartTimestamps: existing?.restartTimestamps ?? [],
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        label: 'label' in sub && sub.label !== undefined
          ? (sub.label ?? undefined)
          : existing?.label,
        parentSession: sub.parentSession ?? existing?.parentSession,
        requestedModel: rebuiltRequestedModel,
        activeModel: rebuiltActiveModel,
        ...(isAgySub && !ownsLiveAgy && rebuiltActiveModel ? {
          modelDisplay: rebuiltActiveModel,
        } : {}),
        providerSessionId: sub.providerSessionId ?? existing?.providerSessionId,
        providerResumeId: sub.providerResumeId ?? ((existing?.providerId ?? existing?.agentType) === (sub.providerId ?? sub.type) ? existing?.providerResumeId : undefined),
        ccSessionId: sub.ccSessionId ?? existing?.ccSessionId,
        codexSessionId: sub.codexSessionId ?? existing?.codexSessionId,
        effort: sub.effort ?? existing?.effort,
        transportConfig: resolvedTransport.transportConfig,
        ...(resolvedTransport.transportConfigVersion !== undefined
          ? { transportConfigVersion: resolvedTransport.transportConfigVersion }
          : {}),
        description: sub.description ?? existing?.description,
        ccPreset: rebuildCcPreset,
        ...(isIncognitoSession(existing) || isIncognitoSession(sub) ? { incognito: true } : {}),
        ...(ownsLiveAgy ? {
          agentType: existing.agentType,
          providerId: existing.providerId,
          providerSessionId: existing.providerSessionId,
          providerResumeId: existing.providerResumeId,
        } : {}),
      };
      // Rebuild is REPLAYED, not one-shot: the server re-sends it on every
      // reconnect. Writing all of them unconditionally made a reconnect cost a
      // full rewrite of every sub-session record, and `updatedAt: now` alone
      // guaranteed every record always compared as changed — so the store was
      // reserialized and every one of these lines logged, every time, for
      // records that were already correct. With ~113 sub-sessions and a stall
      // driving reconnects, that fed itself.
      if (!sameRebuiltTransportRecord(existing, nextRecord)) {
        upsertSession(nextRecord);
        if (!existingRuntime) {
          logger.info(
            { sessionName, agentType: sub.type, providerId: nextRecord.providerId },
            'Transport sub-session rebuild deferred until first send',
          );
        }
      }
      continue;
    }
    const isShellSub = isShellLikeAgentType(sub.type);
    let liveBackend: 'rust-pty' | 'tmux' = 'tmux';
    let exists = false;
    if (isShellSub && (existing?.terminalBackend === 'rust-pty' || rustPtyHost.hasSession(sessionName))) {
      liveBackend = 'rust-pty';
      exists = rustPtyHost.isAlive(sessionName);
    } else {
      exists = await sessionExists(sessionName);
      liveBackend = exists ? 'tmux' : (isShellSub ? await resolvePreferredShellBackend() : 'tmux');
    }
    const useRustPty = liveBackend === 'rust-pty';
    if (!exists) {
      if (existing && (existing.state === 'error' || isIncognitoSession(existing))) {
        continue;
      }
      await startSubSession({ ...sub, ccPreset: rebuildCcPreset }).catch(() => {});
    } else {
      let stored = existing ?? getSession(sessionName);
      // A sub-session already marked stopped must never have its watcher
      // (re)started here just because its tmux artifact still exists on
      // disk (e.g. remain-on-exit) — rebuildSubSessions is replayed on every
      // server reconnect, so without this guard a stopped sub-session's
      // watcher gets restarted repeatedly, free to adopt another live
      // session's file via directory scan.
      const isStoppedSubSession = stored?.state === 'stopped';
      const paneAlive = useRustPty
        ? rustPtyHost.isAlive(sessionName)
        : await (async () => {
            const tmuxMod = await import('../agent/tmux.js');
            const isPaneAliveFn = Object.prototype.hasOwnProperty.call(tmuxMod, 'isPaneAlive') && typeof tmuxMod.isPaneAlive === 'function'
              ? tmuxMod.isPaneAlive
              : null;
            return isStoppedSubSession || !isPaneAliveFn
              ? true
              : await isPaneAliveFn(sessionName);
          })();
      if (!isStoppedSubSession && !paneAlive) {
        if (shouldAutoRespawnDeadProcessSubSession(stored)) {
          const sm = await import('../agent/session-manager.js');
          if (Object.prototype.hasOwnProperty.call(sm, 'respawnSession') && typeof sm.respawnSession === 'function') {
            await sm.respawnSession(stored!).catch((err) => {
              logger.warn({ err, sessionName }, 'Failed to respawn dead-pane sub-session during rebuild');
            });
            stored = getSession(sessionName) ?? stored;
          }
        } else {
          // Dead pane not eligible for continuation respawn (error, incognito, shell,
          // script, userStopped, or no pending marker): never resurrect or attach watchers.
          continue;
        }
      } else if (!isStoppedSubSession && paneAlive && !hasActiveProcessRestartContinuationRecovery(sessionName)) {
        consumeRestartContinuation(sessionName);
      }
      const effectiveCcSessionId = sub.ccSessionId ?? stored?.ccSessionId;
      if (!isStoppedSubSession && sub.type === 'claude-code' && effectiveCcSessionId && sub.cwd && !isWatching(sessionName)) {
        // Pre-claim before seed creation to prevent main session's watchDir from stealing the file
        preClaimFile(sessionName, findJsonlPathBySessionId(sub.cwd, effectiveCcSessionId));
        await ensureClaudeSessionFile(effectiveCcSessionId, sub.cwd).catch((e) =>
          logger.warn({ err: e, sessionName, ccSessionId: effectiveCcSessionId }, 'Failed to ensure Claude seed session file during sub-session rebuild'),
        );
        startWatchingFile(sessionName, findJsonlPathBySessionId(sub.cwd, effectiveCcSessionId));
      } else if (!isStoppedSubSession && sub.type === 'codex' && !isCodexWatching(sessionName)) {
        const effectiveCodexId = sub.codexSessionId ?? stored?.codexSessionId;
        if (effectiveCodexId && !isFileClaimedByOther(sessionName, effectiveCodexId)) {
          startWatchingById(sessionName, effectiveCodexId, sub.codexModel ?? undefined);
        }
      } else if (!isStoppedSubSession && sub.type === 'opencode') {
        const { startWatching: startOpenCodeWatching, isWatching: isOpenCodeWatching } = await import('./opencode-watcher.js');
        const effectiveOpenCodeId = sub.opencodeSessionId ?? stored?.opencodeSessionId;
        if (sub.cwd && effectiveOpenCodeId && !isOpenCodeWatching(sessionName)) {
          void startOpenCodeWatching(sessionName, sub.cwd, effectiveOpenCodeId);
        }
      }
      // Merge all session IDs: prefer server-provided, fall back to local store
      const effectiveCodexSessionId = sub.codexSessionId ?? stored?.codexSessionId;
      const effectiveGeminiSessionId = sub.geminiSessionId ?? stored?.geminiSessionId;
      const effectiveOpenCodeSessionId = sub.opencodeSessionId ?? stored?.opencodeSessionId;
      const resolvedTransport = resolveSubSessionRebuildTransport(stored, sub, true);
      upsertSession({
        name: sessionName, projectName, agentType: sub.type, agentVersion: stored?.agentVersion ?? await getAgentVersion(sub.type as AgentType, sub.shellBin ?? undefined), role: 'w1', state: rebuiltSessionState(stored),
        sessionInstanceId: stored?.sessionInstanceId,
        runtimeEpoch: stored?.runtimeEpoch,
        projectDir: sub.cwd ?? '',
        label: 'label' in sub && sub.label !== undefined
          ? (sub.label ?? undefined)
          : (stored?.label ?? undefined),
        // shell/script launch binary survives a daemon-restart rebuild (config, not identity).
        ...((sub.type === 'shell' || sub.type === 'script') && (sub.shellBin ?? stored?.shellBin) ? { shellBin: sub.shellBin ?? stored?.shellBin ?? undefined } : {}),
        ccSessionId: effectiveCcSessionId ?? undefined,
        codexSessionId: effectiveCodexSessionId ?? undefined,
        geminiSessionId: effectiveGeminiSessionId ?? undefined,
        opencodeSessionId: effectiveOpenCodeSessionId ?? undefined,
        parentSession: sub.parentSession ?? stored?.parentSession,
        requestedModel: sub.requestedModel ?? stored?.requestedModel,
        activeModel: sub.activeModel ?? stored?.activeModel,
        modelDisplay: sub.activeModel ?? stored?.activeModel ?? stored?.modelDisplay,
        planLabel: stored?.planLabel,
        permissionLabel: stored?.permissionLabel,
        quotaLabel: stored?.quotaLabel,
        quotaUsageLabel: stored?.quotaUsageLabel,
        quotaMeta: stored?.quotaMeta,
        quotaPruned: stored?.quotaPruned,
        codexCreditsBalance: stored?.codexCreditsBalance,
        codexCreditsHasCredits: stored?.codexCreditsHasCredits,
        codexCreditsUnlimited: stored?.codexCreditsUnlimited,
        effort: sub.effort ?? stored?.effort,
        // Reconcile version + config together so unversioned/stale rebuilds never overwrite newer applied updates.
        transportConfig: resolvedTransport.transportConfig,
        ...(resolvedTransport.transportConfigVersion !== undefined
          ? { transportConfigVersion: resolvedTransport.transportConfigVersion }
          : {}),
        // Preserve existing diagnostic fields instead of resetting
        restarts: stored?.restarts ?? 0,
        restartTimestamps: stored?.restartTimestamps ?? [],
        createdAt: stored?.createdAt ?? Date.now(),
        updatedAt: Date.now(),
        // Sticky fields — the upsert above is a *replace*, so anything we
        // don't copy forward gets wiped. Without carrying these over, daemon
        // restart resets preset/description/userCreated/memory-dedup state
        // and the next respawn spawns the raw CLI without preset env.
        ...(rebuildCcPreset ? { ccPreset: rebuildCcPreset } : {}),
        ...(sub.description ?? stored?.description ? { description: sub.description ?? stored?.description ?? undefined } : {}),
        ...(stored?.userCreated ? { userCreated: stored.userCreated } : {}),
        ...(isShellSub ? { terminalBackend: liveBackend } : {}),
        ...(stored?.startupMemoryInjected ? { startupMemoryInjected: true } : {}),
        ...(stored?.cloudSkillDocsStartupDelivered ? {
          cloudSkillDocsStartupDelivered: true,
          ...(stored.cloudSkillDocsDeliveredEpoch ? { cloudSkillDocsDeliveredEpoch: stored.cloudSkillDocsDeliveredEpoch } : {}),
          ...(stored.cloudSkillDocsDeliveredFingerprint ? { cloudSkillDocsDeliveredFingerprint: stored.cloudSkillDocsDeliveredFingerprint } : {}),
          ...(stored.cloudSkillDocsLastVerifiedAt !== undefined ? { cloudSkillDocsLastVerifiedAt: stored.cloudSkillDocsLastVerifiedAt } : {}),
          ...(stored.cloudSkillDocsDeliveredActorKey ? { cloudSkillDocsDeliveredActorKey: stored.cloudSkillDocsDeliveredActorKey } : {}),
          ...(stored.cloudSkillDocsDeliveredHadNonEmpty !== undefined ? { cloudSkillDocsDeliveredHadNonEmpty: stored.cloudSkillDocsDeliveredHadNonEmpty } : {}),
          ...(stored.cloudSkillDocsActorStates ? { cloudSkillDocsActorStates: stored.cloudSkillDocsActorStates } : {}),
        } : {}),
        ...(stored?.cloudSkillDocsSharedHistory ? { cloudSkillDocsSharedHistory: true } : {}),
        ...(stored?.cloudSkillDocsPrivateInThread ? { cloudSkillDocsPrivateInThread: true } : {}),
        ...(stored?.cloudSkillDocsThreadScope ? { cloudSkillDocsThreadScope: stored.cloudSkillDocsThreadScope } : {}),
        ...(stored?.recentInjectionHistory && stored.recentInjectionHistory.length > 0
          ? { recentInjectionHistory: stored.recentInjectionHistory }
          : {}),
        ...(stored?.hookCredential ? { hookCredential: stored.hookCredential } : {}),
        ...(stored?.nativeAgentLaunchFence ? { nativeAgentLaunchFence: stored.nativeAgentLaunchFence } : {}),
        ...(stored?.summarySyncFingerprints && stored.summarySyncFingerprints.length > 0
          ? { summarySyncFingerprints: stored.summarySyncFingerprints }
          : {}),
      });
    }
  }
}

export async function detectShells(): Promise<string[]> {
  const shells: string[] = [];

  if (process.platform === 'win32') {
    // Windows: check for PowerShell, pwsh, cmd, wsl
    const sysRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const winCandidates = [
      `${sysRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
      'pwsh.exe',
      `${sysRoot}\\System32\\cmd.exe`,
      `${sysRoot}\\System32\\wsl.exe`,
    ];
    // Also check COMSPEC
    const comspec = process.env.COMSPEC;
    if (comspec && existsSync(comspec) && !shells.includes(comspec)) shells.push(comspec);
    for (const candidate of winCandidates) {
      if (existsSync(candidate) && !shells.includes(candidate)) shells.push(candidate);
    }
    // Check if pwsh (PowerShell 7+) is on PATH
    if (!shells.some((s) => s.includes('pwsh'))) {
      try {
        const { execSync } = await import('child_process');
        const pwshPath = execSync('where pwsh.exe', { encoding: 'utf-8', timeout: 3000 }).trim().split('\n')[0];
        if (pwshPath && existsSync(pwshPath) && !shells.includes(pwshPath)) shells.push(pwshPath);
      } catch { /* not found */ }
    }
  } else {
    // Unix: check common shell paths
    const CANDIDATES = ['fish', 'zsh', 'bash', 'sh'];
    const SEARCH_PATHS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
    const envShell = process.env.SHELL;
    if (envShell && existsSync(envShell)) shells.push(envShell);
    for (const dir of SEARCH_PATHS) {
      for (const candidate of CANDIDATES) {
        const full = `${dir}/${candidate}`;
        if (existsSync(full) && !shells.includes(full)) shells.push(full);
      }
    }
  }
  return shells;
}

export async function readSubSessionResponse(sessionName: string): Promise<{ status: 'working' | 'idle'; response?: string }> {
  const { capturePane } = await import('../agent/tmux.js');
  const { detectStatus } = await import('../agent/detect.js');
  const lines = await capturePane(sessionName).catch(() => []);
  if (!(await sessionExists(sessionName))) return { status: 'idle', response: '' };
  const { getSession } = await import('../store/session-store.js');
  const record = getSession(sessionName);
  const agentType = (record?.agentType ?? 'shell') as AgentType;
  const status = agentType === 'codex' && record?.state
    ? (record.state === 'idle' ? 'idle' : 'thinking')
    : detectStatus(lines, agentType);
  if (status !== 'idle') return { status: 'working' };
  // SQLite projection is the sole chat-history read source. If it's
  // transiently unavailable we leave `events` empty and let the captured-pane
  // text fallback below serve the response — no JSONL `read()` fallback (that
  // synchronous main-thread read amplified event-loop saturation under load,
  // and JSONL is now write/backup-only).
  let events: Awaited<ReturnType<typeof timelineStore.readPreferred>> = [];
  try {
    events = await timelineStore.readPreferred(sessionName);
  } catch (err) {
    const { default: lifecycleLogger } = await import('../util/logger.js');
    lifecycleLogger.warn({ err, sessionName }, 'readSubSessionResponse: projection read failed; using captured-pane text (no JSONL fallback)');
  }
  const lastUserMsgIdx = events.map((e) => e.type).lastIndexOf('user.message');
  const responseEvents = lastUserMsgIdx >= 0 ? events.slice(lastUserMsgIdx + 1) : events;
  const textParts = responseEvents.filter((e) => e.type === 'assistant.text').map((e) => String(e.payload.text ?? ''));
  return { status: 'idle', response: textParts.length > 0 ? textParts.join('\n') : lines.join('\n') };
}
