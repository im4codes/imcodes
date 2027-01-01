/**
 * Shared agent/session candidate normalization, legacy-worker filtering,
 * readable display formatting, search matching, and server/parent-sub grouping.
 * Reused by `QuickCollabAgentsModal` and Work Plan target pickers.
 */
import {
  QUICK_COLLAB_LIMITS,
  QUICK_COLLAB_TARGET_KINDS,
  isQuickCollabSubSessionKey,
  type QuickCollabAgentDto,
  type QuickCollabCandidateSession,
  type QuickCollabCandidatesResponse,
} from '@shared/quick-collab-agents.js';
import {
  decodeSanitizedProjectSlug,
  extractRawMainSessionProjectSlug,
  extractRawSubSessionId,
  formatReadableSessionDisplayName,
  isRawSessionNameToken,
} from '@shared/sanitize-project-name.js';
import { isWorkerSessionName } from '@shared/session-scope.js';
import type { WorkPlanSessionOption } from '../api/work-plans.js';
import { formatWorkReportOriginLabel } from './work-report-origin.js';

export function isLegacyWorkerSessionKey(sessionKey: string | null | undefined): boolean {
  const key = sessionKey?.trim() ?? '';
  if (!key) return false;
  return !isQuickCollabSubSessionKey(key) && isWorkerSessionName(key);
}

export function getEffectiveCandidateKind(c: QuickCollabCandidateSession): QuickCollabCandidateSession['kind'] {
  return isQuickCollabSubSessionKey(c.sessionKey)
    ? QUICK_COLLAB_TARGET_KINDS.SUB
    : c.kind;
}

