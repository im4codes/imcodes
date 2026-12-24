/**
 * P2pConfigPanel — modal settings panel for P2P config mode.
 * Lets the user configure per-session participation and modes, plus round count.
 */
import { useState, useEffect, useMemo, useRef } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { usePref } from '../hooks/usePref.js';
import { useExecutionRouting } from '../hooks/useExecutionRouting.js';
import { buildExecutionTemplateLabel } from '../execution-template-label.js';
import { p2pSessionConfigLegacyPrefKeys, p2pSessionConfigPrefKey } from '../constants/prefs.js';
import { parseP2pSavedConfig, serializeP2pSavedConfig } from '../preferences/p2p-config-pref.js';
import { P2pComboManager } from './P2pComboManager.js';
import { useP2pCustomCombos } from './p2p-combos.js';
import {
  isP2pMemberEligibleSession,
  sanitizeP2pSavedConfig,
  sanitizeP2pSessionConfig,
  type P2pSavedConfig,
  type P2pSessionConfig,
} from '@shared/p2p-modes.js';
import { MAX_P2P_PARTICIPANTS } from '@shared/p2p-config-events.js';
import { EXECUTION_CLONE_KIND } from '@shared/execution-clone.js';
import { resolveEffectiveSessionModel } from '@shared/session-model.js';

function formatParticipantModelLabel(session: {
  activeModel?: string | null;
  requestedModel?: string | null;
  modelDisplay?: string | null;
  qwenModel?: string | null;
  ccPreset?: string | null;
  ccPresetId?: string | null;
  effort?: string | null;
}): string | null {
  const model = resolveEffectiveSessionModel(session, session.ccPreset, session.ccPresetId);
  if (!model) return null;
  const effort = session.effort?.trim();
  if (!effort || effort.toLowerCase() === 'auto') {
    return model;
  }
  const lowerModel = model.toLowerCase();
  const lowerEffort = effort.toLowerCase();
  if (lowerModel.endsWith(`-${lowerEffort}`) || lowerModel.endsWith(`(${lowerEffort})`)) {
    return model;
  }
  return `${model} · ${effort}`;
}

interface SessionRow {
  name: string;
  agentType: string;
  state: string;
  project?: string | null;
  role?: string | null;
  label?: string | null;
  ccPreset?: string | null;
  qwenModel?: string | null;
  requestedModel?: string | null;
  activeModel?: string | null;
  modelDisplay?: string | null;
  effort?: string | null;
  /** DAEMON-AUTHORITATIVE execution-template eligibility (optional; absent on
   *  legacy daemons). When present it overrides client-side recomputation. */
  executionTemplateEligible?: boolean;
  executionTemplateIneligibleReason?: string;
}

interface SubSessionRow {
  sessionName: string;
  type: string;
  label?: string | null;
  parentSession?: string | null;
  state: string;
  ccPresetId?: string | null;
  requestedModel?: string | null;
  activeModel?: string | null;
  modelDisplay?: string | null;
  qwenModel?: string | null;
  effort?: string | null;
  executionCloneKind?: string | null;
  parentRunId?: string | null;
  /** DAEMON-AUTHORITATIVE execution-template eligibility (optional). */
  executionTemplateEligible?: boolean;
  executionTemplateIneligibleReason?: string;
}

/** Daemon capability snapshot view used by the panel to gate advanced launch.
 *  Mirrors the structure of `DaemonCapabilitySnapshot` in `web/src/ws-client.ts`,
 *  but is declared here so the component does not depend on the WS client at
 *  type level (tests can pass a plain object). */
export interface P2pConfigPanelCapabilitySnapshot {
  daemonId: string;
  capabilities: string[];
  helloEpoch: number;
  sentAt: number;
  observedAt: number;
}

export interface P2pConfigPanelCapabilitySource {
  /** Read the most recent daemon.hello snapshot, or null if none seen. */
  getSnapshot(): P2pConfigPanelCapabilitySnapshot | null;
  /** Subscribe to snapshot changes; returns an unsubscribe function. */
  subscribe(listener: () => void): () => void;
  /**
   * Audit fix (7c2570e9 follow-up to e940d73f-a8e / N4) — single source
   * of truth for "is the daemon capability state currently stale?".
   *
   * The panel previously computed staleness inline via
   * `Date.now() - capabilitySnapshot.observedAt > TTL`. That broke the
   * N4 fix because `observedAt` is set only on `daemon.hello`, which
   * fires once at WS connect and on capability change — never on
   * routine heartbeats. Long-lived browser pages tripped TTL forever.
   *
   * The WsClient implementation now keys staleness on a separate
   * `daemonLastSeenAt` clock that is bumped by every daemon-originated
   * message (whitelisted in `DAEMON_ORIGIN_MESSAGE_TYPES`). Routing
   * panel staleness through this method ensures the panel and the WS
   * client agree.
   *
   * Optional for backwards compatibility with tests that pass a plain
   * object source — the panel falls back to the inline observedAt
   * check when this method is absent.
   */
  isStale?(now?: number): boolean;
}

