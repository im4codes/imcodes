import {
  SESSION_IDENTITY_SCOPES,
  renderSessionIdentityProfiles,
  sessionIdentityPairKey,
  sessionIdentityProjectKey,
} from '../../../shared/session-identity.js';
import {
  TASK_PAIR_NO_AUDITOR,
  isTerminalTaskPairStatus,
  type TaskPairState,
} from '../../../shared/task-pair.js';
import { applyEffectiveSessionIdentity } from '../../agent/session-manager.js';
import { getSession } from '../../store/session-store.js';
import logger from '../../util/logger.js';
import { getLocalSessionIdentityProfile } from '../session-identity-local-store.js';
import { getEffectiveSessionIdentityProfiles } from '../session-identity-mcp-client.js';

type PairIdentityRefreshDeps = {
  applyEffectiveIdentity?: typeof applyEffectiveSessionIdentity;
};

let testDeps: PairIdentityRefreshDeps | undefined;

export function setPairIdentityRefreshDepsForTests(deps: PairIdentityRefreshDeps | undefined): void {
  testDeps = deps;
}

/**
 * Push a pair's persisted `<pair>` identity profile into live non-queued
 * participants before delivering their initial brief or handoff message.
 */
export async function refreshPairIdentityForParticipants(
  pair: TaskPairState,
  options: { targets?: ReadonlyArray<string> } = {},
): Promise<void> {
  if (!pair || pair.status === 'queued' || isTerminalTaskPairStatus(pair.status)) return;
  const pairKey = sessionIdentityPairKey(pair.taskId);
  const pairProfile = await getLocalSessionIdentityProfile(SESSION_IDENTITY_SCOPES.PAIR, pairKey).catch(() => null);
  if (!pairProfile) return;

  const allowedParticipants = [pair.executor, pair.auditor].filter(
    (name): name is string => Boolean(name) && name !== TASK_PAIR_NO_AUDITOR,
  );
  const candidateTargets = options.targets
    ? options.targets.filter((name) => Boolean(name) && name !== TASK_PAIR_NO_AUDITOR)
    : allowedParticipants;
  const targets = [...new Set(candidateTargets)];
  const applyIdentity = testDeps?.applyEffectiveIdentity ?? applyEffectiveSessionIdentity;

  await Promise.all(
    targets.map(async (sessionName) => {
      try {
        const session = getSession(sessionName);
        if (!session || session.state === 'stopped') return;
        const effective = await getEffectiveSessionIdentityProfiles({
          projectKey: sessionIdentityProjectKey({
            contextNamespace: session.contextNamespace,
            project: session.projectName,
          }),
          sessionName: session.name,
          pairKey,
        });
        if (effective.status !== 'ok') {
          logger.warn({ taskId: pair.taskId, sessionName, message: effective.message }, 'task-pair: failed to read effective identity before brief delivery');
          return;
        }
        const prompt = renderSessionIdentityProfiles(effective.profiles);
        await applyIdentity(session.name, prompt, { refresh: true });
      } catch (err) {
        logger.warn({ err, taskId: pair.taskId, sessionName }, 'task-pair: failed to refresh pair identity before brief delivery');
      }
    }),
  );
}