export function pickPreferredCandidate(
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
  if (isLegacyWorkerSessionKey(candidate.sessionKey)) {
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

export function normalizeCandidatesResponse(response: QuickCollabCandidatesResponse): QuickCollabCandidatesResponse {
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

export function countNormalizedCandidates(response: QuickCollabCandidatesResponse): number {
  let total = response.currentSubs.length + response.sameServer.length;
  for (const srv of response.remoteServers) {
    total += srv.sessions.length;
  }
  return total;
}

export function cleanDisplaySegment(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw
    .normalize('NFC')
    .trim()
    .replace(/[:@]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function formatMainDisplayLabel(
  sessionKey: string | null | undefined,
  sessionLabel?: string | null,
  projectName?: string | null,
  subFallbackLabel?: string,
): string {
  return formatReadableSessionDisplayName({
    sessionName: sessionKey,
    label: sessionLabel,
    projectName,
    subFallbackLabel,
  });
}

export function formatDisplayDefaultName(input: {
  defaultName: string;
  serverName?: string | null;
  serverId?: string | null;
  sessionKey: string;
  parentSession?: string | null;
  sessionLabel?: string | null;
  subLabel?: string | null;
  projectName?: string | null;
  subFallbackLabel?: string | null;
}): string {
  const raw = input.defaultName;
  if (!raw) return raw;
  const serverPart = cleanDisplaySegment(input.serverName) || cleanDisplaySegment(input.serverId);
  const rawMainCandidates = [
    cleanDisplaySegment(input.sessionLabel),
    cleanDisplaySegment(input.parentSession),
    cleanDisplaySegment(input.sessionKey),
  ].filter((v) => Boolean(v) && !isQuickCollabSubSessionKey(v) && isRawSessionNameToken(v));
  const humanMain = cleanDisplaySegment(
    formatMainDisplayLabel(input.parentSession ?? input.sessionKey, input.sessionLabel, input.projectName),
  );

  let result = raw;
  if (serverPart && humanMain) {
    let matchedPrefix = false;
    for (const rawMain of rawMainCandidates) {
      const exact = `${serverPart}:${rawMain}`;
      if (raw === exact) {
        result = `${serverPart}:${humanMain}`;
        matchedPrefix = true;
        break;
      }
      if (raw.startsWith(`${exact}:`)) {
        result = `${serverPart}:${humanMain}${raw.slice(exact.length)}`;
        matchedPrefix = true;
        break;
      }
    }
    if (!matchedPrefix) {
      const parts = raw.split(':');
      if (parts.length >= 2) {
        const rawSlug = !isQuickCollabSubSessionKey(parts[1]!) ? extractRawMainSessionProjectSlug(parts[1]!) : null;
        if (rawSlug) {
          const decodedProject = input.projectName && input.projectName.trim() !== 'unknown-project'
            ? decodeSanitizedProjectSlug(input.projectName)
            : '';
          const replacement = cleanDisplaySegment(decodedProject || decodeSanitizedProjectSlug(rawSlug)) || rawSlug;
          if (replacement) {
            parts[1] = replacement;
            result = parts.join(':');
          }
        } else if (
          parts.length === 2
          && parts[0] === serverPart
          && [...raw].length >= QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS
          && rawMainCandidates.some((rawMain) => rawMain.startsWith(parts[1]!))
        ) {
          result = `${parts[0]!}:${humanMain}`;
        }
      }
    }
  } else {
    const parts = raw.split(':');
    if (parts.length >= 2) {
      const rawSlug = !isQuickCollabSubSessionKey(parts[1]!) ? extractRawMainSessionProjectSlug(parts[1]!) : null;
      if (rawSlug) {
        const decodedProject = input.projectName && input.projectName.trim() !== 'unknown-project'
          ? decodeSanitizedProjectSlug(input.projectName)
          : '';
        const replacement = cleanDisplaySegment(decodedProject || decodeSanitizedProjectSlug(rawSlug)) || rawSlug;
        if (replacement) {
          parts[1] = replacement;
          result = parts.join(':');
        }
      }
    }
  }

  const outParts = result.split(':');
  if (outParts.some((seg) => isQuickCollabSubSessionKey(seg))) {
    const fallbackSubSeg = cleanDisplaySegment(input.subFallbackLabel || 'Sub-session') || 'Sub-session';
    const cleanSubLabelSeg = cleanDisplaySegment(
      input.subLabel && !isQuickCollabSubSessionKey(input.subLabel) ? input.subLabel : null,
    );
    const cleanedParts: string[] = [];
    for (let i = 0; i < outParts.length; i += 1) {
      const seg = outParts[i]!;
      if (!isQuickCollabSubSessionKey(seg)) {
        cleanedParts.push(seg);
        continue;
      }
      const nextSeg = outParts[i + 1];
      const hasCleanTrailingLabel = Boolean(
        nextSeg
        && !isQuickCollabSubSessionKey(nextSeg)
        && !isRawSessionNameToken(nextSeg)
        && (!cleanSubLabelSeg || nextSeg.toLowerCase() === cleanSubLabelSeg.toLowerCase()),
      );
      if (hasCleanTrailingLabel) {
        continue;
      }
      const replacement = cleanSubLabelSeg || fallbackSubSeg;
      const alreadyPresent = outParts.some(
        (other, idx) => idx !== i && !isQuickCollabSubSessionKey(other) && other.toLowerCase() === replacement.toLowerCase(),
      );
      if (!alreadyPresent) {
        cleanedParts.push(replacement);
      }
    }
    const joined = cleanedParts.filter(Boolean).join(':');
    return joined || fallbackSubSeg;
  }

  return result;
}

export function formatCandidateDisplayName(
  c: QuickCollabCandidateSession,
  subFallbackLabel = 'Sub-session',
): string {
  const formatted = formatDisplayDefaultName({
    defaultName: c.defaultName,
    serverName: c.serverName,
    serverId: c.serverId,
    sessionKey: c.sessionKey,
    parentSession: c.parentSession,
    sessionLabel: c.sessionLabel,
    subLabel: c.subLabel,
    projectName: c.projectName,
    subFallbackLabel,
  });
  if (getEffectiveCandidateKind(c) === QUICK_COLLAB_TARGET_KINDS.SUB) {
    const serverPart = cleanDisplaySegment(c.serverName) || cleanDisplaySegment(c.serverId);
    const fallbackSeg = cleanDisplaySegment(subFallbackLabel) || 'Sub-session';
    if (!formatted) return serverPart ? `${serverPart}:${fallbackSeg}` : fallbackSeg;
    if (serverPart && formatted === serverPart) return `${serverPart}:${fallbackSeg}`;
  }
  return formatted;
}

export function formatAgentDefaultDisplayName(a: QuickCollabAgentDto): string {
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

export function formatAgentServerDisplay(
  serverName: string | null | undefined,
  serverId: string | null | undefined,
): string {
  const cleanName = serverName?.trim() ?? '';
  const cleanId = serverId?.trim() ?? '';
  if (!cleanName || (cleanId && cleanName === cleanId)) return '';
  return cleanName;
}

export function formatAgentDisplayAlias(a: QuickCollabAgentDto, subFallbackLabel?: string): string {
  if (a.customAlias?.trim() && !isRawSessionNameToken(a.effectiveAlias)) return a.effectiveAlias;
  if (a.isSubordinateOrgUnit && a.orgUnitName?.trim() && a.effectiveAlias?.trim() && !isRawSessionNameToken(a.effectiveAlias)) {
    return a.effectiveAlias;
  }
  const formatted = formatDisplayDefaultName({
    defaultName: a.effectiveAlias || a.defaultName,
    serverName: formatAgentServerDisplay(a.serverName, a.targetServerId) || null,
    serverId: a.targetServerId,
    sessionKey: a.targetSessionKey,
    parentSession: a.parentSession,
    sessionLabel: a.sessionLabel,
    subLabel: a.subLabel,
    projectName: a.projectName,
    subFallbackLabel,
  });
  return formatReadableSessionDisplayName({
    sessionName: a.targetSessionKey,
    label: formatted,
    projectName: a.projectName,
    serverId: a.targetServerId,
    subFallbackLabel,
  }) || subFallbackLabel?.trim() || formatted;
}

export function formatAgentSubtitle(a: QuickCollabAgentDto, subFallbackLabel?: string): string {
  const serverDisplay = formatAgentServerDisplay(a.serverName, a.targetServerId);
  if (a.targetKind === QUICK_COLLAB_TARGET_KINDS.SUB) {
    const parentDisplay = formatMainDisplayLabel(a.parentSession, a.sessionLabel, a.projectName);
    const rawSubLabel = a.subLabel?.trim() ?? '';
    const subId = extractRawSubSessionId(a.targetSessionKey);
    const safeSubLabel = rawSubLabel && !isRawSessionNameToken(rawSubLabel) && (!subId || rawSubLabel !== subId)
      ? rawSubLabel
      : '';
    const subDisplay = safeSubLabel || subFallbackLabel?.trim() || '';
    return [serverDisplay, parentDisplay, subDisplay]
      .filter((part): part is string => Boolean(part))
      .join(' · ');
  }
  const mainDisplay = formatMainDisplayLabel(a.targetSessionKey, a.sessionLabel, a.projectName);
  return [serverDisplay, mainDisplay]
    .filter((part): part is string => Boolean(part))
    .join(' · ');
}

export function candidateMatches(c: QuickCollabCandidateSession, needle: string): boolean {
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

export function candidateMatchesWithoutServer(c: QuickCollabCandidateSession, needle: string): boolean {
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

export interface GroupedCandidateSessions {
  mains: QuickCollabCandidateSession[];
  subsByParent: Map<string, QuickCollabCandidateSession[]>;
  orphanSubs: QuickCollabCandidateSession[];
  autoExpandedParents: Set<string>;
  autoExpandOrphans: boolean;
}

export function groupCandidateSessions(
  list: QuickCollabCandidateSession[],
  options: {
    needle: string;
    keepAllOnServerMatch?: boolean;
    includeSubs: boolean;
  },
): GroupedCandidateSessions {
  const { needle, keepAllOnServerMatch = false, includeSubs } = options;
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
}

/**
 * Convert `WorkPlanSessionOption[]` into a normalized `QuickCollabCandidatesResponse`
 * so single-select pickers share the exact same grouping, search, and worker filtering.
 */
export function workPlanSessionOptionsToCandidates(
  options: readonly WorkPlanSessionOption[],
  hostServerId?: string | null,
  hostSessionKey?: string | null,
): QuickCollabCandidatesResponse {
  const cleanHostServer = hostServerId?.trim() || '';
  const cleanHostSession = hostSessionKey?.trim() || '';
  const currentSubs: QuickCollabCandidateSession[] = [];
  const sameServer: QuickCollabCandidateSession[] = [];
  const remoteByServer = new Map<string, { serverId: string; serverName: string; online: boolean; sessions: QuickCollabCandidateSession[] }>();

  for (const opt of options) {
    if (!opt?.serverId || !opt?.sessionName) continue;
    if (isLegacyWorkerSessionKey(opt.sessionName)) continue;

    const isSub = isQuickCollabSubSessionKey(opt.sessionName);
    const serverName = opt.serverName?.trim() || opt.serverId;
    const mainLabel = formatMainDisplayLabel(opt.sessionName, opt.sessionLabel, opt.projectName);
    const cleanOptSessionLabel = opt.sessionLabel && !isQuickCollabSubSessionKey(opt.sessionLabel)
      ? opt.sessionLabel.trim()
      : null;
    const subLabel = isSub ? cleanOptSessionLabel : null;
    const serverPart = cleanDisplaySegment(serverName) || cleanDisplaySegment(opt.serverId);
    const sessionPart = isSub
      ? cleanDisplaySegment(subLabel || opt.projectName || '')
      : (cleanDisplaySegment(mainLabel) || cleanDisplaySegment(opt.sessionName));
    const defaultName = [serverPart, sessionPart].filter(Boolean).join(':');
    const candidate: QuickCollabCandidateSession = {
      serverId: opt.serverId,
      serverName,
      sessionKey: opt.sessionName,
      sessionId: null,
      kind: isSub ? QUICK_COLLAB_TARGET_KINDS.SUB : QUICK_COLLAB_TARGET_KINDS.MAIN,
      defaultName,
      online: opt.online === true,
      alreadyAdded: false,
      projectName: opt.projectName ?? null,
      sessionLabel: isSub ? cleanOptSessionLabel : (opt.sessionLabel ?? (mainLabel || null)),
      subLabel,
      parentSession: null,
      state: null,
      agentType: null,
    };

    if (cleanHostServer && opt.serverId === cleanHostServer) {
      if (isSub && cleanHostSession && candidate.parentSession === cleanHostSession) {
        currentSubs.push(candidate);
      } else {
        sameServer.push(candidate);
      }
    } else {
      let group = remoteByServer.get(opt.serverId);
      if (!group) {
        group = { serverId: opt.serverId, serverName, online: opt.online === true, sessions: [] };
        remoteByServer.set(opt.serverId, group);
      } else if (opt.online === true) {
        group.online = true;
      }
      group.sessions.push(candidate);
    }
  }

  return normalizeCandidatesResponse({
    currentSubs,
    sameServer,
    remoteServers: [...remoteByServer.values()],
  });
}

/**
 * Merge authoritative API candidates with local fallback session options.
 * API entries always come first and keep their authoritative fields (including `online: false`);
 * fallback entries are appended only when `(serverId, sessionKey)` is absent from the API response
 * (e.g., the current host session, which Quick-Collab `/candidates` intentionally omits).
 */
export function mergeApiAndFallbackCandidates(
  apiResponse: QuickCollabCandidatesResponse | null | undefined,
  fallbackOptions: readonly WorkPlanSessionOption[],
  hostServerId?: string | null,
  hostSessionKey?: string | null,
): QuickCollabCandidatesResponse {
  const fallbackNorm = workPlanSessionOptionsToCandidates(fallbackOptions, hostServerId, hostSessionKey);
  if (!apiResponse) return fallbackNorm;

  const apiNorm = normalizeCandidatesResponse(apiResponse);
  const seenApiKeys = new Set<string>();
  const register = (c: QuickCollabCandidateSession) => {
    seenApiKeys.add(`${c.serverId}\0${c.sessionKey}`);
  };
  apiNorm.currentSubs.forEach(register);
  apiNorm.sameServer.forEach(register);
  apiNorm.remoteServers.forEach((srv) => srv.sessions.forEach(register));

  const currentSubs = [...apiNorm.currentSubs];
  const sameServer = [...apiNorm.sameServer];
  const remoteServers = apiNorm.remoteServers.map((srv) => ({
    ...srv,
    sessions: [...srv.sessions],
  }));
  const remoteById = new Map(remoteServers.map((srv) => [srv.serverId, srv]));

  for (const c of fallbackNorm.currentSubs) {
    if (!seenApiKeys.has(`${c.serverId}\0${c.sessionKey}`)) {
      seenApiKeys.add(`${c.serverId}\0${c.sessionKey}`);
      currentSubs.push(c);
    }
  }
  for (const c of fallbackNorm.sameServer) {
    if (!seenApiKeys.has(`${c.serverId}\0${c.sessionKey}`)) {
      seenApiKeys.add(`${c.serverId}\0${c.sessionKey}`);
      sameServer.push(c);
    }
  }
  for (const srv of fallbackNorm.remoteServers) {
    const missing = srv.sessions.filter((c) => !seenApiKeys.has(`${c.serverId}\0${c.sessionKey}`));
    if (missing.length === 0) continue;
    for (const c of missing) {
      seenApiKeys.add(`${c.serverId}\0${c.sessionKey}`);
    }
    const existingGroup = remoteById.get(srv.serverId);
    if (existingGroup) {
      existingGroup.sessions.push(...missing);
    } else {
      const nextGroup = {
        serverId: srv.serverId,
        serverName: srv.serverName,
        online: missing.some((c) => c.online),
        sessions: missing,
      };
      remoteById.set(srv.serverId, nextGroup);
      remoteServers.push(nextGroup);
    }
  }

  return { currentSubs, sameServer, remoteServers };
}

/**
 * Build a tri-state online status lookup (`true` online, `false` offline, `null` unknown).
 * API candidate entries always win unconditionally over local fallback entries.
 */
export function buildCandidateOnlineMap(
  apiResponse: QuickCollabCandidatesResponse | null | undefined,
  fallbackOptions: readonly WorkPlanSessionOption[],
): Map<string, boolean | null> {
  const map = new Map<string, boolean | null>();
  for (const opt of fallbackOptions) {
    if (!opt?.serverId || !opt?.sessionName) continue;
    map.set(
      `${opt.serverId}\0${opt.sessionName}`,
      typeof opt.online === 'boolean' ? opt.online : null,
    );
  }
  if (apiResponse) {
    const normApi = normalizeCandidatesResponse(apiResponse);
    const apply = (c: QuickCollabCandidateSession) => {
      map.set(`${c.serverId}\0${c.sessionKey}`, Boolean(c.online));
    };
    normApi.currentSubs.forEach(apply);
    normApi.sameServer.forEach(apply);
    normApi.remoteServers.forEach((srv) => srv.sessions.forEach(apply));
  }
  return map;
}

/**
 * Format a selected Work Plan session target for compact display (trigger / badge)
 * without leaking raw `deck_*` or `deck_sub_*` keys.
 */
export function formatWorkPlanTargetReadable(
  opt: Pick<WorkPlanSessionOption, 'serverId' | 'serverName' | 'sessionName' | 'sessionLabel' | 'projectName'>,
  subFallbackLabel = 'Sub-session',
): string {
  const sanitizedSessionLabel = opt.sessionLabel && opt.sessionLabel.includes('deck_sub_')
    ? formatDisplayDefaultName({
        defaultName: opt.sessionLabel,
        serverName: opt.serverName,
        serverId: opt.serverId,
        sessionKey: opt.sessionName,
        sessionLabel: null,
        projectName: opt.projectName,
        subFallbackLabel,
      })
    : opt.sessionLabel;
  const origin = formatWorkReportOriginLabel({
    serverName: opt.serverName || opt.serverId,
    projectName: opt.projectName,
    sessionLabel: sanitizedSessionLabel,
    sessionName: opt.sessionName,
  });
  if (origin && !(isQuickCollabSubSessionKey(opt.sessionName) && origin === (opt.serverName || opt.serverId))) {
    return origin;
  }
  const server = (opt.serverName || opt.serverId || '').trim();
  if (isQuickCollabSubSessionKey(opt.sessionName)) {
    return [subFallbackLabel, server].filter(Boolean).join(' · ');
  }
  return origin || server;
}