interface Props {
  sessions: SessionRow[];
  subSessions: SubSessionRow[];
  /** Active main session name — only show sessions scoped to this one by default */
  activeSession?: string | null;
  /** Active server ID — P2P participant names are server-local, so saved config must be too. */
  serverId?: string | null;
  initialTab?: 'participants' | 'combos' | 'execution';
  onClose: () => void;
  onSave: (config: P2pSavedConfig) => void;
  onPersistDaemonConfig?: (scopeSession: string, config: P2pSavedConfig) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  /** Optional source of daemon capability snapshots (from WsClient). When
   *  omitted, the panel treats capability state as stale and disables advanced
   *  launch — that is the safe default until the caller wires up a source. */
  daemonCapabilitySource?: P2pConfigPanelCapabilitySource | null;
}

const EXCLUDED_TYPES = new Set(['shell', 'script']);
const SESSION_MODES = ['audit', 'review', 'plan', 'brainstorm', 'discuss', 'skip'] as const;
const ROUND_OPTIONS = [1, 2, 3, 5] as const;
const DEFAULT_P2P_ROUNDS = 1;
type AgentFlavorFilter = 'sdk' | 'cli';

function isExecutionCloneCandidate(sub: Pick<SubSessionRow, 'executionCloneKind' | 'parentRunId'>): boolean {
  return sub.executionCloneKind === EXECUTION_CLONE_KIND || typeof sub.parentRunId === 'string';
}

function formatExecutionTemplateLabel(sub: SubSessionRow): string {
  return buildExecutionTemplateLabel({
    shortName: sub.label || sub.sessionName.split('_').pop() || sub.sessionName,
    agentType: sub.type,
    ccPreset: sub.ccPresetId,
    qwenModel: sub.qwenModel,
    requestedModel: sub.requestedModel,
    activeModel: sub.activeModel,
    modelDisplay: sub.modelDisplay,
  });
}

function getAgentFlavor(agentType: string): AgentFlavorFilter {
  if (agentType === 'claude-code' || agentType === 'codex' || agentType === 'opencode') return 'cli';
  return 'sdk';
}

const headerStyle: Record<string, string | number> = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  padding: '16px 20px 12px',
  borderBottom: '1px solid var(--light-border, #334155)',
};

const titleStyle: Record<string, string | number> = {
  margin: 0,
  fontSize: 15,
  fontWeight: 600,
  color: 'var(--light-text, #f1f5f9)',
};

const closeBtnStyle: Record<string, string | number> = {
  background: 'none',
  border: 'none',
  color: 'var(--light-text-muted, #64748b)',
  fontSize: 20,
  cursor: 'pointer',
  lineHeight: 1,
  padding: 0,
};

const bodyStyle: Record<string, string | number> = {
  flex: 1,
  minHeight: 0,
  overflowY: 'auto',
  padding: '12px 20px',
};

const tabsStyle: Record<string, string | number> = {
  display: 'flex',
  gap: 8,
  padding: '0 20px 12px',
  borderBottom: '1px solid var(--light-border, rgba(255, 255, 255, 0.09))',
};

const tabStyle = (active: boolean): Record<string, string | number> => ({
  padding: '6px 12px',
  borderRadius: 999,
  border: `1px solid ${active ? 'rgba(56, 189, 248, 0.55)' : 'var(--light-border, rgba(255, 255, 255, 0.14))'}`,
  background: active ? 'var(--light-bg-active, rgba(56, 189, 248, 0.18))' : 'var(--light-bg-subtle, rgba(255, 255, 255, 0.05))',
  color: active ? 'var(--light-info, #f8fafc)' : 'var(--light-text-muted, #94a3b8)',
  fontSize: 12,
  fontWeight: active ? 600 : 500,
  cursor: 'pointer',
});

const rowStyle: Record<string, string | number> = {
  display: 'grid',
  gridTemplateColumns: '18px minmax(0, 1fr) minmax(110px, auto)',
  alignItems: 'center',
  gap: 8,
  padding: '10px 12px',
  borderRadius: 6,
  background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.04))',
  border: '1px solid var(--light-border, rgba(255, 255, 255, 0.12))',
  minWidth: 0,
};

const checkboxStyle: Record<string, string | number> = {
  accentColor: '#3b82f6',
  width: 15,
  height: 15,
  cursor: 'pointer',
  flexShrink: 0,
};


const badgeStyle: Record<string, string | number> = {
  fontSize: 10,
  padding: '1px 6px',
  borderRadius: 4,
  background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.09))',
  color: 'var(--light-text-secondary, #cbd5e1)',
  flexShrink: 0,
};

const selectStyle: Record<string, string | number> = {
  background: 'var(--light-bg, #080b10)',
  border: '1px solid var(--light-border, rgba(255, 255, 255, 0.14))',
  borderRadius: 5,
  color: 'var(--light-text, #e2e8f0)',
  fontSize: 12,
  padding: '3px 6px',
  cursor: 'pointer',
  flexShrink: 0,
};

const sectionLabelStyle: Record<string, string | number> = {
  fontSize: 11,
  fontWeight: 600,
  color: 'var(--light-text-muted, #64748b)',
  textTransform: 'uppercase',
  letterSpacing: '0.05em',
  marginTop: 14,
  marginBottom: 6,
};

