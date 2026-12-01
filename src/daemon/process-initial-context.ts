import { isShellLikeAgentType } from '../../shared/agent-types.js';
import { getSession, upsertSession } from '../store/session-store.js';
import { identityPromptHash } from '../util/identity-prompt-hash.js';
import { runWithProcessSessionSendLock } from './process-send-lock.js';
import {
  enforceCurrentAuthorizationOnPrompt,
  type IdentityAuthorizationSnapshot,
} from './session-identity-resolver.js';
import { resolveSessionEffectiveSharedMachineAuthority } from './shared-machine-authority-context.js';

export interface ProcessInitialContextDeliveryInput {
  sessionName: string;
  expectedInstanceId?: string;
  expectedRuntimeEpoch?: string;
  description?: string;
  resolvedIdentity: {
    prompt: string | undefined;
    plainPrompt?: string | undefined;
    snapshot: IdentityAuthorizationSnapshot | null;
  };
  extraPartsAfterIdentity?: ReadonlyArray<string | undefined>;
}

/**
 * Shared final-boundary injector for process sessions (launch, respawn, and sub-session start).
 * Completes async writer preparation, acquires the session send mutex, verifies the live
 * session instance/runtime epoch and current ACL snapshot without yielding before writing,
 * and delivers synchronously via the private input writer (never creating a temp prompt file
 * for protected content).
 */
export async function deliverProcessInitialContext(
  input: ProcessInitialContextDeliveryInput,
): Promise<{ delivered: boolean; finalIdentityPrompt: string | undefined }> {
  const { sessionName, expectedInstanceId, expectedRuntimeEpoch, resolvedIdentity } = input;
  const fallbackPlain = resolvedIdentity.plainPrompt?.trim() || undefined;

  return runWithProcessSessionSendLock(sessionName, async () => {
    const tmuxMod = await import('../agent/tmux.js');
    const hasPrivateWriter = Object.keys(tmuxMod).includes('preparePrivateInputWriter')
      && typeof tmuxMod.preparePrivateInputWriter === 'function';
    const writePrivate = hasPrivateWriter
      ? await tmuxMod.preparePrivateInputWriter(sessionName)
      : null;

    // ── SYNCHRONOUS CRITICAL SECTION (zero awaits between validation and write) ──
    const current = getSession(sessionName);
    if (!current || isShellLikeAgentType(current.agentType) || current.state === 'stopped') {
      return { delivered: false, finalIdentityPrompt: fallbackPlain };
    }
    if (expectedInstanceId && current.sessionInstanceId && current.sessionInstanceId !== expectedInstanceId) {
      return { delivered: false, finalIdentityPrompt: fallbackPlain };
    }
    if (expectedRuntimeEpoch && current.runtimeEpoch && current.runtimeEpoch !== expectedRuntimeEpoch) {
      return { delivered: false, finalIdentityPrompt: fallbackPlain };
    }

    let finalIdentityPrompt = resolvedIdentity.snapshot
      ? enforceCurrentAuthorizationOnPrompt(
          { prompt: resolvedIdentity.prompt, plainPrompt: resolvedIdentity.plainPrompt },
          resolvedIdentity.snapshot,
        )
      : resolvedIdentity.prompt;

    const instanceId = current.sessionInstanceId?.trim() || expectedInstanceId?.trim();
    const runtimeEpoch = current.runtimeEpoch?.trim() || expectedRuntimeEpoch?.trim();
    if (!instanceId || !runtimeEpoch) {
      finalIdentityPrompt = fallbackPlain;
    } else {
      const sma = resolveSessionEffectiveSharedMachineAuthority({
        sessionName,
        identity: { sessionInstanceId: instanceId, runtimeEpoch },
        sessionRunning: current.state === 'running',
        runtime: null,
      });
      if (sma.required && !sma.authority) {
        finalIdentityPrompt = fallbackPlain;
      }
    }

    // Never deliver protected CloudDocs through an async temp-file fallback if a unit-test mock omitted privateWriter.
    if (!writePrivate && resolvedIdentity.plainPrompt !== undefined && finalIdentityPrompt !== resolvedIdentity.plainPrompt) {
      finalIdentityPrompt = fallbackPlain;
    }

    const effectiveHash = identityPromptHash(finalIdentityPrompt);
    if (current.appliedIdentityHash !== effectiveHash) {
      upsertSession({ ...current, appliedIdentityHash: effectiveHash, updatedAt: Date.now() });
    }

    const initParts: string[] = [];
    if (input.description) initParts.push(input.description);
    if (finalIdentityPrompt) initParts.push(finalIdentityPrompt);
    for (const part of input.extraPartsAfterIdentity ?? []) {
      if (part) initParts.push(part);
    }
    if (initParts.length === 0) {
      return { delivered: false, finalIdentityPrompt };
    }

    const initMsg = `[Context — absorb silently, do not respond to this message]\n${initParts.join('\n\n')}`;
    if (writePrivate) {
      writePrivate(initMsg);
      return { delivered: true, finalIdentityPrompt };
    }

    await tmuxMod.sendKeys(sessionName, initMsg);
    return { delivered: true, finalIdentityPrompt };
  });
}
