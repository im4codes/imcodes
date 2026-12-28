/**
 * QuickCollabAgentsModal — manage a window's pinned `@Agent` quick-collab roster.
 *
 * - Lists current pinned agents (online dot, alias / default name, target subtitle,
 *   missing badge, click-to-jump/open, inline rename [empty = reset to auto default],
 *   and remove).
 * - 3-tab Add section: current sub-sessions, same-server other projects/subs,
 *   and cross-device servers (with expandable sub-sessions, online-first sorting,
 *   live search, and optional custom alias).
 * - Unmounts completely when closed (zero hidden animations / WKWebView cost).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import {
  QUICK_COLLAB_LIMITS,
  QUICK_COLLAB_TARGET_KINDS,
  isQuickCollabSubSessionKey,
  sanitizeQuickCollabAlias,
  type QuickCollabAgentDto,
  type QuickCollabCandidateSession,
  type QuickCollabCandidatesResponse,
} from '@shared/quick-collab-agents.js';
import { isWorkerSessionName } from '@shared/session-scope.js';
import type { CollabJumpTarget } from '@shared/cross-server-collab-markers.js';
import { SESSION_IDENTITY_SCOPES } from '@shared/session-identity.js';
import { listQuickCollabCandidates } from '../api/quick-collab.js';
import type { AddQuickCollabAgentInput, UpdateQuickCollabAgentInput } from '../api/quick-collab.js';
import type { WsClient } from '../ws-client.js';
import { SessionIdentityTabs } from './SessionIdentityTabs.js';

type AddTab = 'currentSubs' | 'sameServer' | 'remoteServers';

export interface QuickCollabAgentsModalProps {
  open: boolean;
  hostServerId: string;
  hostSessionKey: string;
  accountScope?: string | null;
  accountUserId?: string | null;
  relayOrigin?: string | null;
  relayCacheScope?: string | null;
  ws?: WsClient | null;
  agents: QuickCollabAgentDto[];
  loading?: boolean;
  onClose: () => void;
  onAdd: (input: Omit<AddQuickCollabAgentInput, 'hostServerId' | 'hostSessionKey'>) => Promise<QuickCollabAgentDto | null>;
  onUpdate: (id: string, patch: UpdateQuickCollabAgentInput) => Promise<QuickCollabAgentDto | null>;
  onRemove: (id: string) => Promise<boolean>;
  onJump?: (target: CollabJumpTarget) => void;
  onMention?: (target: Pick<QuickCollabAgentDto, 'targetServerId' | 'targetSessionKey' | 'effectiveAlias'>) => void;
  onRefreshAgents?: () => Promise<QuickCollabAgentDto[]>;
}

function getEffectiveCandidateKind(c: QuickCollabCandidateSession): QuickCollabCandidateSession['kind'] {
  return isQuickCollabSubSessionKey(c.sessionKey)
    ? QUICK_COLLAB_TARGET_KINDS.SUB
    : c.kind;
}

function pickPreferredCandidate(
  existing: QuickCollabCandidateSession,
  incoming: QuickCollabCandidateSession,
): QuickCollabCandidateSession {
  const rank = (c: QuickCollabCandidateSession): number => (
    (c.kind === QUICK_COLLAB_TARGET_KINDS.SUB ? 4 : 0)
    + (c.parentSession ? 2 : 0)
    + (c.subLabel ? 1 : 0)
  );
  const preferred = rank(incoming) > rank(existing) ? incoming : existing;
  const fallback = preferred === incoming ? existing : incoming;
  return {
    ...preferred,
    parentSession: preferred.parentSession ?? fallback.parentSession ?? null,
    subLabel: preferred.subLabel ?? fallback.subLabel ?? null,
    sessionLabel: preferred.sessionLabel ?? fallback.sessionLabel ?? null,
    projectName: preferred.projectName ?? fallback.projectName ?? null,
    agentType: preferred.agentType ?? fallback.agentType ?? null,
    online: existing.online || incoming.online,
    alreadyAdded: existing.alreadyAdded || incoming.alreadyAdded,
  };
}

function mergeIntoCandidateBucket(
  globalByKey: Map<string, { bucket: string; candidate: QuickCollabCandidateSession }>,
  buckets: Map<string, QuickCollabCandidateSession[]>,
  bucketId: string,
  candidate: QuickCollabCandidateSession,
): void {
  if (!isQuickCollabSubSessionKey(candidate.sessionKey) && isWorkerSessionName(candidate.sessionKey)) {
    return;
  }
  const key = `${candidate.serverId}\0${candidate.sessionKey}`;
  const existing = globalByKey.get(key);
  if (existing) {
    const merged = pickPreferredCandidate(existing.candidate, candidate);
    existing.candidate = merged;
    const ownerList = buckets.get(existing.bucket);
    if (ownerList) {
      const idx = ownerList.findIndex((item) => item.serverId === candidate.serverId && item.sessionKey === candidate.sessionKey);
      if (idx >= 0) ownerList[idx] = merged;
    }
    return;
  }
  let list = buckets.get(bucketId);
  if (!list) {
    list = [];
    buckets.set(bucketId, list);
  }
  list.push(candidate);
  globalByKey.set(key, { bucket: bucketId, candidate });
}

function normalizeCandidatesResponse(response: QuickCollabCandidatesResponse): QuickCollabCandidatesResponse {
  const globalByKey = new Map<string, { bucket: string; candidate: QuickCollabCandidateSession }>();
  const buckets = new Map<string, QuickCollabCandidateSession[]>();
  const CURRENT_BUCKET = '__currentSubs__';
  const SAME_BUCKET = '__sameServer__';

  for (const c of response.currentSubs) {
    mergeIntoCandidateBucket(globalByKey, buckets, CURRENT_BUCKET, c);
  }
  for (const c of response.sameServer) {
    mergeIntoCandidateBucket(globalByKey, buckets, SAME_BUCKET, c);
  }
  const remoteGroups: QuickCollabCandidatesResponse['remoteServers'] = [];
  const remoteMetaByServer = new Map<string, { serverId: string; serverName: string; online: boolean; bucketId: string }>();
  for (const srv of response.remoteServers) {
    const bucketId = `__remote__${srv.serverId}`;
    let meta = remoteMetaByServer.get(srv.serverId);
    if (!meta) {
      meta = { serverId: srv.serverId, serverName: srv.serverName, online: srv.online, bucketId };
      remoteMetaByServer.set(srv.serverId, meta);
      remoteGroups.push({ serverId: srv.serverId, serverName: srv.serverName, online: srv.online, sessions: [] });
    } else {
      meta.online = meta.online || srv.online;
    }
    for (const c of srv.sessions) {
      mergeIntoCandidateBucket(globalByKey, buckets, meta.bucketId, c);
    }
  }

  return {
    currentSubs: buckets.get(CURRENT_BUCKET) ?? [],
    sameServer: buckets.get(SAME_BUCKET) ?? [],
    remoteServers: remoteGroups
      .map((srv) => {
        const meta = remoteMetaByServer.get(srv.serverId)!;
        const sessions = buckets.get(meta.bucketId) ?? [];
        return { ...srv, online: meta.online, sessions };
      })
      .filter((srv) => srv.sessions.length > 0),
  };
}

function candidateMatches(c: QuickCollabCandidateSession, needle: string): boolean {
  if (!needle) return true;
  const displayName = formatCandidateDisplayName(c).toLowerCase();
  return (
    displayName.includes(needle)
    || c.defaultName.toLowerCase().includes(needle)
    || c.sessionKey.toLowerCase().includes(needle)
    || c.serverName.toLowerCase().includes(needle)
    || (c.sessionLabel?.toLowerCase().includes(needle) ?? false)
    || (c.projectName?.toLowerCase().includes(needle) ?? false)
    || (c.subLabel?.toLowerCase().includes(needle) ?? false)
  );
}

function candidateMatchesWithoutServer(c: QuickCollabCandidateSession, needle: string): boolean {
  if (!needle) return false;
  const serverLabel = (c.serverName || c.serverId).toLowerCase();
  const displayLower = formatCandidateDisplayName(c).toLowerCase();
  const serverPrefix = `${serverLabel}:`;
  const displayWithoutServer = displayLower.startsWith(serverPrefix)
    ? displayLower.slice(serverPrefix.length)
    : displayLower;
  return (
    displayWithoutServer.includes(needle)
    || c.sessionKey.toLowerCase().includes(needle)
    || (c.sessionLabel?.toLowerCase().includes(needle) ?? false)
    || (c.projectName?.toLowerCase().includes(needle) ?? false)
    || (c.subLabel?.toLowerCase().includes(needle) ?? false)
  );
}

const RAW_MAIN_SESSION_KEY_RE = /^deck_(.+)_brain$/;
const QUICK_COLLAB_IDENTITY_SCOPES = [SESSION_IDENTITY_SCOPES.SESSION] as const;

function cleanDisplaySegment(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw
    .normalize('NFC')
    .trim()
    .replace(/[:@]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

function formatMainDisplayLabel(
  sessionKey: string | null | undefined,
  sessionLabel?: string | null,
  projectName?: string | null,
): string {
  const cleanLabel = sessionLabel?.trim();
  if (cleanLabel && !isQuickCollabSubSessionKey(cleanLabel) && !RAW_MAIN_SESSION_KEY_RE.test(cleanLabel)) {
    return cleanLabel;
  }
  const cleanProject = projectName?.trim();
  if (cleanProject) return cleanProject;
  const cleanKey = sessionKey?.trim() ?? '';
  const match = !isQuickCollabSubSessionKey(cleanKey) ? RAW_MAIN_SESSION_KEY_RE.exec(cleanKey) : null;
  if (match?.[1]) return match[1];
  return cleanKey;
}

function formatDisplayDefaultName(input: {
  defaultName: string;
  serverName?: string | null;
  serverId?: string | null;
  sessionKey: string;
  parentSession?: string | null;
  sessionLabel?: string | null;
  projectName?: string | null;
}): string {
  const raw = input.defaultName;
  if (!raw) return raw;
  const serverPart = cleanDisplaySegment(input.serverName) || cleanDisplaySegment(input.serverId);
  const rawMainCandidates = [
    cleanDisplaySegment(input.sessionLabel),
    cleanDisplaySegment(input.parentSession),
    cleanDisplaySegment(input.sessionKey),
  ].filter((v) => Boolean(v) && !isQuickCollabSubSessionKey(v) && RAW_MAIN_SESSION_KEY_RE.test(v));
  const humanMain = cleanDisplaySegment(
    formatMainDisplayLabel(input.parentSession ?? input.sessionKey, input.sessionLabel, input.projectName),
  );

  if (serverPart && humanMain) {
    for (const rawMain of rawMainCandidates) {
      const exact = `${serverPart}:${rawMain}`;
      if (raw === exact) return `${serverPart}:${humanMain}`;
      if (raw.startsWith(`${exact}:`)) return `${serverPart}:${humanMain}${raw.slice(exact.length)}`;
    }
  }

  const parts = raw.split(':');
  if (parts.length >= 2) {
    const match = !isQuickCollabSubSessionKey(parts[1]!) ? RAW_MAIN_SESSION_KEY_RE.exec(parts[1]!) : null;
    if (match?.[1]) {
      const replacement = cleanDisplaySegment(input.projectName) || match[1];
      if (replacement) {
        parts[1] = replacement;
        return parts.join(':');
      }
    }
    if (
      serverPart
      && humanMain
      && parts.length === 2
      && parts[0] === serverPart
      && [...raw].length >= QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS
      && rawMainCandidates.some((rawMain) => rawMain.startsWith(parts[1]!))
    ) {
      return `${parts[0]!}:${humanMain}`;
    }
  }
  return raw;
}

function formatCandidateDisplayName(c: QuickCollabCandidateSession): string {
  return formatDisplayDefaultName({
    defaultName: c.defaultName,
    serverName: c.serverName,
    serverId: c.serverId,
    sessionKey: c.sessionKey,
    parentSession: c.parentSession,
    sessionLabel: c.sessionLabel,
    projectName: c.projectName,
  });
}

function formatAgentDefaultDisplayName(a: QuickCollabAgentDto): string {
  return formatDisplayDefaultName({
    defaultName: a.defaultName,
    serverName: a.serverName,
    serverId: a.targetServerId,
    sessionKey: a.targetSessionKey,
    parentSession: a.parentSession,
    sessionLabel: a.sessionLabel,
    projectName: a.projectName,
  });
}

function formatAgentDisplayAlias(a: QuickCollabAgentDto): string {
  if (a.customAlias?.trim()) return a.effectiveAlias;
  return formatDisplayDefaultName({
    defaultName: a.effectiveAlias || a.defaultName,
    serverName: a.serverName,
    serverId: a.targetServerId,
    sessionKey: a.targetSessionKey,
    parentSession: a.parentSession,
    sessionLabel: a.sessionLabel,
    projectName: a.projectName,
  });
}

function formatAgentSubtitle(a: QuickCollabAgentDto): string {
  if (a.targetKind === QUICK_COLLAB_TARGET_KINDS.SUB) {
    const parentDisplay = formatMainDisplayLabel(a.parentSession, a.sessionLabel, a.projectName);
    return [a.serverName, parentDisplay, a.subLabel?.trim() || a.targetSessionKey]
      .filter((part): part is string => Boolean(part))
      .join(' · ');
  }
  const mainDisplay = formatMainDisplayLabel(a.targetSessionKey, a.sessionLabel, a.projectName);
  return `${a.serverName} · ${mainDisplay}`;
}

export function QuickCollabAgentsModal({
  open,
  hostServerId,
  hostSessionKey,
  accountScope = null,
  accountUserId,
  relayOrigin = null,
  relayCacheScope = null,
  ws = null,
  agents,
  loading = false,
  onClose,
  onAdd,
  onUpdate,
  onRemove,
  onJump,
  onMention,
  onRefreshAgents,
}: QuickCollabAgentsModalProps) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const onRefreshAgentsRef = useRef(onRefreshAgents);
  onRefreshAgentsRef.current = onRefreshAgents;
  const [tab, setTab] = useState<AddTab>('sameServer');
  const [showSubSessions, setShowSubSessions] = useState(false);
  const [candidates, setCandidates] = useState<QuickCollabCandidatesResponse>({
    currentSubs: [],
    sameServer: [],
    remoteServers: [],
  });
  const [candLoading, setCandLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [aliasDraft, setAliasDraft] = useState<Record<string, string>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingAlias, setEditingAlias] = useState('');
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [identityAgent, setIdentityAgent] = useState<QuickCollabAgentDto | null>(null);

  const scopeKey = `${relayCacheScope ?? relayOrigin ?? ''}\0${accountScope ?? ''}\0${accountUserId ?? ''}\0${hostServerId}\0${hostSessionKey}`;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const candSeqRef = useRef(0);

  const loadCandidates = useCallback(async (opts?: { silent?: boolean }) => {
    if (!hostServerId || !hostSessionKey) return;
    const reqScope = scopeKey;
    const seq = ++candSeqRef.current;
    if (!opts?.silent) setCandLoading(true);
    setErrorMsg(null);
    try {
      const data = await listQuickCollabCandidates(hostServerId, hostSessionKey, {
        relayOrigin,
        ...(accountUserId !== undefined ? { accountUserId } : {}),
      });
      if (candSeqRef.current === seq && scopeKeyRef.current === reqScope) {
        setCandidates(data);
      }
    } catch (err) {
      if (candSeqRef.current === seq && scopeKeyRef.current === reqScope) {
        setErrorMsg(err instanceof Error ? err.message : tRef.current('quick_collab.error_generic'));
      }
    } finally {
      if (!opts?.silent && candSeqRef.current === seq && scopeKeyRef.current === reqScope) {
        setCandLoading(false);
      }
    }
  }, [hostServerId, hostSessionKey, relayOrigin, accountUserId, scopeKey]);

  useEffect(() => {
    if (!open) return;
    setShowSubSessions(false);
    setTab('sameServer');
    setSearch('');
    setEditingId(null);
    setIdentityAgent(null);
    setAliasDraft({});
    setCandidates({ currentSubs: [], sameServer: [], remoteServers: [] });
    setErrorMsg(null);
    void loadCandidates();
    void onRefreshAgentsRef.current?.();
  }, [open, loadCandidates]);

  useEffect(() => {
    if (!open || !identityAgent) return;
    if (!agents.some((a) => a.id === identityAgent.id)) {
      setIdentityAgent(null);
    }
  }, [agents, identityAgent, open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (identityAgent) {
          setIdentityAgent(null);
        } else {
          onClose();
        }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open, identityAgent, onClose]);

  const pinnedByKey = useMemo(
    () => new Map(agents.map((a) => [`${a.targetServerId}\0${a.targetSessionKey}`, a])),
    [agents],
  );

  const needle = search.trim().toLowerCase();

  const normalizedCandidates = useMemo(
    () => normalizeCandidatesResponse(candidates),
    [candidates],
  );

  const filteredCurrentSubs = useMemo(
    () => normalizedCandidates.currentSubs
      .filter((c) => candidateMatches(c, needle))
      .sort((a, b) => Number(b.online) - Number(a.online) || formatCandidateDisplayName(a).localeCompare(formatCandidateDisplayName(b))),
    [normalizedCandidates.currentSubs, needle],
  );

  const groupSessions = useCallback((
    list: QuickCollabCandidateSession[],
    keepAllOnServerMatch = false,
    includeSubs = showSubSessions,
  ) => {
    const allMains = list
      .filter((c) => getEffectiveCandidateKind(c) === QUICK_COLLAB_TARGET_KINDS.MAIN)
      .sort((a, b) => Number(b.online) - Number(a.online) || formatCandidateDisplayName(a).localeCompare(formatCandidateDisplayName(b)));
    const allSubsByParent = new Map<string, QuickCollabCandidateSession[]>();
    const allOrphanSubs: QuickCollabCandidateSession[] = [];
    const allMainKeys = new Set(allMains.map((m) => `${m.serverId}\0${m.sessionKey}`));
    if (includeSubs) {
      for (const c of list) {
        if (getEffectiveCandidateKind(c) !== QUICK_COLLAB_TARGET_KINDS.SUB) continue;
        const pKey = c.parentSession ? `${c.serverId}\0${c.parentSession}` : '';
        if (pKey && allMainKeys.has(pKey)) {
          const arr = allSubsByParent.get(pKey) ?? [];
          arr.push(c);
          allSubsByParent.set(pKey, arr);
        } else {
          allOrphanSubs.push(c);
        }
      }
    }
    const autoExpandedParents = new Set<string>();
    if (!needle) {
      return {
        mains: allMains,
        subsByParent: allSubsByParent,
        orphanSubs: allOrphanSubs,
        autoExpandedParents,
        autoExpandOrphans: false,
      };
    }
    const matchSub = keepAllOnServerMatch ? candidateMatchesWithoutServer : candidateMatches;
    const mains: QuickCollabCandidateSession[] = [];
    const subsByParent = new Map<string, QuickCollabCandidateSession[]>();
    for (const m of allMains) {
      const pKey = `${m.serverId}\0${m.sessionKey}`;
      const allSubs = allSubsByParent.get(pKey) ?? [];
      const matchingSubs = allSubs.filter((s) => matchSub(s, needle));
      if (matchingSubs.length > 0) {
        autoExpandedParents.add(pKey);
      }
      if (keepAllOnServerMatch) {
        mains.push(m);
        if (matchingSubs.length > 0) {
          subsByParent.set(pKey, matchingSubs);
        } else if (allSubs.length > 0) {
          subsByParent.set(pKey, allSubs);
        }
      } else if (candidateMatches(m, needle) || matchingSubs.length > 0) {
        mains.push(m);
        if (matchingSubs.length > 0) {
          subsByParent.set(pKey, matchingSubs);
        }
      }
    }
    const matchingOrphans = allOrphanSubs.filter((s) => matchSub(s, needle));
    const orphanSubs = matchingOrphans.length > 0
      ? matchingOrphans
      : (keepAllOnServerMatch ? allOrphanSubs : []);
    return {
      mains,
      subsByParent,
      orphanSubs,
      autoExpandedParents,
      autoExpandOrphans: matchingOrphans.length > 0,
    };
  }, [needle, showSubSessions]);

  const sameServerMainCount = useMemo(
    () => normalizedCandidates.sameServer.filter((c) => getEffectiveCandidateKind(c) === QUICK_COLLAB_TARGET_KINDS.MAIN).length,
    [normalizedCandidates.sameServer],
  );

  const sameServerGrouped = useMemo(
    () => groupSessions(normalizedCandidates.sameServer),
    [normalizedCandidates.sameServer, groupSessions],
  );

  const normalizedRemoteServerCount = useMemo(
    () => (showSubSessions
      ? normalizedCandidates.remoteServers.length
      : normalizedCandidates.remoteServers.filter((srv) =>
          srv.sessions.some((s) => getEffectiveCandidateKind(s) === QUICK_COLLAB_TARGET_KINDS.MAIN),
        ).length),
    [normalizedCandidates.remoteServers, showSubSessions],
  );

  const filteredRemoteServers = useMemo(() => (
    normalizedCandidates.remoteServers
      .map((srv) => {
        const serverMatches = Boolean(needle && (
          srv.serverName.toLowerCase().includes(needle)
          || srv.serverId.toLowerCase().includes(needle)
        ));
        return { srv, serverMatches, grouped: groupSessions(srv.sessions, serverMatches) };
      })
      .filter(({ grouped }) => grouped.mains.length > 0 || grouped.orphanSubs.length > 0)
      .sort((a, b) => Number(b.srv.online) - Number(a.srv.online) || a.srv.serverName.localeCompare(b.srv.serverName))
  ), [normalizedCandidates.remoteServers, groupSessions, needle]);

  const handleAdd = async (c: QuickCollabCandidateSession) => {
    const key = `${c.serverId}\0${c.sessionKey}`;
    setBusyKey(key);
    setErrorMsg(null);
    try {
      const aliasRaw = (aliasDraft[key] ?? '').trim();
      await onAdd({
        targetServerId: c.serverId,
        targetSessionKey: c.sessionKey,
        ...(aliasRaw ? { customAlias: aliasRaw } : {}),
      });
      setAliasDraft((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      void loadCandidates({ silent: true });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('quick_collab.error_generic'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveRename = async (agent: QuickCollabAgentDto) => {
    setBusyKey(agent.id);
    setErrorMsg(null);
    try {
      const trimmed = editingAlias.trim();
      await onUpdate(agent.id, { customAlias: trimmed || null });
      setEditingId(null);
      setEditingAlias('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('quick_collab.error_generic'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemove = async (agent: QuickCollabAgentDto) => {
    setBusyKey(agent.id);
    setErrorMsg(null);
    try {
      await onRemove(agent.id);
      void loadCandidates({ silent: true });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t('quick_collab.error_generic'));
    } finally {
      setBusyKey(null);
    }
  };

  const renderCandidateRow = (c: QuickCollabCandidateSession, nested = false) => {
    const key = `${c.serverId}\0${c.sessionKey}`;
    const pinnedAgent = pinnedByKey.get(key);
    const alreadyAdded = c.alreadyAdded || Boolean(pinnedAgent);
    const isBusy = busyKey === key;
    const displayName = formatCandidateDisplayName(c);
    const mentionAlias = sanitizeQuickCollabAlias(aliasDraft[key])
      ?? (pinnedAgent ? formatAgentDisplayAlias(pinnedAgent) : displayName);
    return (
      <div
        key={key}
        class={`quick-collab-candidate-row${nested ? ' is-nested' : ''}`}
        data-testid={`quick-collab-candidate-${c.serverId}-${c.sessionKey}`}
      >
        <span
          class={`quick-collab-dot${c.online ? ' is-online' : ''}`}
          title={c.online ? t('quick_collab.online') : t('quick_collab.offline')}
        />
        <div class="quick-collab-candidate-info">
          <div class="quick-collab-candidate-name">
            <span>{displayName}</span>
            <span class="quick-collab-kind-badge">
              {getEffectiveCandidateKind(c) === QUICK_COLLAB_TARGET_KINDS.SUB ? t('quick_collab.kind_sub') : t('quick_collab.kind_main')}
            </span>
            {!c.online && <span class="quick-collab-offline-tag">{t('quick_collab.offline')}</span>}
          </div>
          {c.agentType && <div class="quick-collab-candidate-sub">{c.agentType}</div>}
        </div>
        {!alreadyAdded && (
          <input
            type="text"
            class="quick-collab-alias-input"
            placeholder={displayName}
            aria-label={t('quick_collab.alias_placeholder')}
            value={aliasDraft[key] ?? ''}
            onInput={(e) => {
              const val = (e.target as HTMLInputElement).value;
              setAliasDraft((prev) => ({ ...prev, [key]: val }));
            }}
            disabled={isBusy}
          />
        )}
        <div class="quick-collab-candidate-actions">
          {onMention && (
            <button
              type="button"
              class="quick-collab-btn is-mention"
              disabled={isBusy}
              title={t('quick_collab.mention_title', { target: mentionAlias })}
              aria-label={t('quick_collab.mention_title', { target: mentionAlias })}
              data-testid={`quick-collab-mention-${c.serverId}-${c.sessionKey}`}
              onClick={() => {
                onMention({
                  targetServerId: c.serverId,
                  targetSessionKey: c.sessionKey,
                  effectiveAlias: mentionAlias,
                });
                onClose();
              }}
            >
              @
            </button>
          )}
          <button
            type="button"
            class={`quick-collab-btn${alreadyAdded ? ' is-added' : ' is-primary'}`}
            disabled={alreadyAdded || isBusy}
            data-testid={`quick-collab-add-${c.serverId}-${c.sessionKey}`}
            onClick={() => void handleAdd(c)}
          >
            {alreadyAdded ? t('quick_collab.added') : t('quick_collab.add')}
          </button>
        </div>
      </div>
    );
  };

  if (!open) return null;

  const modal = (
    <div
      class="quick-collab-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('quick_collab.modal_title')}
      data-testid="quick-collab-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div class="quick-collab-modal-card">
        <header class="quick-collab-modal-header">
          <div class="quick-collab-modal-title-wrap">
            <h2 class="quick-collab-modal-title">{t('quick_collab.modal_title')}</h2>
            <span class="quick-collab-modal-count">{agents.length}</span>
          </div>
          <button
            type="button"
            class="quick-collab-close-btn"
            aria-label={t('common.close')}
            onClick={onClose}
          >
            ✕
          </button>
        </header>

        {errorMsg && (
          <div class="quick-collab-error" role="alert">{errorMsg}</div>
        )}

        <div class="quick-collab-modal-body">
          {/* Pinned Members */}
          <section class="quick-collab-section">
            <h3 class="quick-collab-section-title">{t('quick_collab.pinned_section')}</h3>
            {loading && agents.length === 0 ? (
              <div class="quick-collab-empty">{t('common.loading')}</div>
            ) : agents.length === 0 ? (
              <div class="quick-collab-empty">{t('quick_collab.pinned_empty')}</div>
            ) : (
              <div class="quick-collab-pinned-list" data-testid="quick-collab-pinned-list">
                {agents.map((a) => {
                  const isEditing = editingId === a.id;
                  const isBusy = busyKey === a.id;
                  const displayAlias = formatAgentDisplayAlias(a);
                  const displayDefaultName = formatAgentDefaultDisplayName(a);
                  return (
                    <div key={a.id} class="quick-collab-pinned-row" data-testid={`quick-collab-pinned-${a.id}`}>
                      <span
                        class={`quick-collab-dot${a.online && !a.missing ? ' is-online' : ''}`}
                        title={a.missing ? t('quick_collab.target_missing') : (a.online ? t('quick_collab.online') : t('quick_collab.offline'))}
                      />
                      <div class="quick-collab-pinned-info">
                        {isEditing ? (
                          <div class="quick-collab-rename-row">
                            <input
                              type="text"
                              class="quick-collab-alias-input"
                              placeholder={displayDefaultName}
                              value={editingAlias}
                              data-testid={`quick-collab-rename-input-${a.id}`}
                              onInput={(e) => setEditingAlias((e.target as HTMLInputElement).value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleSaveRename(a);
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setEditingId(null);
                                }
                              }}
                              autoFocus
                            />
                            <button
                              type="button"
                              class="quick-collab-btn is-primary"
                              disabled={isBusy}
                              data-testid={`quick-collab-rename-save-${a.id}`}
                              onClick={() => void handleSaveRename(a)}
                            >
                              {t('common.save')}
                            </button>
                            <button
                              type="button"
                              class="quick-collab-btn"
                              disabled={isBusy}
                              onClick={() => setEditingId(null)}
                            >
                              {t('common.cancel')}
                            </button>
                          </div>
                        ) : (
                          <>
                            <button
                              type="button"
                              class="quick-collab-pinned-jump"
                              title={t('quick_collab.jump_title', { target: displayAlias })}
                              onClick={() => {
                                onJump?.({ serverId: a.targetServerId, sessionName: a.targetSessionKey, serverName: a.serverName, requireOnline: true });
                                onClose();
                              }}
                            >
                              <span class="quick-collab-pinned-alias">@{displayAlias}</span>
                              {a.missing && <span class="quick-collab-missing-tag">{t('quick_collab.target_missing')}</span>}
                            </button>
                            <div class="quick-collab-pinned-sub">{formatAgentSubtitle(a)}</div>
                          </>
                        )}
                      </div>
                      {!isEditing && (
                        <div class="quick-collab-pinned-actions">
                          {onMention && (
                            <button
                              type="button"
                              class="quick-collab-btn is-mention"
                              disabled={a.missing || isBusy}
                              title={t('quick_collab.mention_title', { target: displayAlias })}
                              aria-label={t('quick_collab.mention_title', { target: displayAlias })}
                              data-testid={`quick-collab-mention-pinned-${a.id}`}
                              onClick={() => {
                                onMention({
                                  targetServerId: a.targetServerId,
                                  targetSessionKey: a.targetSessionKey,
                                  effectiveAlias: displayAlias,
                                });
                                onClose();
                              }}
                            >
                              @
                            </button>
                          )}
                          <button
                            type="button"
                            class="quick-collab-btn"
                            disabled={a.missing || isBusy}
                            title={t('quick_collab.identity_title', { target: displayAlias })}
                            data-testid={`quick-collab-identity-btn-${a.id}`}
                            onClick={() => setIdentityAgent(a)}
                          >
                            {t('quick_collab.identity')}
                          </button>
                          <button
                            type="button"
                            class="quick-collab-btn"
                            disabled={isBusy}
                            data-testid={`quick-collab-rename-btn-${a.id}`}
                            onClick={() => {
                              setEditingId(a.id);
                              setEditingAlias(a.customAlias ?? '');
                            }}
                          >
                            {t('quick_collab.rename')}
                          </button>
                          <button
                            type="button"
                            class="quick-collab-btn is-danger"
                            disabled={isBusy}
                            data-testid={`quick-collab-remove-btn-${a.id}`}
                            onClick={() => void handleRemove(a)}
                          >
                            {t('quick_collab.remove')}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Add Agents */}
          <section class="quick-collab-section">
            <div class="quick-collab-section-head">
              <h3 class="quick-collab-section-title">{t('quick_collab.add_section')}</h3>
              <label class="quick-collab-sub-toggle">
                <input
                  type="checkbox"
                  data-testid="quick-collab-show-subs-toggle"
                  checked={showSubSessions}
                  onChange={(e) => {
                    const checked = (e.target as HTMLInputElement).checked;
                    setShowSubSessions(checked);
                    if (!checked && tab === 'currentSubs') {
                      setTab('sameServer');
                    }
                  }}
                />
                <span>{t('quick_collab.show_sub_sessions')}</span>
              </label>
            </div>
            <div class="quick-collab-tabs" role="tablist">
              {showSubSessions && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'currentSubs'}
                  data-testid="quick-collab-tab-currentSubs"
                  class={`quick-collab-tab${tab === 'currentSubs' ? ' is-active' : ''}`}
                  onClick={() => setTab('currentSubs')}
                >
                  {t('quick_collab.tab_current_subs')} ({normalizedCandidates.currentSubs.length})
                </button>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'sameServer'}
                data-testid="quick-collab-tab-sameServer"
                class={`quick-collab-tab${tab === 'sameServer' ? ' is-active' : ''}`}
                onClick={() => setTab('sameServer')}
              >
                {t('quick_collab.tab_same_server')} ({sameServerMainCount})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'remoteServers'}
                data-testid="quick-collab-tab-remoteServers"
                class={`quick-collab-tab${tab === 'remoteServers' ? ' is-active' : ''}`}
                onClick={() => setTab('remoteServers')}
              >
                {t('quick_collab.tab_remote_servers')} ({normalizedRemoteServerCount})
              </button>
            </div>
            <input
              type="search"
              class="quick-collab-search-input"
              placeholder={t('quick_collab.search_placeholder')}
              data-testid="quick-collab-search-input"
              value={search}
              onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
            />
            <div class="quick-collab-candidate-list">
              {candLoading ? (
                <div class="quick-collab-empty">{t('common.loading')}</div>
              ) : showSubSessions && tab === 'currentSubs' ? (
                filteredCurrentSubs.length === 0 ? (
                  <div class="quick-collab-empty">{t('quick_collab.candidates_empty')}</div>
                ) : (
                  filteredCurrentSubs.map((c) => renderCandidateRow(c))
                )
              ) : tab === 'sameServer' ? (
                sameServerGrouped.mains.length === 0 && sameServerGrouped.orphanSubs.length === 0 ? (
                  <div class="quick-collab-empty">{t('quick_collab.candidates_empty')}</div>
                ) : (
                  <>
                    {sameServerGrouped.mains.map((m) => {
                      const pKey = `${m.serverId}\0${m.sessionKey}`;
                      const subs = sameServerGrouped.subsByParent.get(pKey) ?? [];
                      const expanded = Boolean(expandedParents[pKey] || sameServerGrouped.autoExpandedParents.has(pKey));
                      return (
                        <div key={pKey} class="quick-collab-parent-group">
                          {renderCandidateRow(m)}
                          {subs.length > 0 && (
                            <button
                              type="button"
                              class="quick-collab-expand-btn"
                              data-testid={`quick-collab-expand-${m.serverId}-${m.sessionKey}`}
                              onClick={() => setExpandedParents((prev) => ({ ...prev, [pKey]: !prev[pKey] }))}
                            >
                              {expanded ? '▾' : '▸'} {t('quick_collab.sub_sessions_count', { count: subs.length })}
                            </button>
                          )}
                          {expanded && subs.map((s) => renderCandidateRow(s, true))}
                        </div>
                      );
                    })}
                    {sameServerGrouped.orphanSubs.length > 0 && (() => {
                      const orphanKey = '__orphans_same__';
                      const expanded = Boolean(expandedParents[orphanKey] || sameServerGrouped.autoExpandOrphans);
                      return (
                        <div key={orphanKey} class="quick-collab-parent-group" data-testid="quick-collab-orphan-group-same">
                          <button
                            type="button"
                            class="quick-collab-expand-btn is-orphan"
                            data-testid="quick-collab-orphan-toggle-same"
                            onClick={() => setExpandedParents((prev) => ({ ...prev, [orphanKey]: !prev[orphanKey] }))}
                          >
                            {expanded ? '▾' : '▸'} {t('quick_collab.other_sub_sessions_count', { count: sameServerGrouped.orphanSubs.length })}
                          </button>
                          {expanded && sameServerGrouped.orphanSubs.map((s) => renderCandidateRow(s, true))}
                        </div>
                      );
                    })()}
                  </>
                )
              ) : (
                filteredRemoteServers.length === 0 ? (
                  <div class="quick-collab-empty">{t('quick_collab.candidates_empty')}</div>
                ) : (
                  filteredRemoteServers.map(({ srv, grouped }) => (
                    <div key={srv.serverId} class="quick-collab-server-group">
                      <div class="quick-collab-server-header">
                        <span class={`quick-collab-dot${srv.online ? ' is-online' : ''}`} />
                        <span>{srv.serverName}</span>
                        {!srv.online && <span class="quick-collab-offline-tag">{t('quick_collab.offline')}</span>}
                      </div>
                      {grouped.mains.map((m) => {
                        const pKey = `${m.serverId}\0${m.sessionKey}`;
                        const subs = grouped.subsByParent.get(pKey) ?? [];
                        const expanded = Boolean(expandedParents[pKey] || grouped.autoExpandedParents.has(pKey));
                        return (
                          <div key={pKey} class="quick-collab-parent-group">
                            {renderCandidateRow(m)}
                            {subs.length > 0 && (
                              <button
                                type="button"
                                class="quick-collab-expand-btn"
                                data-testid={`quick-collab-expand-${m.serverId}-${m.sessionKey}`}
                                onClick={() => setExpandedParents((prev) => ({ ...prev, [pKey]: !prev[pKey] }))}
                              >
                                {expanded ? '▾' : '▸'} {t('quick_collab.sub_sessions_count', { count: subs.length })}
                              </button>
                            )}
                            {expanded && subs.map((s) => renderCandidateRow(s, true))}
                          </div>
                        );
                      })}
                      {grouped.orphanSubs.length > 0 && (() => {
                        const orphanKey = `__orphans_remote_${srv.serverId}`;
                        const expanded = Boolean(expandedParents[orphanKey] || grouped.autoExpandOrphans);
                        return (
                          <div key={orphanKey} class="quick-collab-parent-group" data-testid={`quick-collab-orphan-group-${srv.serverId}`}>
                            <button
                              type="button"
                              class="quick-collab-expand-btn is-orphan"
                              data-testid={`quick-collab-orphan-toggle-${srv.serverId}`}
                              onClick={() => setExpandedParents((prev) => ({ ...prev, [orphanKey]: !prev[orphanKey] }))}
                            >
                              {expanded ? '▾' : '▸'} {t('quick_collab.other_sub_sessions_count', { count: grouped.orphanSubs.length })}
                            </button>
                            {expanded && grouped.orphanSubs.map((s) => renderCandidateRow(s, true))}
                          </div>
                        );
                      })()}
                    </div>
                  ))
                )
              )}
            </div>
          </section>
        </div>
      </div>
      {identityAgent && (() => {
        const identityDisplayAlias = formatAgentDisplayAlias(identityAgent);
        return (
        <div
          class="quick-collab-modal-backdrop quick-collab-identity-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('quick_collab.identity_modal_title', { target: identityDisplayAlias })}
          data-testid="quick-collab-identity-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIdentityAgent(null);
          }}
        >
          <div class="quick-collab-modal-card quick-collab-identity-card">
            <header class="quick-collab-modal-header">
              <div class="quick-collab-modal-title-wrap quick-collab-identity-title-wrap">
                <h2 class="quick-collab-modal-title">
                  {t('quick_collab.identity_modal_title', { target: identityDisplayAlias })}
                </h2>
                <div class="quick-collab-identity-sub">{formatAgentSubtitle(identityAgent)}</div>
              </div>
              <button
                type="button"
                class="quick-collab-close-btn"
                aria-label={t('common.close')}
                data-testid="quick-collab-identity-close-btn"
                onClick={() => setIdentityAgent(null)}
              >
                ✕
              </button>
            </header>
            <div class="quick-collab-modal-body">
              <SessionIdentityTabs
                serverId={identityAgent.targetServerId}
                sessionName={identityAgent.targetSessionKey}
                projectKey={identityAgent.projectName ?? undefined}
                ws={identityAgent.targetServerId === hostServerId ? (ws ?? null) : null}
                accountUserId={accountUserId}
                scopes={QUICK_COLLAB_IDENTITY_SCOPES}
              />
            </div>
          </div>
        </div>
        );
      })()}
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
}