const agentGridStyle = (mobile: boolean): Record<string, string | number> => ({
  display: 'grid',
  gridTemplateColumns: mobile ? '1fr' : 'repeat(2, minmax(0, 1fr))',
  gap: 10,
});

const sectionCardStyle: Record<string, string | number> = {
  background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.04))',
  border: '1px solid var(--light-border, rgba(255, 255, 255, 0.10))',
  borderRadius: 10,
  padding: 14,
};

const roundsBtnStyle = (active: boolean): Record<string, string | number> => ({
  padding: '4px 12px',
  borderRadius: 6,
  border: `1px solid ${active ? 'rgba(56, 189, 248, 0.55)' : 'var(--light-border, rgba(255, 255, 255, 0.14))'}`,
  background: active ? 'var(--light-bg-active, rgba(56, 189, 248, 0.18))' : 'var(--light-bg-subtle, rgba(255, 255, 255, 0.06))',
  color: active ? 'var(--light-info, #f8fafc)' : 'var(--light-text, #e2e8f0)',
  fontSize: 13,
  fontWeight: active ? 600 : 400,
  cursor: 'pointer',
});

const footerStyle: Record<string, string | number> = {
  display: 'flex',
  justifyContent: 'flex-end',
  gap: 8,
  padding: '12px 20px',
  borderTop: '1px solid var(--light-border, #334155)',
};

const btnSecondaryStyle: Record<string, string | number> = {
  padding: '6px 16px',
  borderRadius: 6,
  border: '1px solid var(--light-border, #475569)',
  background: 'none',
  color: 'var(--light-text-muted, #94a3b8)',
  fontSize: 13,
  cursor: 'pointer',
};

const btnPrimaryStyle: Record<string, string | number> = {
  padding: '6px 16px',
  borderRadius: 6,
  border: '1px solid #3b82f6',
  background: '#3b82f6',
  color: '#fff',
  fontSize: 13,
  fontWeight: 600,
  cursor: 'pointer',
};

