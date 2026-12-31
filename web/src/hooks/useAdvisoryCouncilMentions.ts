/**
 * Fine-grained hook exposing the active main session's Advisory Council members
 * for the `@` mention picker, composer leading-mention routing, and defensive
 * filtering in QuickCollabAgentsModal.
 *
 * Uses the external `advisory-council-store` (zero App() root state, zero
 * localStorage writes, zero polling timers): fetches once per scope change and
 * refreshes on `advisory_council.config_updated` WebSocket frames.
 */
import { useEffect, useMemo } from 'preact/hooks';
import {
  ADVISORY_COUNCIL_WIRE_MSG,
  type AdvisoryCouncilConfig,
} from '@shared/advisory-council.js';
import {
  QUICK_COLLAB_TARGET_KINDS,
  sanitizeQuickCollabAlias,
  type QuickCollabMentionMember,
} from '@shared/quick-collab-agents.js';
import { fetchAdvisoryCouncilConfig } from '../api/advisory-council.js';
import {
  setAdvisoryCouncilConfig,
  useAdvisoryCouncilConfig,
} from '../stores/advisory-council-store.js';
import type { ServerMessage, WsClient } from '../ws-client.js';

export interface AdvisoryCouncilPickerMember extends QuickCollabMentionMember {
  slotId: string;
  roleKey: string;
  roleLabel: string;
  defaultName: string;
  agentType?: string;
  online: boolean;
  missing: boolean;
}

export interface SubSessionSummaryLike {
  sessionName: string;
  type?: string;
  label?: string | null;
  state?: string;
  parentSession?: string | null;
}

export function filterAdvisoryCouncilMembers(
  members: readonly AdvisoryCouncilPickerMember[],
  query: string,
): AdvisoryCouncilPickerMember[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...members];
  return members.filter((m) => (
    m.effectiveAlias.toLowerCase().includes(q)
    || m.roleLabel.toLowerCase().includes(q)
    || m.roleKey.toLowerCase().includes(q)
    || m.sessionKey.toLowerCase().includes(q)
  ));
}

export function useAdvisoryCouncilMentions(
  ws: WsClient | null | undefined,
  serverId: string | null | undefined,
  sessionName: string | null | undefined,
  subSessions: readonly SubSessionSummaryLike[] | undefined,
  options?: {
    enabled?: boolean;
    isMainSession?: boolean;
    relayOrigin?: string | null;
    accountUserId?: string | null;
  },
): {
  config: AdvisoryCouncilConfig | null;
  councilMembers: AdvisoryCouncilPickerMember[];
  councilSessionKeys: ReadonlySet<string>;
} {
  const enabled = options?.enabled !== false
    && options?.isMainSession !== false
    && Boolean(serverId?.trim())
    && Boolean(sessionName?.trim())
    && !options?.relayOrigin;
  const relayOrigin = options?.relayOrigin ?? null;
  const accountUserId = options?.accountUserId;

  const config = useAdvisoryCouncilConfig(enabled ? sessionName : null, {
    serverId: serverId ?? null,
    relayOrigin,
    accountUserId,
  });

  // One-shot hydrate per (serverId, sessionName) change — zero polling.
  useEffect(() => {
    if (!enabled || !serverId || !sessionName) return undefined;
    let cancelled = false;
    void fetchAdvisoryCouncilConfig(serverId, sessionName, relayOrigin)
      .then((res) => {
        if (cancelled || !res?.config) return;
        setAdvisoryCouncilConfig(sessionName, res.config, {
          serverId,
          relayOrigin,
          accountUserId,
        });
      })
      .catch(() => {
        // Leave existing cached store value unchanged on transient error.
      });
    return () => {
      cancelled = true;
    };
  }, [accountUserId, enabled, relayOrigin, serverId, sessionName]);

  // Live refresh on WS `advisory_council.config_updated` frames.
  useEffect(() => {
    if (!enabled || !ws || !serverId || !sessionName) return undefined;
    const unsub = ws.onMessage((msg: ServerMessage) => {
      const raw = msg as unknown as {
        type?: string;
        serverId?: string;
        sessionName?: string;
        config?: AdvisoryCouncilConfig;
      };
      if (raw.type !== ADVISORY_COUNCIL_WIRE_MSG.CONFIG_UPDATED) return;
      if (raw.sessionName !== sessionName) return;
      if (raw.serverId && raw.serverId !== serverId) return;
      if (raw.config) {
        setAdvisoryCouncilConfig(sessionName, raw.config, {
          serverId,
          relayOrigin,
          accountUserId,
        });
      }
    });
    return unsub;
  }, [accountUserId, enabled, relayOrigin, serverId, sessionName, ws]);

  const councilMembers = useMemo<AdvisoryCouncilPickerMember[]>(() => {
    if (!enabled || !serverId || !config || config.slots.length === 0) return [];
    const subByName = new Map<string, SubSessionSummaryLike>();
    for (const sub of subSessions ?? []) {
      subByName.set(sub.sessionName, sub);
    }
    const out: AdvisoryCouncilPickerMember[] = [];
    const seen = new Set<string>();
    for (const slot of config.slots) {
      const sessionKey = slot.sessionName?.trim();
      if (!sessionKey || seen.has(sessionKey)) continue;
      seen.add(sessionKey);
      const sub = subByName.get(sessionKey);
      const missing = subSessions !== undefined && subSessions.length > 0
        ? (!sub || sub.state === 'stopped')
        : false;
      if (missing) continue;
      const roleLabel = slot.roleLabel || slot.roleKey || sessionKey;
      const effectiveAlias = sanitizeQuickCollabAlias(roleLabel)
        ?? sanitizeQuickCollabAlias(sub?.label)
        ?? sessionKey;
      out.push({
        slotId: slot.slotId,
        roleKey: slot.roleKey,
        roleLabel,
        serverId,
        sessionKey,
        kind: QUICK_COLLAB_TARGET_KINDS.SUB,
        effectiveAlias,
        defaultName: effectiveAlias,
        agentType: sub?.type ?? slot.agentType,
        online: sub ? sub.state !== 'stopped' : true,
        missing: false,
      });
    }
    return out;
  }, [config, enabled, serverId, subSessions]);

  const councilSessionKeys = useMemo<ReadonlySet<string>>(() => {
    const keys = new Set<string>();
    if (!enabled || !serverId) return keys;
    if (config) {
      for (const slot of config.slots) {
        if (slot.sessionName?.trim()) {
          keys.add(`${serverId}\0${slot.sessionName.trim()}`);
        }
      }
    }
    return keys;
  }, [config, enabled, serverId]);

  return { config, councilMembers, councilSessionKeys };
}
