import type { EffectiveActorRole, SharedActorEnvelope } from '@shared/tab-sharing.js';
import { isSharedMemoryNamespaceScope } from '@shared/important-memory.js';

export type ShareRole = 'viewer' | 'participant';

export type ShareTarget =
  | { kind: 'server'; serverId: string }
  | { kind: 'main'; serverId: string; sessionName: string }
  | { kind: 'subsession'; serverId: string; subSessionId: string; subSessionDisplayName?: string };

export type ShareStatus = 'active' | 'revoked' | 'expired' | 'target-unavailable';

export interface SharedUserSummary {
  id: string;
  displayName: string;
  role: ShareRole;
  status: ShareStatus;
}

export interface SharedStateSummary {
  /** Provenance of an incoming grant; never infer this from participant role. */
  targetKind?: ShareTarget['kind'];
  scopeLabel?: string | null;
  effectiveRole?: ShareRole | null;
  status?: ShareStatus | null;
  users?: SharedUserSummary[];
  outgoing?: boolean;
  activeDispatchId?: string | null;
  unavailableReason?: string | null;
}

/**
 * A tab whose access is scoped by someone else's grant. An OUTGOING share is
 * the local user's own tab being shared out, so it is never scoped.
 */
export function isShareScopedState(shared: SharedStateSummary | null | undefined): boolean {
  return !!shared && shared.outgoing !== true;
}

/**
 * Whether a tab is currently in any multi-user shared state (incoming viewer/
 * participant grant OR active outgoing share). Distinct from write authority
 * (`canSharedActorControlSession`): active participants and outgoing sharers
 * can control the session yet MUST still exclude private `user` memories.
 */
export function isMultiUserSharedState(shared: SharedStateSummary | null | undefined): boolean {
  if (!shared) return false;
  if (shared.outgoing === true) {
    if (shared.status === 'active') return true;
    return Array.isArray(shared.users) && shared.users.some((u) => u.status === 'active');
  }
  return shared.status !== 'revoked' && shared.status !== 'expired';
}

export interface SharedSessionCandidate {
  sharedState?: SharedStateSummary | null;
  contextNamespace?: { scope?: string | null } | null;
}

/**
 * Authoritative multi-user shared-session predicate across a session and its
 * optional parent session (so sub-sessions inherit parent sharing boundaries).
 */
export function isMultiUserSharedSession(
  session: SharedSessionCandidate | null | undefined,
  parentSession?: SharedSessionCandidate | null | undefined,
): boolean {
  return Boolean(
    isMultiUserSharedState(session?.sharedState)
    || isSharedMemoryNamespaceScope(session?.contextNamespace?.scope)
    || isMultiUserSharedState(parentSession?.sharedState)
    || isSharedMemoryNamespaceScope(parentSession?.contextNamespace?.scope),
  );
}

/**
 * Write authority on a shared tab.
 *
 * A participant drives the session exactly as its owner does — it already
 * sends, restarts and edits settings — so it also controls session-level
 * switches such as automatic supervision. A viewer never does. Capability
 * rules that are about the SESSION rather than the actor (Brain-only
 * supervision ownership, for one) are separate and still apply on top.
 */
export function canSharedActorControlSession(shared: SharedStateSummary | null | undefined): boolean {
  if (!isShareScopedState(shared)) return true;
  return shared?.status === 'active' && shared.effectiveRole === 'participant';
}

export function canSharedActorManageServer(shared: SharedStateSummary | null | undefined): boolean {
  if (!isShareScopedState(shared)) return true;
  return shared?.status === 'active'
    && shared.effectiveRole === 'participant'
    && shared.targetKind === 'server';
}

export type SharedActorDisplaySummary = Pick<SharedActorEnvelope, 'actorDisplayName' | 'effectiveActorRole'>;

export function parseSharedActorDisplay(value: unknown): SharedActorDisplaySummary | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<SharedActorEnvelope>;
  const actorDisplayName = typeof raw.actorDisplayName === 'string' ? raw.actorDisplayName.trim() : '';
  const effectiveActorRole = typeof raw.effectiveActorRole === 'string'
    ? raw.effectiveActorRole as EffectiveActorRole
    : null;
  if (!actorDisplayName || !effectiveActorRole) return null;
  return { actorDisplayName, effectiveActorRole };
}

export function sharedActorRoleLabelKey(role: EffectiveActorRole): string | null {
  if (role === 'viewer' || role === 'participant') return `share.role.${role}`;
  if (role === 'server-member') return 'share.role.serverMember';
  if (role === 'server-manager') return 'share.role.serverManager';
  if (role === 'system') return 'share.role.system';
  return null;
}

export function formatSharedActorLabel(
  t: (key: string, options?: Record<string, unknown>) => string,
  value: unknown,
): string | null {
  const actor = parseSharedActorDisplay(value);
  if (!actor) return null;
  const roleKey = sharedActorRoleLabelKey(actor.effectiveActorRole);
  return t('share.actorLabel', {
    name: actor.actorDisplayName,
    role: roleKey ? t(roleKey) : actor.effectiveActorRole,
  });
}

export interface ShareDialogTarget {
  serverId: string;
  fixedTarget?: ShareTarget;
  serverLabel?: string | null;
  sessionName: string;
  tabLabel: string;
  subSessionId?: string | null;
  subSessionDisplayName?: string | null;
}

export interface ShareGrantSummary {
  id: string;
  targetUserId: string;
  targetUserDisplayName: string;
  role: ShareRole;
  status: ShareStatus;
  target?: ShareTarget;
  targetRef?: string;
  targetLabel?: string | null;
  expiresAt?: number | string | null;
}

export function shareTargetKey(target: ShareTarget | null | undefined): string | null {
  if (!target) return null;
  if (target.kind === 'server') return `server:${target.serverId}`;
  if (target.kind === 'main') return `main:${target.serverId}:${target.sessionName}`;
  return `subsession:${target.serverId}:${target.subSessionId}`;
}

export function buildCurrentTabShareTarget(target: ShareDialogTarget): ShareTarget {
  if (target.subSessionId?.trim()) {
    return {
      kind: 'subsession',
      serverId: target.serverId,
      subSessionId: target.subSessionId.trim(),
      ...(target.subSessionDisplayName ? { subSessionDisplayName: target.subSessionDisplayName } : {}),
    };
  }
  return { kind: 'main', serverId: target.serverId, sessionName: target.sessionName };
}

export function isParticipantRole(role: ShareRole): boolean {
  return role === 'participant';
}

export function parseShareExpiresAtMs(expiresAt: number | string | null | undefined): number | null {
  if (expiresAt === null || expiresAt === undefined || expiresAt === '') return null;
  if (typeof expiresAt === 'number') {
    return Number.isFinite(expiresAt) ? expiresAt : null;
  }
  if (typeof expiresAt === 'string') {
    const trimmed = expiresAt.trim();
    if (!trimmed) return null;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function effectiveShareGrantStatus(
  share: Pick<ShareGrantSummary, 'status' | 'expiresAt'>,
  nowMs = Date.now(),
): ShareStatus {
  if (share.status !== 'active') return share.status;
  const expiresAtMs = parseShareExpiresAtMs(share.expiresAt);
  if (expiresAtMs !== null && expiresAtMs <= nowMs) return 'expired';
  return 'active';
}

export function isShareGrantActive(
  share: Pick<ShareGrantSummary, 'status' | 'expiresAt'>,
  nowMs = Date.now(),
): boolean {
  return effectiveShareGrantStatus(share, nowMs) === 'active';
}