export function P2pConfigPanel({
  sessions,
  subSessions,
  activeSession,
  serverId,
  initialTab = 'participants',
  onClose,
  onSave,
  onPersistDaemonConfig,
  daemonCapabilitySource: _daemonCapabilitySource,
}: Props) {
  const { t } = useTranslation();
  const [agentFlavorFilter, setAgentFlavorFilter] = useState<AgentFlavorFilter>('sdk');
  const [activeTab, setActiveTab] = useState<'participants' | 'combos' | 'execution'>(initialTab);
  const { customCombos, saveCustomCombos } = useP2pCustomCombos();
  const [isMobile, setIsMobile] = useState(() => typeof window !== 'undefined' && window.innerWidth < 768);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  // Build combined eligible session list (exclude shell/script).
  // If activeSession is a sub-session, resolve its parent for scope filtering.
  const scopeSession = (() => {
    if (!activeSession) return null;
    if (activeSession.startsWith('deck_sub_')) {
      const parentRef = subSessions.find(s => s.sessionName === activeSession)?.parentSession;
      return parentRef ?? activeSession;
    }
    return activeSession;
  })();
  const allEligible: Array<{
    key: string;
    shortName: string;
    agentType: string;
    flavor: AgentFlavorFilter;
    modelLabel: string | null;
  }> = [];
  const seen = new Set<string>();

  for (const s of sessions) {
    if (EXCLUDED_TYPES.has(s.agentType)) continue;
    if (scopeSession && s.name !== scopeSession) continue;
    if (!isP2pMemberEligibleSession(s.name, { scopeSession, role: s.role })) continue;
    if (seen.has(s.name)) continue;
    seen.add(s.name);
    const shortName = s.name.split('_').pop() || s.name;
    allEligible.push({
      key: s.name,
      shortName,
      agentType: s.agentType,
      flavor: getAgentFlavor(s.agentType),
      modelLabel: formatParticipantModelLabel(s),
    });
  }

  for (const s of subSessions) {
    if (EXCLUDED_TYPES.has(s.type)) continue;
    if (scopeSession && s.parentSession && s.parentSession !== scopeSession) continue;
    if (!isP2pMemberEligibleSession(s.sessionName, { scopeSession })) continue;
    if (seen.has(s.sessionName)) continue;
    seen.add(s.sessionName);
    const shortName = s.label || s.sessionName;
    allEligible.push({
      key: s.sessionName,
      shortName,
      agentType: s.type,
      flavor: getAgentFlavor(s.type),
      modelLabel: formatParticipantModelLabel(s),
    });
  }

  const visibleEligible = allEligible.filter((entry) => entry.flavor === agentFlavorFilter);

  // ── Dedicated execution routing (clone) preference ──────────────────────
  // GLOBAL enabled flag + per-project template session. Reading/saving here
  // only persists the preference; it NEVER dispatches an execution.
  const executionRouting = useExecutionRouting(serverId ?? null);
  // Eligibility is DAEMON-AUTHORITATIVE: the daemon computes
  // `executionTemplateEligible` (+ an ineligibility reason code) per session and
  // the UI renders that rather than recomputing eligibility client-side.
  //
  // Candidate population:
  //   - Sub-sessions in scope are the real templates → daemon flag applied; a
  //     missing flag (legacy daemon that doesn't project it onto sub-sessions)
  //     falls back to eligible so an old daemon doesn't hide every candidate.
  //     Execution clones are structural non-templates and are never listed.
  //   - MAIN sessions (brain/orchestrator/worker `wN`) are structural
  //     non-templates for this setting and are hidden rather than shown disabled.
  // shell/script types and the current calling session are always excluded.
  const executionTemplateScan = useMemo(() => {
    const eligible: Array<{ key: string; label: string }> = [];
    const ineligible: Array<{ key: string; label: string; reason?: string }> = [];
    const seenExec = new Set<string>();
    const pushEligible = (key: string, label: string) => {
      if (seenExec.has(key)) return;
      seenExec.add(key);
      eligible.push({ key, label });
    };
    const pushIneligible = (key: string, label: string, reason?: string) => {
      if (seenExec.has(key)) return;
      seenExec.add(key);
      ineligible.push({ key, label, reason });
    };
    // Main sessions are never execution-template sessions for this setting.
    // Sub-sessions in scope: the primary template source.
    for (const s of subSessions) {
      if (EXCLUDED_TYPES.has(s.type)) continue;
      if (scopeSession && s.parentSession !== scopeSession) continue;
      if (activeSession && s.sessionName === activeSession) continue;
      if (isExecutionCloneCandidate(s)) continue;
      const optionLabel = formatExecutionTemplateLabel(s);
      if (s.executionTemplateEligible === false) pushIneligible(s.sessionName, optionLabel, s.executionTemplateIneligibleReason);
      else pushEligible(s.sessionName, optionLabel); // true OR legacy-undefined
    }
    return { eligible, ineligible };
  }, [subSessions, scopeSession, activeSession]);
  const executionTemplateCandidates = executionTemplateScan.eligible;
  const executionTemplateIneligible = executionTemplateScan.ineligible;
  const selectedTemplate = executionRouting.templateSessionName;
  // "reselect required" when routing is enabled but the saved template is
  // missing or no longer a valid (daemon-eligible) candidate in the project.
  const templateReselectRequired = executionRouting.enabled
    && (!selectedTemplate || !executionTemplateCandidates.some((c) => c.key === selectedTemplate));

  // Local config state: per-session enabled + mode
  const [sessionCfg, setSessionCfg] = useState<P2pSessionConfig>({});
  const [rounds, setRounds] = useState(DEFAULT_P2P_ROUNDS);
  const [hopTimeoutMinutes, setHopTimeoutMinutes] = useState(8);
  const [extraPrompt, setExtraPrompt] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveWarning, setSaveWarning] = useState<string | null>(null);
  const formDirtyRef = useRef(false);
  const seededConfigKeyRef = useRef<string | null>(null);

  const markFormDirty = () => {
    formDirtyRef.current = true;
  };

  // Config key uses server + main session (sub-sessions follow parent config).
  const configKey = scopeSession ? p2pSessionConfigPrefKey(scopeSession, serverId) : null;
  const p2pConfigPref = usePref<P2pSavedConfig>(configKey, {
    legacyKey: scopeSession ? p2pSessionConfigLegacyPrefKeys(scopeSession) : undefined,
    parse: parseP2pSavedConfig,
    serialize: serializeP2pSavedConfig,
  });
  const loading = Boolean(configKey && !p2pConfigPref.loaded);
  // Load saved config — per-session key with legacy global fallback
  useEffect(() => {
    const parsed = p2pConfigPref.value;
    if (!parsed) return;
    if (formDirtyRef.current && seededConfigKeyRef.current === configKey) return;
    const sanitized = sanitizeP2pSavedConfig(parsed, { scopeSession });
    seededConfigKeyRef.current = configKey;
    formDirtyRef.current = false;
    setSessionCfg(sanitized.sessions ?? {});
    setRounds(sanitized.rounds ?? DEFAULT_P2P_ROUNDS);
    setHopTimeoutMinutes(sanitized.hopTimeoutMinutes ?? 8);
    setExtraPrompt(sanitized.extraPrompt ?? '');
  }, [configKey, p2pConfigPref.value, scopeSession]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleResize = () => setIsMobile(window.innerWidth < 768);
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const toggleEnabled = (key: string) => {
    markFormDirty();
    const eligibleKeys = new Set(allEligible.map((entry) => entry.key));
    setSessionCfg((prev) => {
      const sanitizedPrev = sanitizeP2pSessionConfig(prev, { scopeSession });
      const cur = prev[key] ?? { enabled: false, mode: 'audit' };
      const willEnable = !cur.enabled;
      const willCountAsParticipant = willEnable && cur.mode !== 'skip';
      if (willCountAsParticipant) {
        // Enforce hard cap at toggle time so the UI never lets a user select
        // more than MAX_P2P_PARTICIPANTS. Count only currently eligible
        // sessions: old saved configs can contain stale/closed/other-scope
        // entries, and those are pruned on save, so they must not block a
        // user from selecting the visible in-scope participants.
        const currentlyEnabledCount = Object.entries(sanitizedPrev).filter(
          ([k, e]) => k !== key && eligibleKeys.has(k) && e?.enabled === true && e.mode !== 'skip',
        ).length;
        if (currentlyEnabledCount >= MAX_P2P_PARTICIPANTS) {
          setSaveError(
            t('p2p.settings_max_participants', 'Team is limited to {{max}} participants. Disable one before enabling another.', {
              max: MAX_P2P_PARTICIPANTS,
            }),
          );
          return prev;
        }
        setSaveError(null);
      }
      return { ...sanitizedPrev, [key]: { ...cur, enabled: willEnable } };
    });
  };

  const setMode = (key: string, mode: string) => {
    markFormDirty();
    const eligibleKeys = new Set(allEligible.map((entry) => entry.key));
    setSessionCfg((prev) => {
      const sanitizedPrev = sanitizeP2pSessionConfig(prev, { scopeSession });
      const cur = prev[key] ?? { enabled: false, mode: 'audit' };
      const willCountAsParticipant = cur.enabled && mode !== 'skip';
      const didCountAsParticipant = cur.enabled && cur.mode !== 'skip';
      if (willCountAsParticipant && !didCountAsParticipant) {
        const currentlyEnabledCount = Object.entries(sanitizedPrev).filter(
          ([k, e]) => k !== key && eligibleKeys.has(k) && e?.enabled === true && e.mode !== 'skip',
        ).length;
        if (currentlyEnabledCount >= MAX_P2P_PARTICIPANTS) {
          setSaveError(
            t('p2p.settings_max_participants', 'Team is limited to {{max}} participants. Disable one before enabling another.', {
              max: MAX_P2P_PARTICIPANTS,
            }),
          );
          return prev;
        }
      }
      setSaveError(null);
      return { ...sanitizedPrev, [key]: { ...cur, mode } };
    });
  };

  /*
   * R3 v2 PR-λ — Save now accepts a `keepOpen` option so the workflow
   * library editor can persist incremental changes without dismissing
   * the whole panel. The original `Save & Close` semantics are preserved
   * (default `keepOpen: false`); the footer renders TWO buttons.
   */
  const handleSave = async (options: { keepOpen?: boolean } = {}) => {
    setSaving(true);
    setSaveError(null);
    setSaveWarning(null);
    // Only keep entries for currently eligible sessions — drop stale entries
    // from old/closed sessions or other daemons to prevent config rot.
    const merged: P2pSessionConfig = {};
    for (const e of allEligible) {
      merged[e.key] = sessionCfg[e.key] ?? { enabled: false, mode: 'audit' };
    }
    // Enforce cap at save time too (defense-in-depth: stale configs loaded
    // from disk may already exceed the cap; the daemon also enforces this
    // gate, but we surface the error here for immediate UX feedback).
    const enabledCount = Object.values(merged).filter((entry) => entry.enabled === true && entry.mode !== 'skip').length;
    if (enabledCount > MAX_P2P_PARTICIPANTS) {
      setSaveError(
        t('p2p.settings_max_participants', 'Team is limited to {{max}} participants. Disable {{over}} before saving.', {
          max: MAX_P2P_PARTICIPANTS,
          over: enabledCount - MAX_P2P_PARTICIPANTS,
        }),
      );
      setSaving(false);
      return;
    }
    const cfg: P2pSavedConfig = {
      sessions: merged,
      rounds,
      updatedAt: Date.now(),
      hopTimeoutMinutes,
      extraPrompt: extraPrompt.trim() || undefined,
    };
    try {
      if (configKey) await p2pConfigPref.save(cfg);
      let daemonPersistResult: { ok: boolean; error?: string } | undefined;
      if (scopeSession && onPersistDaemonConfig) {
        daemonPersistResult = await onPersistDaemonConfig(scopeSession, cfg);
      }
      onSave(cfg);
      formDirtyRef.current = false;
      seededConfigKeyRef.current = configKey;
      if (daemonPersistResult && !daemonPersistResult.ok) {
        setSaveWarning(t('p2p.settings_save_warning', 'Saved to your account, but the local daemon copy failed to update. Retry or reconnect the daemon.'));
        setSaving(false);
        return;
      }
      setSaving(false);
      // R3 v2 PR-λ — Honor `keepOpen` so the user can continue editing
      // the workflow library after a save without re-opening the panel.
      if (!options.keepOpen) onClose();
      return;
    } catch {
      setSaveError(t('p2p.settings_save_error', 'Failed to save Team settings. Check your connection and try again.'));
    }
    setSaving(false);
  };

  const getEntry = (key: string) => sessionCfg[key] ?? { enabled: false, mode: 'audit' };

  // R3 v2 PR-θ — old-advanced authoring (preset selector, rounds editor,
  // context-reducer dropdowns) was retired with the canvas-only refactor.
  // The state vars above stay for round-trip compatibility, but interactive
  // Note: legacy advanced-workflow canvas authoring has been removed;
  // Team config uses the Participants, Combos, and Execution tabs.
  // legacy `advancedPresetKey` config that has no explicit `advancedRounds`.

  const overlayStyle: Record<string, string | number> = {
    position: 'fixed',
    inset: 0,
    width: 'var(--imcodes-ui-vw, 100%)',
    height: 'var(--vvh, var(--imcodes-ui-dvh))',
    boxSizing: 'border-box',
    background: 'rgba(0,0,0,0.6)',
    display: 'flex',
    alignItems: isMobile ? 'flex-start' : 'center',
    justifyContent: 'center',
    zIndex: 9999,
    padding: isMobile ? 'calc(env(safe-area-inset-top, 0px) + 12px) 0 0' : 16,
  };
  const mobilePanelHeight = 'calc(var(--vvh, var(--imcodes-ui-dvh)) - env(safe-area-inset-top, 0px) - 12px)';
  const mobileFooterStyle: Record<string, string | number> = {
    ...footerStyle,
    padding: '12px 20px calc(env(safe-area-inset-bottom, 0px) + 16px)',
  };
  const panelStyle: Record<string, string | number> = {
    background: 'var(--light-bg-elevated, #14181f)',
    border: '1px solid var(--light-border, rgba(255, 255, 255, 0.16))',
    borderRadius: isMobile ? 0 : 10,
    /*
     * R3 v2 PR-λ — Panel widened from 780 → 1400 px on desktop. The
     * advanced tab now hosts the workflow library list + name input +
     * canvas editor + allowed-executables section + capability
     * banners; at 780 px those sections were getting cramped. Mobile
     * stays at full viewport width.
     */
    width: isMobile ? 'var(--imcodes-ui-vw, 100vw)' : 'min(1400px, calc(var(--imcodes-ui-vw, 100vw) - 32px))',
    maxWidth: isMobile ? 'var(--imcodes-ui-vw, 100vw)' : 1400,
    height: isMobile ? mobilePanelHeight : 'auto',
    maxHeight: isMobile ? mobilePanelHeight : 'calc(var(--imcodes-ui-vh, 100vh) * 0.9)',
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    boxShadow: isMobile ? 'none' : '0 8px 32px rgba(0,0,0,0.5)',
    overflow: 'hidden',
  };

  return (
    <div style={overlayStyle} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div style={panelStyle} data-readonly-mode="false">
        {/* Header */}
        <div style={headerStyle}>
          <h2 style={titleStyle}>{t('p2p.settings_title')}</h2>
          <button style={closeBtnStyle} onClick={onClose}>✕</button>
        </div>
        <div style={tabsStyle}>
          <button type="button" style={tabStyle(activeTab === 'participants')} onClick={() => setActiveTab('participants')}>
            {t('p2p.picker.agents')}
          </button>
          <button type="button" style={tabStyle(activeTab === 'combos')} onClick={() => setActiveTab('combos')}>
            {t('p2p.combo_label')}
          </button>
          <button
            type="button"
            style={tabStyle(activeTab === 'execution')}
            onClick={() => setActiveTab('execution')}
            data-testid="p2p-tab-execution"
          >
            {t('settings.executionRouting.title')}
          </button>
        </div>

        {/* Body */}
        <div style={bodyStyle}>
          {loading ? (
            <div style={{ textAlign: 'center', padding: 24, color: 'var(--light-text-muted, #64748b)', fontSize: 13 }}>…</div>
          ) : (
            activeTab === 'participants' ? (
              <>
                <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
                  <button
                    type="button"
                    style={tabStyle(agentFlavorFilter === 'sdk')}
                    onClick={() => setAgentFlavorFilter('sdk')}
                  >
                    {t('p2p.settings_filter_sdk', 'SDK')}
                  </button>
                  <button
                    type="button"
                    style={tabStyle(agentFlavorFilter === 'cli')}
                    onClick={() => setAgentFlavorFilter('cli')}
                  >
                    {t('p2p.settings_filter_cli', 'CLI')}
                  </button>
                </div>

                <div style={sectionCardStyle}>
                  <div style={{ ...sectionLabelStyle, marginTop: 0 }}>{t('p2p.picker.agents')}</div>
                  {visibleEligible.length === 0 && (
                    <div style={{ color: 'var(--light-text-muted, #64748b)', fontSize: 13, padding: '8px 0' }}>
                      {t('p2p.picker.no_agents_available')}
                    </div>
                  )}
                  <div style={agentGridStyle(isMobile)}>
                  {visibleEligible.map((e) => {
                    const entry = getEntry(e.key);
                    return (
                      <div key={e.key} style={{ ...rowStyle, opacity: entry.enabled ? 1 : 0.6 }}>
                        <input
                          type="checkbox"
                          style={checkboxStyle}
                          checked={entry.enabled}
                          onChange={() => toggleEnabled(e.key)}
                        />
                        <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <span style={{ fontSize: 13, color: 'var(--light-text, #e2e8f0)', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }}>{e.shortName}</span>
                          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4, minWidth: 0 }}>
                            <span style={{ ...badgeStyle, width: 'fit-content', fontSize: 10 }}>{e.agentType}</span>
                            {e.modelLabel && (
                              <span
                                data-testid={`p2p-agent-model-${e.key}`}
                                title={e.modelLabel}
                                style={{
                                  ...badgeStyle,
                                  background: 'var(--light-bg-active, rgba(56, 189, 248, 0.14))',
                                  color: 'var(--light-info, #bae6fd)',
                                  border: '1px solid var(--light-border, rgba(56, 189, 248, 0.25))',
                                  fontSize: 10,
                                  maxWidth: '100%',
                                  minWidth: 0,
                                  flexShrink: 1,
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {e.modelLabel}
                              </span>
                            )}
                          </div>
                        </div>
                        <select
                          style={{ ...selectStyle, width: '100%', minWidth: 110, fontSize: 12, padding: '5px 8px' }}
                          value={entry.mode}
                          disabled={!entry.enabled}
                          onChange={(ev) => setMode(e.key, (ev.target as HTMLSelectElement).value)}
                        >
                          {SESSION_MODES.map((m) => (
                            <option key={m} value={m}>
                              {m === 'skip' ? t('p2p.settings_skip') : t(`p2p.mode.${m}`, m.charAt(0).toUpperCase() + m.slice(1))}
                            </option>
                          ))}
                        </select>
                      </div>
                    );
                  })}
                  </div>
                </div>

                <div style={{ ...sectionCardStyle, marginTop: 12 }}>
                  <div style={{ ...sectionLabelStyle, marginTop: 0 }}>{t('p2p.settings_process_title', 'Team discussion flow')}</div>
                  <div style={{ fontSize: 12, color: 'var(--light-text-muted, #94a3b8)', lineHeight: 1.5 }}>
                    {t('p2p.settings_process_body', 'Team mode runs a discussion-summary-implementation-review loop. One round completes the loop once; additional rounds use the previous implementation result as context for another audit/review pass so agents can catch missed requirements, regression risks, edge cases, and test gaps before the work is considered done.')}
                  </div>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : 'repeat(2, minmax(0, 1fr))', gap: 12, marginTop: 12 }}>
                  <div style={sectionCardStyle}>
                    <div style={{ ...sectionLabelStyle, marginTop: 0 }}>{t('p2p.settings_rounds')}</div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      {ROUND_OPTIONS.map((r) => (
                        <button
                          key={r}
                          type="button"
                          style={roundsBtnStyle(rounds === r)}
                          onClick={() => {
                            markFormDirty();
                            setRounds(r);
                          }}
                        >
                          {r}
                        </button>
                      ))}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--light-text-muted, #64748b)', marginTop: 6 }}>
                      {t('p2p.settings_rounds_hint')}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--light-text-muted, #94a3b8)', marginTop: 6, lineHeight: 1.5 }}>
                      {t('p2p.settings_rounds_explanation')}
                    </div>
                  </div>

                  <div style={sectionCardStyle}>
                    <div style={{ ...sectionLabelStyle, marginTop: 0 }}>{t('p2p.settings_hop_timeout', 'Hop Timeout')}</div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <input
                        type="number"
                        min={1}
                        max={10}
                        value={hopTimeoutMinutes}
                        onInput={(e) => {
                          const v = parseInt((e.target as HTMLInputElement).value, 10);
                          if (v >= 1 && v <= 10) {
                            markFormDirty();
                            setHopTimeoutMinutes(v);
                          }
                        }}
                        style={{
                          width: 72,
                          background: 'var(--light-bg, #080b10)',
                          border: '1px solid var(--light-border, rgba(255, 255, 255, 0.14))',
                          borderRadius: 5,
                          color: 'var(--light-text, #e2e8f0)',
                          fontSize: 13,
                          padding: '6px 8px',
                          textAlign: 'center',
                          outline: 'none',
                        }}
                      />
                      <span style={{ fontSize: 12, color: 'var(--light-text-muted, #94a3b8)' }}>{t('p2p.settings_hop_timeout_unit', 'minutes per hop')}</span>
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--light-text-muted, #64748b)', marginTop: 4 }}>
                      {t('p2p.settings_hop_timeout_hint', 'How long to wait for each agent to respond. Increase for complex tasks.')}
                    </div>
                  </div>
                </div>

                <div style={{ ...sectionCardStyle, marginTop: 12 }}>
                  <div style={{ ...sectionLabelStyle, marginTop: 0 }}>{t('p2p.settings_extra_prompt')}</div>
                  <textarea
                    value={extraPrompt}
                    onInput={(e) => {
                      markFormDirty();
                      setExtraPrompt((e.target as HTMLTextAreaElement).value);
                    }}
                    placeholder={t('p2p.settings_extra_prompt_hint')}
                    rows={3}
                    style={{
                      width: '100%',
                      background: 'var(--light-bg, #080b10)',
                      border: '1px solid var(--light-border, rgba(255, 255, 255, 0.14))',
                      borderRadius: 6,
                      color: 'var(--light-text, #e2e8f0)',
                      fontFamily: 'inherit',
                      fontSize: 13,
                      padding: '8px 10px',
                      resize: 'vertical',
                      outline: 'none',
                    }}
                  />
                </div>

              </>
            ) : activeTab === 'combos' ? (
              <>
                <div style={sectionCardStyle}>
                  <div style={{ ...sectionLabelStyle, marginTop: 0 }}>{t('p2p.combo_label')}</div>
                  <P2pComboManager
                    customCombos={customCombos}
                    onCustomCombosChange={saveCustomCombos}
                  />
                </div>
              </>
            ) : activeTab === 'execution' ? (
              /*
               * Dedicated execution routing (clone) tab. Toggling/selecting
               * here only persists the preference — it never dispatches an
               * execution. The template select lists only eligible non-main
               * sessions of the current project (the current session is
               * excluded; shell/script and brain/host are already filtered).
               */
              <>
                <div style={sectionCardStyle} data-testid="exec-routing-section">
                  <div style={{ ...sectionLabelStyle, marginTop: 0 }}>
                    {t('settings.executionRouting.title')}
                  </div>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      style={checkboxStyle}
                      checked={executionRouting.enabled}
                      data-testid="exec-routing-enabled"
                      onChange={(e) => {
                        void executionRouting.setEnabled((e.target as HTMLInputElement).checked);
                      }}
                    />
                    <span style={{ fontSize: 13, color: 'var(--light-text, #e2e8f0)', fontWeight: 600 }}>
                      {t('settings.executionRouting.enableLabel')}
                    </span>
                  </label>
                  <div style={{ fontSize: 11, color: 'var(--light-text-muted, #64748b)', marginTop: 6, lineHeight: 1.5 }}>
                    {t('settings.executionRouting.enableHint')}
                  </div>

                  <div style={{ ...sectionLabelStyle, marginBottom: 6 }}>
                    {t('settings.executionRouting.templateLabel')}
                  </div>
                  <select
                    style={{ ...selectStyle, width: '100%', minWidth: 0, fontSize: 13, padding: '6px 8px' }}
                    value={selectedTemplate ?? ''}
                    disabled={!executionRouting.enabled}
                    data-testid="exec-routing-template"
                    onChange={(ev) => {
                      const v = (ev.target as HTMLSelectElement).value;
                      void executionRouting.setTemplateSessionName(v || null);
                    }}
                  >
                    <option value="">{t('settings.executionRouting.templateNone')}</option>
                    {executionTemplateCandidates.map((c) => (
                      <option key={c.key} value={c.key}>
                        {c.label}
                      </option>
                    ))}
                    {/* Daemon-authoritative ineligible sessions are shown
                        (disabled) with their reason so the user understands
                        why a session is not selectable, instead of it silently
                        vanishing. The reason is an EXECUTION_CLONE error code;
                        localize it, falling back to the raw code. */}
                    {executionTemplateIneligible.map((c) => {
                      const reasonText = c.reason
                        ? t(`settings.executionRouting.ineligibleReason.${c.reason}`, c.reason)
                        : '';
                      return (
                        <option key={c.key} value={c.key} disabled>
                          {reasonText
	                            ? t('settings.executionRouting.ineligibleOption', '{{name}} — {{reason}}', {
	                                name: c.label,
	                                reason: reasonText,
	                              })
	                            : c.label}
                        </option>
                      );
                    })}
                  </select>
                  {executionTemplateCandidates.length === 0 && (
                    <div style={{ fontSize: 11, color: 'var(--light-text-muted, #64748b)', marginTop: 6 }}>
                      {t('settings.executionRouting.noCandidates')}
                    </div>
                  )}
                  {templateReselectRequired && (
                    <div
                      style={{ fontSize: 11, color: 'var(--light-warn, #fbbf24)', marginTop: 6, lineHeight: 1.5 }}
                      data-testid="exec-routing-reselect"
                    >
                      {t('settings.executionRouting.reselectRequired')}
                    </div>
                  )}
                  <div style={{ fontSize: 11, color: 'var(--light-text-muted, #64748b)', marginTop: 6, lineHeight: 1.5 }}>
                    {t('settings.executionRouting.templateHint')}
                  </div>
                </div>
              </>
            ) : null
                    )}
        </div>

        {/* Footer */}
        <div style={isMobile ? mobileFooterStyle : footerStyle}>
          {(saveError || saveWarning) && (
            <div style={{ flex: 1, alignSelf: 'center', color: saveError ? 'var(--light-danger, #fca5a5)' : 'var(--light-warn, #fcd34d)', fontSize: 12, paddingRight: 12 }}>
              {saveError ?? saveWarning}
            </div>
          )}
          <button style={btnSecondaryStyle} onClick={onClose}>{t('p2p.settings_close')}</button>
          {/*
           * R3 v2 PR-λ — User feedback: "高级工作流的保存按钮, 应该是
           * 保存当前编辑的工作流而不是, 关闭整个窗口". The footer now
           * exposes TWO buttons:
           *   - "Save" (default): persists changes AND keeps the panel
           *     open so users can continue editing the workflow library.
           *   - "Save & Close": preserves the original behaviour for
           *     users who want one click to save + dismiss.
           */}
          <button
            style={{ ...btnSecondaryStyle, color: 'var(--light-info, #bfdbfe)', borderColor: 'var(--light-info, #3b82f6)', opacity: saving ? 0.6 : 1, cursor: 'pointer' }}
            onClick={() => { void handleSave({ keepOpen: true }); }}
            disabled={saving || loading}
            data-testid="p2p-save-keep-open"
          >
            {t('p2p.settings_save')}
          </button>
          <button
            style={{ ...btnPrimaryStyle, opacity: saving ? 0.6 : 1, cursor: 'pointer' }}
            onClick={() => { void handleSave(); }}
            disabled={saving || loading}
            data-testid="p2p-save-and-close"
          >
            {t('p2p.settings_save_and_close', 'Save & Close')}
          </button>
        </div>
      </div>
    </div>
  );
}

// `AdvancedWorkflowDraftEditor` was the v1a list-based editor. R3 follow-up
