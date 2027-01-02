import {
  collectCloudSkillDocScopeItemIds,
  type CloudSkillDocIndexResponse,
  type CloudSkillDocsActorDeliveryState,
  type CloudSkillDocsThreadScope,
} from './cloud-docs.js';

/**
 * Determine whether an active-turn append must defer because a previously delivered
 * Cloud Skill Doc was revoked. Shared/public threads always check the sticky historical
 * thread union; single-owner private threads check only the actor's currently active
 * delivered set so unpinned/emptied historical docs never permanently trap appends.
 */
export function hasRevokedCloudSkillDocItemsForActiveAppend(input: {
  sharedContextActive: boolean;
  prevThreadScope: CloudSkillDocsThreadScope | null | undefined;
  actorState: Pick<CloudSkillDocsActorDeliveryState, 'fingerprint' | 'hadNonEmpty' | 'itemIds'>;
  legacyDeliveredHadNonEmpty: boolean;
  freshFingerprint: string;
  nextIndex: Pick<CloudSkillDocIndexResponse, 'docs' | 'foldedFolders'>;
}): boolean {
  const nextItemSet = new Set(collectCloudSkillDocScopeItemIds(input.nextIndex));
  const prevScope = input.prevThreadScope ?? null;
  if (input.sharedContextActive) {
    if (prevScope && prevScope.itemIds.length > 0) {
      for (const prevId of prevScope.itemIds) {
        if (!nextItemSet.has(prevId)) return true;
      }
      return false;
    }
    return !prevScope && input.legacyDeliveredHadNonEmpty && nextItemSet.size === 0;
  }
  if (input.actorState.hadNonEmpty === false) {
    return false;
  }
  if (input.actorState.fingerprint !== null && input.freshFingerprint === input.actorState.fingerprint) {
    return false;
  }
  if (Array.isArray(input.actorState.itemIds)) {
    for (const activeId of input.actorState.itemIds) {
      if (!nextItemSet.has(activeId)) return true;
    }
    return false;
  }
  if (prevScope && prevScope.itemIds.length > 0) {
    for (const prevId of prevScope.itemIds) {
      if (!nextItemSet.has(prevId)) return true;
    }
    return false;
  }
  return !prevScope && input.legacyDeliveredHadNonEmpty && nextItemSet.size === 0;
}
