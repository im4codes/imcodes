/**
 * Pod-sticky Web API client for Quick-Collab group voting.
 * Always passes `?serverId=` so multi-pod deployments route directly to the host daemon's pod.
 */
import {
  QUICK_COLLAB_VOTE_API_PATH,
  type QuickCollabVoteRecord,
} from '@shared/quick-collab-votes.js';
import { relayApiFetch } from '../multi-relay.js';

function withServerId(path: string, serverId?: string | null): string {
  if (!serverId) return path;
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}serverId=${encodeURIComponent(serverId)}`;
}

export interface QuickCollabVoteRequestOptions {
  serverId?: string | null;
  relayOrigin?: string | null;
  reason?: string;
}

export async function getQuickCollabVote(
  voteId: string,
  serverId?: string | null,
  relayOrigin?: string | null,
): Promise<QuickCollabVoteRecord> {
  const path = withServerId(`${QUICK_COLLAB_VOTE_API_PATH}/${encodeURIComponent(voteId)}`, serverId);
  const res = await relayApiFetch<{ vote: QuickCollabVoteRecord }>(relayOrigin, path);
  return res.vote;
}

export async function castQuickCollabVote(
  voteId: string,
  optionIndex: number,
  options?: QuickCollabVoteRequestOptions,
): Promise<QuickCollabVoteRecord> {
  const path = withServerId(
    `${QUICK_COLLAB_VOTE_API_PATH}/${encodeURIComponent(voteId)}/cast`,
    options?.serverId,
  );
  const res = await relayApiFetch<{ vote: QuickCollabVoteRecord }>(options?.relayOrigin, path, {
    method: 'POST',
    body: JSON.stringify({
      optionIndex,
      ...(options?.reason ? { reason: options.reason } : {}),
    }),
  });
  return res.vote;
}

export async function closeQuickCollabVote(
  voteId: string,
  serverId?: string | null,
  relayOrigin?: string | null,
): Promise<QuickCollabVoteRecord> {
  const path = withServerId(
    `${QUICK_COLLAB_VOTE_API_PATH}/${encodeURIComponent(voteId)}/close`,
    serverId,
  );
  const res = await relayApiFetch<{ vote: QuickCollabVoteRecord }>(relayOrigin, path, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  return res.vote;
}
