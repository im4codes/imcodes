/**
 * AtPicker — dropdown autocomplete for @-mentions.
 * Two-step: first pick category (Files / Agents), then search/select within that category.
 */
import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { ServerMessage } from '../ws-client.js';
import {
  COMBO_PRESETS,
  isComboMode,
  parseModePipeline,
  type P2pSavedConfig,
} from '@shared/p2p-modes.js';
import { useP2pCustomCombos } from './p2p-combos.js';
import { isImeComposingKeyEvent } from '../ime-keyboard.js';
import { useAliases } from '../hooks/useAliases.js';
import { filterMachines, useMachines } from '../hooks/useMachines.js';
import { useCollabServers, type CollabServerOption } from '../hooks/useCollabServers.js';
import {
  formatOtherGroupBadge,
  MACHINE_GROUP_ALL,
  machineGroupsOf,
  resolveMachineGroup,
  searchMachinesAcrossGroups,
  stepMachineGroupTab,
  useRememberedMachineGroup,
} from '../machine-grouping.js';
import { MachineGroupTabs } from './MachineGroupTabs.js';
import { useListboxNavigation } from '../hooks/useListboxNavigation.js';
import { MACHINE_IDENTITY_UNAVAILABLE } from '@shared/machine-reference.js';
import { listAgentSkills } from '../api/agent-skills.js';
import {
  formatQuickCollabSessionDisplayName,
  isQuickCollabAllToken,
  isQuickCollabCouncilToken,
  type QuickCollabAgentDto,
} from '@shared/quick-collab-agents.js';
import {
  formatAgentDisplayAlias,
  formatAgentServerDisplay,
} from '../util/agent-session-picker.js';
import { filterQuickCollabAgents } from '../hooks/useQuickCollabAgents.js';
import {
  filterAdvisoryCouncilMembers,
  type AdvisoryCouncilPickerMember,
} from '../hooks/useAdvisoryCouncilMentions.js';
import {
  agentSkillDisplayTitle,
  agentSkillSourceLabel,
  deduplicateAgentSkills,
  filterAgentSkills,
} from '@shared/agent-skill-references.js';
import type { AgentSkillEntry } from '@shared/agent-skills.js';
import { useNonDeveloperMode } from '../hooks/useNonDeveloperMode.js';

interface SessionEntry {
  name: string;
  agentType: string;
  state: string;
  role?: string | null;
  label?: string | null;
  project?: string | null;
  parentSession?: string | null;
  isSelf?: boolean;
}

type PickerAgent = {
  session: string;
  shortName: string;
  agentType: string;
  busy: boolean;
  isSelf: boolean;
  disabled?: boolean;
};

interface AtPickerProps {
  query: string;
  sessions: SessionEntry[];
  rootSession: string;
  wsClient: any;
  projectDir?: string;
  sessionName?: string;
  onSelectFile: (path: string) => void;
  onSelectAgent: (session: string, mode: string) => void;
  onSelectDelegateAgent: (session: string) => void;
  /** Insert the `;;(name)` marker for the chosen alias (never the value). */
  onSelectAlias?: (name: string) => void;
  /** Insert the canonical nodeId marker plus its human-readable display note. */
  onSelectMachine?: (nodeId: string, displayName: string, capabilities?: readonly unknown[]) => void;
  /** Insert the canonical `::(<serverId>)-(<serverName>)` cross-server reference marker. */
  onSelectServer?: (server: CollabServerOption) => void;
  onSelectSkill?: (skill: AgentSkillEntry) => void;
  /** Pinned quick-collab agents for the active window (shown in the top horizontal strip). */
  quickCollabAgents?: QuickCollabAgentDto[];
  /** Insert the canonical `@(<serverId>/<sessionKey>)-(<alias>)` quick-collab capsule. */
  onSelectQuickCollabAgent?: (agent: QuickCollabAgentDto) => void;
  /** Insert the canonical `@(all/all)-(<label>)` broadcast capsule. */
  onSelectQuickCollabAll?: () => void;
  /** Open the QuickCollabAgentsModal manager (triggered by the trailing `+` chip). */
  onOpenQuickCollabManager?: () => void;
  /** Hide the quick-collab horizontal strip when the current scope does not support it (e.g. external relay). */
  showQuickCollabStrip?: boolean;
  /** Pinned Advisory Council members owned by this main session (shown in a separate section below quick-collab). */
  councilMembers?: AdvisoryCouncilPickerMember[];
  /** Insert the canonical `@(council/council)-(<label>)` broadcast capsule. */
  onSelectCouncilAll?: () => void;
  /** Insert a canonical `@(<serverId>/<sessionKey>)-(<alias>)` marker for one advisor. */
  onSelectCouncilMember?: (member: AdvisoryCouncilPickerMember) => void;
  serverId?: string;
  onSelectAllConfig?: (config: P2pSavedConfig, rounds: number, modeOverride: string) => void;
  /** Launch a Team discussion directly with the chosen combo/mode and round count. */
  onLaunchTeam?: (modeKey: string, rounds: number) => void;
  p2pConfig?: P2pSavedConfig | null;
  onClose: () => void;
  onStageChange?: (stage: 'choose' | 'files' | 'agents' | 'mode' | 'team' | 'aliases' | 'machines' | 'servers' | 'skills') => void;
  visible: boolean;
}

type Category = 'choose' | 'files' | 'agents' | 'team' | 'aliases' | 'machines' | 'servers' | 'skills';

const DEBOUNCE_MS = 200;

function consumeEscapeKey(e: KeyboardEvent) {
  e.preventDefault();
  e.stopPropagation();
  e.stopImmediatePropagation?.();
}

// ── Styles ─────────────────────────────────────────────────────────────────

const containerStyle: Record<string, string | number> = {
  position: 'absolute',
  bottom: '100%',
  left: 0,
  right: 0,
  maxHeight: 'min(360px, max(96px, calc(var(--vvh, var(--imcodes-ui-dvh, 100vh)) - var(--sat, 0px) - 120px)))',
  overflowY: 'auto',
  background: 'var(--light-bg-elevated, #14181f)',
  border: '1px solid var(--light-border, rgba(255, 255, 255, 0.16))',
  borderRadius: 8,
  boxShadow: 'var(--light-shadow-md, 0 -4px 16px rgba(0,0,0,0.48))',
  zIndex: 50,
  padding: '4px 0',
};

const categoryStyle: Record<string, string | number> = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '10px 14px',
  cursor: 'pointer',
  fontSize: 14,
  color: 'var(--light-text, #e2e8f0)',
};

const categoryHighlightStyle: Record<string, string | number> = {
  ...categoryStyle,
  background: 'var(--light-bg-active, #334155)',
};

const groupLabelStyle: Record<string, string | number> = {
  padding: '4px 10px 2px',
  fontSize: 10,
  fontWeight: 600,
  color: 'var(--light-text-muted, #64748b)',
  textTransform: 'uppercase',
  letterSpacing: '0.05em',
};

const itemStyle: Record<string, string | number> = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  padding: '5px 10px',
  cursor: 'pointer',
  fontSize: 13,
  color: 'var(--light-text, #e2e8f0)',
  whiteSpace: 'nowrap',
};

const itemHighlightStyle: Record<string, string | number> = {
  ...itemStyle,
  background: 'var(--light-bg-active, #334155)',
};

const dimStyle: Record<string, string | number> = {
  color: 'var(--light-text-muted, #64748b)',
  fontSize: 11,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  marginLeft: 4,
};

const busyDotStyle: Record<string, string | number> = {
  width: 6,
  height: 6,
  borderRadius: '50%',
  background: 'var(--light-warn, #f59e0b)',
  flexShrink: 0,
};

const backBtnStyle: Record<string, string | number> = {
  padding: '4px 10px',
  fontSize: 11,
  color: 'var(--light-info, #60a5fa)',
  cursor: 'pointer',
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  width: '100%',
  background: 'transparent',
  border: 'none',
  textAlign: 'left',
  fontFamily: 'inherit',
};

function AtPickerBackButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      data-at-picker-back="true"
      style={backBtnStyle}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      ← {label}
    </button>
  );
}

export function AtPicker({
  query,
  sessions,
  rootSession,
  wsClient,
  projectDir,
  sessionName,
  onSelectFile,
  onSelectDelegateAgent,
  onSelectAlias,
  onSelectMachine,
  onSelectServer,
  onSelectSkill,
  quickCollabAgents = [],
  onSelectQuickCollabAgent,
  onSelectQuickCollabAll,
  onOpenQuickCollabManager,
  showQuickCollabStrip = true,
  councilMembers = [],
  onSelectCouncilAll,
  onSelectCouncilMember,
  serverId,
  onLaunchTeam,
  onClose,
  onStageChange,
  visible,
}: AtPickerProps) {
  const { t } = useTranslation();
  const { enabled: nonDeveloperMode } = useNonDeveloperMode();
  const chooserCategories = useMemo(
    () => [
      { id: 'files' as const, icon: '📁', titleKey: 'p2p.picker.files', descKey: 'p2p.picker.search_project_files' },
      ...(!nonDeveloperMode ? [{ id: 'team' as const, icon: '👥', titleKey: 'p2p.picker.team', descKey: 'p2p.picker.team_desc' }] : []),
      { id: 'agents' as const, icon: '🤖', titleKey: 'delegation.picker.agents', descKey: 'delegation.picker.delegate_to_agent' },
      { id: 'aliases' as const, icon: '🔖', titleKey: 'alias.category', descKey: 'alias.category_desc' },
      { id: 'skills' as const, icon: '🧩', titleKey: 'skill.category', descKey: 'skill.category_desc' },
      { id: 'machines' as const, icon: '🖥️', titleKey: 'machine.category', descKey: 'machine.category_desc' },
      { id: 'servers' as const, icon: '🌐', titleKey: 'server_ref.category', descKey: 'server_ref.category_desc' },
    ],
    [nonDeveloperMode],
  );
  const chooserIndexFor = useCallback(
    (cat: Exclude<Category, 'choose'>) => Math.max(0, chooserCategories.findIndex((item) => item.id === cat)),
    [chooserCategories],
  );
  const [category, setCategory] = useState<Category>('choose');
  const [focusZone, setFocusZone] = useState<'quick_agents' | 'council' | 'categories'>(showQuickCollabStrip ? 'quick_agents' : 'categories');
  const [quickAgentIdx, setQuickAgentIdx] = useState(0);
  const [councilIdx, setCouncilIdx] = useState(0);
  const quickStripRef = useRef<HTMLDivElement>(null);
  const councilSectionRef = useRef<HTMLDivElement>(null);
  const filteredQuickAgents = useMemo(
    () => filterQuickCollabAgents(quickCollabAgents, query),
    [quickCollabAgents, query],
  );
  const activeQuickAgentCount = useMemo(
    () => quickCollabAgents.filter((a) => !a.missing).length,
    [quickCollabAgents],
  );
  const showQuickAllChip = useMemo(() => {
    if (!showQuickCollabStrip || activeQuickAgentCount <= 0 || !onSelectQuickCollabAll) return false;
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return true;
    const localLabel = t('quick_collab.all_label').toLowerCase();
    return 'all'.startsWith(trimmed)
      || isQuickCollabAllToken(trimmed)
      || localLabel.includes(trimmed);
  }, [showQuickCollabStrip, activeQuickAgentCount, onSelectQuickCollabAll, query, t]);
  const quickAllOffset = showQuickAllChip ? 1 : 0;
  // Total horizontal slots = optional @all chip + filtered pinned agents + trailing `+` button.
  const quickSlotCount = quickAllOffset + filteredQuickAgents.length + 1;
  // Separate Advisory Council section below quick-collab (hidden when no advisors are configured).
  const filteredCouncilMembers = useMemo(
    () => filterAdvisoryCouncilMembers(councilMembers, query),
    [councilMembers, query],
  );
  const showCouncilAllChip = useMemo(() => {
    if (!showQuickCollabStrip || councilMembers.length === 0 || !onSelectCouncilAll) return false;
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return true;
    const localLabel = t('advisoryCouncil.broadcast_label').toLowerCase();
    return 'council'.startsWith(trimmed)
      || isQuickCollabCouncilToken(trimmed)
      || localLabel.includes(trimmed);
  }, [showQuickCollabStrip, councilMembers.length, onSelectCouncilAll, query, t]);
  const councilAllOffset = showCouncilAllChip ? 1 : 0;
  const councilSlotCount = councilAllOffset + filteredCouncilMembers.length;
  const showCouncilSection = showQuickCollabStrip && councilMembers.length > 0 && councilSlotCount > 0;
  // Alias list is filtered by the same inline query (name + description) the
  // rest of the picker uses. Selecting one inserts its `;;(name)` marker only.
  const { filtered: aliasResults } = useAliases(category === 'aliases' ? query : undefined);
  // FULL servers (daemon hosts) for cross-server collaboration references.
  const { servers: serverAll, filtered: serverResults, refetch: refetchServers } = useCollabServers(category === 'servers' ? query : undefined);
  // Machine list, filtered by the remembered group (when groups exist) plus the
  // same inline query. Online state is status context only: both online and
  // offline nodes can be referenced for a task that may run after reconnect.
  const { machines: machineAll } = useMachines();
  const [rememberedMachineGroup, setMachineGroup] = useRememberedMachineGroup(visible && category === 'machines');
  const machineGroups = useMemo(() => machineGroupsOf(machineAll), [machineAll]);
  const activeMachineGroup = useMemo(
    () => (machineGroups.length > 0 ? resolveMachineGroup(rememberedMachineGroup, machineAll) : MACHINE_GROUP_ALL),
    [machineAll, machineGroups.length, rememberedMachineGroup],
  );
  const machineResults = useMemo(
    () => (category === 'machines'
      ? searchMachinesAcrossGroups(
          machineAll,
          activeMachineGroup,
          query,
          filterMachines,
          t('controlled_nodes.group_direct'),
        )
      : []),
    [activeMachineGroup, category, machineAll, query, t],
  );
  const [fileResults, setFileResults] = useState<Array<{ path: string; basename: string; dir: string }>>([]);
  const [skillResults, setSkillResults] = useState<AgentSkillEntry[]>([]);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [teamRoundsIdx, setTeamRoundsIdx] = useState(0);
  const CONFIG_ROUNDS_OPTIONS = [1, 2, 3, 5] as const;
  const { allCombos } = useP2pCustomCombos();
  // Team stage lists combos only — preset combos + custom combos. Single modes
  // are pointless for launching a Team discussion flow.
  const teamComboOptions = useMemo(
    () => [...COMBO_PRESETS.map((c) => c.key), ...allCombos.custom],
    [allCombos],
  );
  const teamOptionLabel = useCallback(
    (key: string) => (isComboMode(key)
      ? parseModePipeline(key).map((m) => t(`p2p.mode_${m}`, m)).join(' › ')
      : t(`p2p.mode_${key}`, key)),
    [t],
  );
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestIdRef = useRef<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const delegateAgents = useMemo<PickerAgent[]>(() => {
    // The current session is SHOWN but disabled (greyed) — you can't delegate to
    // yourself, and a disabled row is clearer than silently dropping it. Detect
    // self by NAME, not just the isSelf-tagged copy: the same session can arrive
    // from more than one source (main list + sub-session list) and dedup may keep
    // the untagged copy, so a by-name set greys EVERY copy reliably.
    const selfNames = new Set(sessions.filter((s) => s.isSelf).map((s) => s.name));
    const seen = new Map<string, SessionEntry>();
    for (const s of sessions) {
      if (s.agentType === 'shell' || s.agentType === 'script') continue;
      if (rootSession && s.name !== rootSession && s.parentSession !== rootSession) continue;
      const existing = seen.get(s.name);
      if (!existing) {
        seen.set(s.name, s);
      } else if (s.isSelf && !existing.isSelf) {
        seen.set(s.name, s);
      }
    }
    return [...seen.values()]
      .map((s) => {
        const disabled = selfNames.has(s.name) || !!s.isSelf;
        const subFallbackLabel = t('quick_collab_approval.kind_sub');
        const shortName = formatQuickCollabSessionDisplayName(
          s.name,
          s.label,
          s.project,
          subFallbackLabel,
        ) || subFallbackLabel;
        return {
          session: s.name,
          shortName,
          agentType: s.agentType,
          busy: s.state !== 'idle',
          isSelf: disabled,
          disabled,
        };
      })
      .filter((a) => !query || a.shortName.toLowerCase().includes(query.toLowerCase()) || a.session.toLowerCase().includes(query.toLowerCase()))
      // Selectable agents first; the disabled self row sinks to the bottom.
      .sort((a, b) => Number(a.disabled) - Number(b.disabled));
  }, [sessions, query, rootSession, t]);

  const filteredSkills = useMemo(() => filterAgentSkills(skillResults, query), [query, skillResults]);

  const navigationItemCount = category === 'choose'
    ? chooserCategories.length
    : category === 'aliases'
      ? aliasResults.length
      : category === 'machines'
        ? machineResults.length
        : category === 'servers'
          ? serverResults.length
          : category === 'skills'
        ? filteredSkills.length
        : category === 'team'
          ? teamComboOptions.length
          : category === 'files'
            ? fileResults.length
            : delegateAgents.length;
  const navigationSelectableIndices = useMemo(
    () => category === 'agents'
      ? delegateAgents.flatMap((agent, index) => agent.disabled ? [] : [index])
      : undefined,
    [category, delegateAgents],
  );
  const {
    activeIndex: activeNavigationIndex,
    handleNavigationKey,
  } = useListboxNavigation({
    activeIndex: highlightIdx,
    containerRef,
    itemCount: navigationItemCount,
    open: visible,
    selectableIndices: navigationSelectableIndices,
    setActiveIndex: setHighlightIdx,
  });

  useEffect(() => {
    if (!visible || category !== 'servers') return;
    void refetchServers().catch(() => undefined);
  }, [category, refetchServers, visible]);

  useEffect(() => {
    if (!visible || category !== 'skills' || !serverId) return;
    let cancelled = false;
    void listAgentSkills(serverId, (sessionName || projectDir) ? { sessionName, projectDir } : undefined).then((skills) => {
      if (!cancelled) setSkillResults(deduplicateAgentSkills(skills));
    }).catch(() => {
      if (!cancelled) setSkillResults([]);
    });
    return () => { cancelled = true; };
  }, [category, projectDir, serverId, sessionName, visible]);

  // Debounced file search — only when in files category
  useEffect(() => {
    if (!visible || category !== 'files' || !query || query.length < 1) {
      if (category !== 'files') setFileResults([]);
      return;
    }

    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      if (!wsClient || !wsClient.connected) return;
      const reqId = crypto.randomUUID();
      requestIdRef.current = reqId;
      try {
        wsClient.send({ type: 'file.search', requestId: reqId, query, projectDir, ...(sessionName ? { sessionName } : {}) });
      } catch {
        // WS not connected
      }
    }, DEBOUNCE_MS);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [query, visible, wsClient, category, projectDir, sessionName]);

  // Listen for file search responses
  useEffect(() => {
    if (!wsClient) return;
    const handler = (msg: ServerMessage) => {
      if (msg.type === 'file.search_response' && msg.requestId === requestIdRef.current) {
        const results = (msg.results ?? []).slice(0, 15).map((p: string) => {
          const lastSlash = p.lastIndexOf('/');
          return {
            path: p,
            basename: lastSlash >= 0 ? p.slice(lastSlash + 1) : p,
            dir: lastSlash >= 0 ? p.slice(0, lastSlash) : '',
          };
        });
        setFileResults(results);
      }
    };
    const unsub = wsClient.onMessage(handler);
    return unsub;
  }, [wsClient]);

  // These resets must finish in the opening commit. A passive effect can run
  // after the user has already pressed the first Arrow/Enter, reverting that
  // real interaction and making the picker appear to need two key presses.
  useLayoutEffect(() => {
    if (!visible) return;
    setCategory('choose');
    setFocusZone(showQuickCollabStrip ? 'quick_agents' : 'categories');
    setQuickAgentIdx(0);
    setCouncilIdx(0);
    setHighlightIdx(0);
    setFileResults([]);
  }, [visible, showQuickCollabStrip]);

  const returnToChooser = useCallback((targetIdx = 0) => {
    setCategory('choose');
    setFocusZone('categories');
    setHighlightIdx(targetIdx);
  }, []);

  // Category transitions set their own intended highlight (including the
  // previous chooser row when navigating back). Only a changed search query
  // should snap the current result list to its first row.
  const categoryRef = useRef<Category>(category);
  categoryRef.current = category;
  useLayoutEffect(() => {
    if (!visible) return;
    setHighlightIdx(0);
    setQuickAgentIdx(0);
    setCouncilIdx(0);
    if (categoryRef.current === 'choose' && query && showQuickCollabStrip) {
      setFocusZone('quick_agents');
    }
  }, [query, visible, showQuickCollabStrip]);

  // Keep the focused horizontal quick-collab chip or council row scrolled into view.
  useEffect(() => {
    if (!visible || category !== 'choose') return;
    if (focusZone === 'quick_agents') {
      const strip = quickStripRef.current;
      const active = strip?.querySelector<HTMLElement>('[data-quick-hl="true"]');
      active?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    } else if (focusZone === 'council') {
      const section = councilSectionRef.current;
      const active = section?.querySelector<HTMLElement>('[data-council-hl="true"]');
      active?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
  }, [visible, category, focusZone, quickAgentIdx, councilIdx, filteredQuickAgents.length, filteredCouncilMembers.length]);

  useLayoutEffect(() => {
    if (!visible) return;
    onStageChange?.(category);
  }, [visible, category, onStageChange]);

  // Keyboard handler
  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (!visible) return;
      if (isImeComposingKeyEvent(e)) return;

      // When the semantic Back button itself is focused, let native Enter/Space
      // activation and Tab traversal reach the button instead of intercepting
      // them as list selection or tab-insertion.
      const targetEl = e.target instanceof Element
        ? e.target
        : document.activeElement instanceof Element
          ? document.activeElement
          : null;
      if (targetEl && containerRef.current?.contains(targetEl) && targetEl.closest('[data-at-picker-back="true"]')) {
        if (e.key !== 'Escape') return;
      }

      // Category chooser with top horizontal quick-collab strip
      if (category === 'choose') {
        if (e.key === 'Escape') { consumeEscapeKey(e); onClose(); return; }
        if (showQuickCollabStrip && focusZone === 'quick_agents') {
          if (e.key === 'ArrowLeft') {
            e.preventDefault(); e.stopPropagation();
            setQuickAgentIdx((i) => (i <= 0 ? quickSlotCount - 1 : i - 1));
            return;
          }
          if (e.key === 'ArrowRight') {
            e.preventDefault(); e.stopPropagation();
            setQuickAgentIdx((i) => (i + 1 >= quickSlotCount ? 0 : i + 1));
            return;
          }
          if (e.key === 'ArrowDown') {
            e.preventDefault(); e.stopPropagation();
            if (showCouncilSection) {
              setFocusZone('council');
              setCouncilIdx(0);
            } else {
              setFocusZone('categories');
              setHighlightIdx(0);
            }
            return;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault(); e.stopPropagation();
            setFocusZone('categories');
            setHighlightIdx(chooserCategories.length - 1);
            return;
          }
          if (e.key === 'Enter') {
            e.preventDefault(); e.stopPropagation();
            if (showQuickAllChip && quickAgentIdx === 0) {
              onSelectQuickCollabAll?.();
            } else if (quickAgentIdx < quickAllOffset + filteredQuickAgents.length) {
              const agent = filteredQuickAgents[quickAgentIdx - quickAllOffset];
              if (agent) onSelectQuickCollabAgent?.(agent);
            } else {
              onOpenQuickCollabManager?.();
            }
            return;
          }
          return;
        }
        // Continuous vertical navigation through the Advisory Council section:
        // @council broadcast row first, then each individual advisor.
        if (showCouncilSection && focusZone === 'council') {
          if (e.key === 'ArrowDown') {
            e.preventDefault(); e.stopPropagation();
            if (councilIdx + 1 < councilSlotCount) {
              setCouncilIdx((i) => i + 1);
            } else {
              setFocusZone('categories');
              setHighlightIdx(0);
            }
            return;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault(); e.stopPropagation();
            if (councilIdx > 0) {
              setCouncilIdx((i) => i - 1);
            } else {
              setFocusZone('quick_agents');
              setQuickAgentIdx(0);
            }
            return;
          }
          if (e.key === 'Enter') {
            e.preventDefault(); e.stopPropagation();
            if (showCouncilAllChip && councilIdx === 0) {
              onSelectCouncilAll?.();
            } else {
              const advisor = filteredCouncilMembers[councilIdx - councilAllOffset];
              if (advisor) onSelectCouncilMember?.(advisor);
            }
            return;
          }
          return;
        }
        // Lower categories zone: ↑ from index 0 returns to the last council row (if present) or top quick-collab strip.
        if (showQuickCollabStrip && e.key === 'ArrowUp' && activeNavigationIndex <= 0) {
          e.preventDefault(); e.stopPropagation();
          if (showCouncilSection) {
            setFocusZone('council');
            setCouncilIdx(councilSlotCount - 1);
          } else {
            setFocusZone('quick_agents');
            setQuickAgentIdx(0);
          }
          return;
        }
        if (handleNavigationKey(e)) return;
        if (e.key === 'Enter') {
          e.preventDefault(); e.stopPropagation();
          const chosen = chooserCategories[activeNavigationIndex]?.id;
          if (chosen === 'team') { setCategory('team'); setHighlightIdx(0); setTeamRoundsIdx(0); }
          else if (chosen) { setCategory(chosen); setHighlightIdx(0); }
          return;
        }
        return;
      }

      // Aliases: ↑↓ move, Enter/Tab insert the highlighted marker.
      if (category === 'aliases') {
        const count = aliasResults.length;
        if (e.key === 'Escape') { consumeEscapeKey(e); returnToChooser(chooserIndexFor('aliases')); return; }
        if (handleNavigationKey(e)) return;
        if ((e.key === 'Enter' || e.key === 'Tab') && count > 0) {
          e.preventDefault(); e.stopPropagation();
          const a = aliasResults[activeNavigationIndex];
          if (a) onSelectAlias?.(a.name);
          return;
        }
        return;
      }

      // Machines: ↑↓ move, ←→ switch group (when grouped), Enter/Tab insert marker.
      // Connectivity is informational and never prevents composing a stable node reference.
      if (category === 'machines') {
        const count = machineResults.length;
        if (e.key === 'Escape') { consumeEscapeKey(e); returnToChooser(chooserIndexFor('machines')); return; }
        if (handleNavigationKey(e)) return;
        if (machineGroups.length > 0 && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
          e.preventDefault();
          e.stopPropagation();
          const delta = e.key === 'ArrowLeft' ? -1 : 1;
          setMachineGroup(stepMachineGroupTab(machineAll, activeMachineGroup, delta));
          setHighlightIdx(0);
          return;
        }
        if ((e.key === 'Enter' || e.key === 'Tab') && count > 0) {
          e.preventDefault(); e.stopPropagation();
          const entry = machineResults[activeNavigationIndex];
          if (entry?.machine.nodeId) {
            if (entry.machine.capabilities !== undefined) {
              onSelectMachine?.(entry.machine.nodeId, entry.machine.displayName, entry.machine.capabilities);
            } else {
              onSelectMachine?.(entry.machine.nodeId, entry.machine.displayName);
            }
          }
          return;
        }
        return;
      }

      if (category === 'servers') {
        const count = serverResults.length;
        if (e.key === 'Escape') { consumeEscapeKey(e); returnToChooser(chooserIndexFor('servers')); return; }
        if (e.key === 'Backspace' && !query) { e.preventDefault(); e.stopPropagation(); returnToChooser(chooserIndexFor('servers')); return; }
        if (handleNavigationKey(e)) return;
        if ((e.key === 'Enter' || e.key === 'Tab') && count > 0) {
          e.preventDefault(); e.stopPropagation();
          const server = serverResults[activeNavigationIndex];
          if (server) onSelectServer?.(server);
        }
        return;
      }

      if (category === 'skills') {
        const count = filteredSkills.length;
        if (e.key === 'Escape') { consumeEscapeKey(e); returnToChooser(chooserIndexFor('skills')); return; }
        if (handleNavigationKey(e)) return;
        if ((e.key === 'Enter' || e.key === 'Tab') && count > 0) {
          e.preventDefault(); e.stopPropagation();
          const skill = filteredSkills[activeNavigationIndex];
          if (skill) onSelectSkill?.(skill);
        }
        return;
      }

      // Team discussion: ↑↓ pick combo, ←→ pick rounds, Enter launches directly.
      if (category === 'team') {
        if (e.key === 'Escape') { consumeEscapeKey(e); onClose(); return; }
        if (e.key === 'Backspace') { e.preventDefault(); returnToChooser(chooserIndexFor('team')); return; }
        if (handleNavigationKey(e)) return;
        if (e.key === 'ArrowLeft') { e.preventDefault(); setTeamRoundsIdx((i) => Math.max(0, i - 1)); return; }
        if (e.key === 'ArrowRight') { e.preventDefault(); setTeamRoundsIdx((i) => Math.min(CONFIG_ROUNDS_OPTIONS.length - 1, i + 1)); return; }
        if (e.key === 'Enter') {
          e.preventDefault(); e.stopPropagation();
          const key = teamComboOptions[activeNavigationIndex];
          if (key) onLaunchTeam?.(key, CONFIG_ROUNDS_OPTIONS[teamRoundsIdx]);
          return;
        }
        return;
      }

      const count = category === 'files' ? fileResults.length : delegateAgents.length;
      if (e.key === 'Escape') {
        consumeEscapeKey(e);
        returnToChooser(0);
        return;
      }
      if (handleNavigationKey(e)) return;
      if (e.key === 'Enter' && count > 0) {
        e.preventDefault(); e.stopPropagation();
        if (category === 'files') {
          const f = fileResults[activeNavigationIndex];
          if (f) onSelectFile(f.path);
        } else {
          const a = delegateAgents[activeNavigationIndex];
          if (a && !a.disabled) onSelectDelegateAgent(a.session);
        }
      }
    },
    [visible, category, focusZone, showQuickCollabStrip, showCouncilSection, quickAgentIdx, quickSlotCount, quickAllOffset, showQuickAllChip, filteredQuickAgents, councilIdx, councilSlotCount, councilAllOffset, showCouncilAllChip, filteredCouncilMembers, query, activeNavigationIndex, chooserCategories, fileResults, delegateAgents, aliasResults, machineResults, machineAll, machineGroups.length, activeMachineGroup, setMachineGroup, serverResults, filteredSkills, teamRoundsIdx, teamComboOptions, chooserIndexFor, returnToChooser, handleNavigationKey, onClose, onSelectFile, onSelectDelegateAgent, onSelectAlias, onSelectMachine, onSelectServer, onSelectSkill, onSelectQuickCollabAgent, onSelectQuickCollabAll, onSelectCouncilAll, onSelectCouncilMember, onOpenQuickCollabManager, onLaunchTeam],
  );

  // Keep one capture listener for the lifetime of the open picker. Rebinding a
  // document listener after every highlight change leaves a passive-effect gap
  // where SessionControls already suppresses the key but the picker cannot act
  // on it. That made the first/rapid Arrow and Enter presses appear dead.
  const handleKeyDownRef = useRef(handleKeyDown);
  handleKeyDownRef.current = handleKeyDown;

  useLayoutEffect(() => {
    if (!visible) return;
    const listener = (event: KeyboardEvent) => handleKeyDownRef.current(event);
    document.addEventListener('keydown', listener, true);
    return () => document.removeEventListener('keydown', listener, true);
  }, [visible]);

  if (!visible) return null;

  // ── Category chooser + top horizontal quick-collab strip + Advisory Council section ──
  if (category === 'choose') {
    const isQuickZone = showQuickCollabStrip && focusZone === 'quick_agents';
    const isCouncilZone = showCouncilSection && focusZone === 'council';
    const showExpandedAddHint = quickCollabAgents.length === 0;
    return (
      <div ref={containerRef} class="at-picker" role="listbox" aria-label="@" style={containerStyle}>
        {showQuickCollabStrip && (
        <>
        <div
          ref={quickStripRef}
          class="quick-collab-strip"
          data-testid="at-picker-quick-collab-row"
          role="group"
          aria-label={t('quick_collab.picker_strip_aria')}
        >
          {showQuickAllChip && (
            <button
              key="__quick_all__"
              type="button"
              role="option"
              aria-selected={isQuickZone && quickAgentIdx === 0 ? 'true' : 'false'}
              data-quick-hl={isQuickZone && quickAgentIdx === 0 ? 'true' : undefined}
              data-testid="at-picker-quick-all-chip"
              class={`quick-collab-strip-chip is-all${isQuickZone && quickAgentIdx === 0 ? ' is-active' : ''}`}
              title={t('quick_collab.all_capsule_title')}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => {
                setFocusZone('quick_agents');
                setQuickAgentIdx(0);
              }}
              onClick={() => onSelectQuickCollabAll?.()}
            >
              <span class="quick-collab-strip-chip-label">
                {t('quick_collab.all_chip', { label: t('quick_collab.all_label'), count: activeQuickAgentCount })}
              </span>
            </button>
          )}
          {filteredQuickAgents.map((agent, idx) => {
            const slotIdx = quickAllOffset + idx;
            const hl = isQuickZone && quickAgentIdx === slotIdx;
            const subFallbackLabel = t('quick_collab_approval.kind_sub');
            const readableAlias = formatAgentDisplayAlias(agent, subFallbackLabel);
            const readableServer = formatAgentServerDisplay(agent.serverName, agent.targetServerId);
            const chipTitle = readableServer
              ? `${readableServer} · @${readableAlias}`
              : `@${readableAlias}`;
            return (
              <button
                key={agent.id}
                type="button"
                role="option"
                aria-selected={hl ? 'true' : 'false'}
                data-quick-hl={hl ? 'true' : undefined}
                data-testid={`at-picker-quick-agent-${agent.id}`}
                class={`quick-collab-strip-chip${hl ? ' is-active' : ''}${agent.missing ? ' is-missing' : ''}`}
                title={chipTitle}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => {
                  setFocusZone('quick_agents');
                  setQuickAgentIdx(slotIdx);
                }}
                onClick={() => onSelectQuickCollabAgent?.(agent)}
              >
                <span class={`quick-collab-dot${agent.online && !agent.missing ? ' is-online' : ''}`} aria-hidden="true" />
                <span class="quick-collab-strip-chip-label">@{readableAlias}</span>
              </button>
            );
          })}
          {query && !showQuickAllChip && filteredQuickAgents.length === 0 && (
            <span class="quick-collab-strip-empty">{t('quick_collab.picker_no_match')}</span>
          )}
          <button
            type="button"
            role="option"
            aria-selected={isQuickZone && quickAgentIdx === quickAllOffset + filteredQuickAgents.length ? 'true' : 'false'}
            data-quick-hl={isQuickZone && quickAgentIdx === quickAllOffset + filteredQuickAgents.length ? 'true' : undefined}
            data-testid="at-picker-quick-add-btn"
            class={`quick-collab-strip-add${showExpandedAddHint ? ' is-expanded' : ''}${isQuickZone && quickAgentIdx === quickAllOffset + filteredQuickAgents.length ? ' is-active' : ''}`}
            aria-label={t('quick_collab.picker_add_aria')}
            title={t('quick_collab.picker_add_aria')}
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => {
              setFocusZone('quick_agents');
              setQuickAgentIdx(quickAllOffset + filteredQuickAgents.length);
            }}
            onClick={() => onOpenQuickCollabManager?.()}
          >
            <span class="quick-collab-strip-add-plus" aria-hidden="true">+</span>
            {showExpandedAddHint && (
              <span class="quick-collab-strip-add-label">{t('quick_collab.picker_add_empty_label')}</span>
            )}
          </button>
        </div>
        <div class="quick-collab-strip-divider" aria-hidden="true" />
        </>
        )}
        {showCouncilSection && (
          <>
            <div
              ref={councilSectionRef}
              class="at-picker-council-section"
              data-testid="at-picker-council-section"
              role="group"
              aria-label={t('advisoryCouncil.picker_strip_aria')}
            >
              <div class="at-picker-council-header">
                <span>{t('advisoryCouncil.picker_section_title')}</span>
                <span class="at-picker-council-badge">{councilMembers.length}</span>
              </div>
              {showCouncilAllChip && (
                <button
                  key="__council_all__"
                  type="button"
                  role="option"
                  aria-selected={isCouncilZone && councilIdx === 0 ? 'true' : 'false'}
                  data-council-hl={isCouncilZone && councilIdx === 0 ? 'true' : undefined}
                  data-testid="at-picker-council-all-row"
                  class={`at-picker-council-row is-broadcast${isCouncilZone && councilIdx === 0 ? ' is-active' : ''}`}
                  title={t('advisoryCouncil.broadcast_capsule_title')}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => {
                    setFocusZone('council');
                    setCouncilIdx(0);
                  }}
                  onClick={() => onSelectCouncilAll?.()}
                >
                  <span class="at-picker-council-badge">{t('advisoryCouncil.member_badge')}</span>
                  <span class="at-picker-council-label">
                    {t('advisoryCouncil.broadcast_chip', { label: t('advisoryCouncil.broadcast_label'), count: councilMembers.length })}
                  </span>
                </button>
              )}
              {filteredCouncilMembers.map((member, idx) => {
                const slotIdx = councilAllOffset + idx;
                const hl = isCouncilZone && councilIdx === slotIdx;
                const subFallbackLabel = t('quick_collab_approval.kind_sub');
                const readableAlias = formatQuickCollabSessionDisplayName(
                  member.sessionKey,
                  member.effectiveAlias,
                  null,
                  subFallbackLabel,
                  member.serverId,
                ) || subFallbackLabel;
                return (
                  <button
                    key={member.slotId + ':' + member.sessionKey}
                    type="button"
                    role="option"
                    aria-selected={hl ? 'true' : 'false'}
                    data-council-hl={hl ? 'true' : undefined}
                    data-testid={`at-picker-council-member-${member.slotId}`}
                    class={`at-picker-council-row${hl ? ' is-active' : ''}`}
                    title={`@${readableAlias}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => {
                      setFocusZone('council');
                      setCouncilIdx(slotIdx);
                    }}
                    onClick={() => onSelectCouncilMember?.(member)}
                  >
                    <span class={`quick-collab-dot${member.online ? ' is-online' : ''}`} aria-hidden="true" />
                    <span class="at-picker-council-badge">{t('advisoryCouncil.member_badge')}</span>
                    <span class="at-picker-council-label">@{readableAlias}</span>
                    {member.agentType && <span class="at-picker-council-meta">{member.agentType}</span>}
                  </button>
                );
              })}
            </div>
            <div class="quick-collab-strip-divider" aria-hidden="true" />
          </>
        )}
        {chooserCategories.map((opt, idx) => {
          const hl = !isQuickZone && !isCouncilZone && activeNavigationIndex === idx;
          return (
            <div
              key={opt.id}
              role="option"
              aria-selected={hl ? 'true' : 'false'}
              data-hl={hl ? 'true' : undefined}
              style={hl ? categoryHighlightStyle : categoryStyle}
              onClick={() => {
                setCategory(opt.id);
                setHighlightIdx(0);
                if (opt.id === 'team') setTeamRoundsIdx(0);
              }}
              onMouseEnter={() => {
                setFocusZone('categories');
                setHighlightIdx(idx);
              }}
            >
              <span style={{ fontSize: 16 }}>{opt.icon}</span>
              <span style={{ fontWeight: 500 }}>{t(opt.titleKey)}</span>
              <span style={dimStyle}>{t(opt.descKey)}</span>
            </div>
          );
        })}
      </div>
    );
  }

  // ── Aliases list ──
  if (category === 'aliases') {
    return (
      <div ref={containerRef} class="at-picker" style={containerStyle}>
        <AtPickerBackButton
          label={t('p2p.picker.back')}
          onClick={() => returnToChooser(chooserIndexFor('aliases'))}
        />
        <div style={groupLabelStyle}>
          {t('alias.category')} {query ? `— "${query}"` : ''}
        </div>
        {aliasResults.length === 0 && (
          <div style={{ ...itemStyle, color: 'var(--light-text-muted, #64748b)', justifyContent: 'center' }}>
            {query ? t('alias.no_results') : t('alias.empty')}
          </div>
        )}
        <div role="listbox" aria-label={t('alias.category')}>
          {aliasResults.map((a, idx) => {
            const hl = idx === activeNavigationIndex;
            return (
              <div
                key={a.name}
                role="option"
                aria-selected={hl ? 'true' : 'false'}
                data-hl={hl ? 'true' : undefined}
                style={hl ? itemHighlightStyle : itemStyle}
                onClick={() => onSelectAlias?.(a.name)}
                onMouseEnter={() => setHighlightIdx(idx)}
              >
                <span style={{ fontWeight: 500, color: 'var(--light-text, #e2e8f0)' }}>{a.name}</span>
                {a.description ? <span style={dimStyle}>{a.description}</span> : null}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  // ── Machines list ── Online state is informational; every row is selectable.
  if (category === 'machines') {
    return (
      <div ref={containerRef} class="at-picker" style={containerStyle}>
        <AtPickerBackButton
          label={t('p2p.picker.back')}
          onClick={() => returnToChooser(chooserIndexFor('machines'))}
        />
        <div style={groupLabelStyle}>
          {t('machine.category')} {query ? `— "${query}"` : ''}
        </div>
        {machineGroups.length > 0 && (
          <div class="controlled-nodes-group-filter controls-machine-group-filter" role="tablist" aria-label={t('controlled_nodes.group_filter_label')}>
            <MachineGroupTabs
              machines={machineAll}
              group={activeMachineGroup}
              onSelect={(nextGroup) => {
                setMachineGroup(nextGroup);
                setHighlightIdx(0);
              }}
              testIdPrefix="at-machine-group"
              preventBlur
            />
          </div>
        )}
        {machineResults.length === 0 && (
          <div style={{ ...itemStyle, color: 'var(--light-text-muted, #64748b)', justifyContent: 'center' }}>
            {query ? t('machine.no_results') : (machineAll.length > 0 ? t('controlled_nodes.team_machines_empty') : t('machine.empty'))}
          </div>
        )}
        <div role="listbox" aria-label={t('machine.category')}>
          {machineResults.map(({ machine: m, isOtherGroup, groupLabels }, idx) => {
            const hl = idx === activeNavigationIndex;
            const otherGroupLabel = isOtherGroup ? formatOtherGroupBadge(groupLabels, t) : null;
            return (
              <div
                key={m.serverId}
                role="option"
                aria-selected={hl ? 'true' : 'false'}
                data-hl={hl ? 'true' : undefined}
                data-other-group={isOtherGroup ? 'true' : undefined}
                style={hl ? itemHighlightStyle : itemStyle}
                onClick={() => {
                  if (!m.nodeId) return;
                  if (m.capabilities !== undefined) onSelectMachine?.(m.nodeId, m.displayName, m.capabilities);
                  else onSelectMachine?.(m.nodeId, m.displayName);
                }}
                onMouseEnter={() => setHighlightIdx(idx)}
              >
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: '50%',
                    flexShrink: 0,
                    background: m.online ? 'var(--light-success, #22c55e)' : 'var(--light-text-muted, #64748b)',
                  }}
                  title={m.online ? undefined : t('machine.offline')}
                />
                <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: '1 1 auto', overflow: 'hidden' }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                    <span style={{ fontWeight: 500, color: 'var(--light-text, #e2e8f0)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.displayName}</span>
                    <span style={dimStyle}>{m.nodeId ?? MACHINE_IDENTITY_UNAVAILABLE}</span>
                    {!m.online && <span style={dimStyle}>{t('machine.offline_hint')}</span>}
                    {otherGroupLabel && (
                      <span
                        class="controlled-node-other-group-badge"
                        data-testid={`at-picker-other-group-${m.serverId}`}
                        title={otherGroupLabel}
                      >
                        {otherGroupLabel}
                      </span>
                    )}
                  </span>
                  {m.remark && (
                    <span
                      class="server-remark-subtitle"
                      title={m.remark}
                      style={{ fontSize: 10.5, color: 'var(--light-text-muted, #94a3b8)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%' }}
                    >
                      {m.remark}
                    </span>
                  )}
                </span>
              </div>
            );
          })}
        </div>
        {machineGroups.length > 0 && (
          <div style={{ ...dimStyle, padding: '4px 12px 6px' }}>
            ↑↓ · ◂▸ {t('controlled_nodes.group_filter_label')} · ⏎
          </div>
        )}
      </div>
    );
  }

  // ── Servers list ── FULL daemon hosts for cross-server collaboration.
  if (category === 'servers') {
    return (
      <div ref={containerRef} class="at-picker" style={containerStyle}>
        <AtPickerBackButton
          label={t('p2p.picker.back')}
          onClick={() => returnToChooser(chooserIndexFor('servers'))}
        />
        <div style={groupLabelStyle}>
          {t('server_ref.category')} {query ? `— "${query}"` : ''}
        </div>
        {serverResults.length === 0 && (
          <div style={{ ...itemStyle, color: 'var(--light-text-muted, #64748b)', justifyContent: 'center' }}>
            {query || serverAll.length > 0 ? t('server_ref.no_results') : t('server_ref.empty')}
          </div>
        )}
        <div role="listbox" aria-label={t('server_ref.category')}>
          {serverResults.map((s, idx) => {
            const hl = idx === activeNavigationIndex;
            const isCurrent = Boolean(serverId && s.serverId === serverId);
            return (
              <div
                key={s.serverId}
                role="option"
                aria-selected={hl ? 'true' : 'false'}
                data-hl={hl ? 'true' : undefined}
                data-testid={`at-picker-server-${s.serverId}`}
                style={hl ? itemHighlightStyle : itemStyle}
                onClick={() => onSelectServer?.(s)}
                onMouseEnter={() => setHighlightIdx(idx)}
              >
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: '50%',
                    flexShrink: 0,
                    background: s.online ? 'var(--light-success, #22c55e)' : 'var(--light-text-muted, #64748b)',
                  }}
                  title={s.online ? undefined : t('server_ref.offline_hint')}
                />
                <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: '1 1 auto', overflow: 'hidden' }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                    <span style={{ fontWeight: 500, color: 'var(--light-text, #e2e8f0)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.name}</span>
                    <span style={dimStyle}>{s.serverId}</span>
                    {isCurrent && (
                      <span
                        class="controlled-node-other-group-badge"
                        data-testid={`at-picker-server-current-${s.serverId}`}
                      >
                        {t('server_ref.current_badge')}
                      </span>
                    )}
                    {!s.online && <span style={dimStyle}>{t('server_ref.offline_hint')}</span>}
                  </span>
                  {s.remark && (
                    <span
                      class="server-remark-subtitle"
                      title={s.remark}
                      style={{ fontSize: 10.5, color: 'var(--light-text-muted, #94a3b8)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%' }}
                    >
                      {s.remark}
                    </span>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  if (category === 'skills') {
    return (
      <div ref={containerRef} class="at-picker" style={containerStyle}>
        <AtPickerBackButton
          label={t('p2p.picker.back')}
          onClick={() => returnToChooser(chooserIndexFor('skills'))}
        />
        <div style={groupLabelStyle}>{t('skill.category')} {query ? `— "${query}"` : ''}</div>
        {filteredSkills.length === 0 && (
          <div style={{ ...itemStyle, color: 'var(--light-text-muted, #64748b)', justifyContent: 'center' }}>
            {query ? t('skill.no_results') : t('skill.empty')}
          </div>
        )}
        <div role="listbox" aria-label={t('skill.category')}>
          {filteredSkills.map((skill, idx) => {
            const hl = idx === activeNavigationIndex;
            return (
              <div
                key={`${skill.name}:${skill.source ?? skill.sourceUrl ?? ''}`}
                role="option"
                aria-selected={hl ? 'true' : 'false'}
                data-hl={hl ? 'true' : undefined}
                style={hl ? itemHighlightStyle : itemStyle}
                onClick={() => onSelectSkill?.(skill)}
                onMouseEnter={() => setHighlightIdx(idx)}
                title={skill.description || undefined}
              >
                <span style={{ fontWeight: 500, color: 'var(--light-text, #e2e8f0)' }}>{agentSkillDisplayTitle(skill)}</span>
                <span style={dimStyle}>{agentSkillSourceLabel(skill)}</span>
                {skill.description ? <span style={dimStyle}>{skill.description}</span> : null}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  // ── Team discussion: combo rows only (↑↓) + rounds (←→) ──
  if (category === 'team') {
    const teamRounds = CONFIG_ROUNDS_OPTIONS[teamRoundsIdx];
    return (
      <div ref={containerRef} class="at-picker" style={containerStyle}>
        <AtPickerBackButton
          label={t('p2p.picker.back')}
          onClick={() => returnToChooser(chooserIndexFor('team'))}
        />
        <div style={groupLabelStyle}>
          {t('p2p.picker.team')} · {t('p2p.settings_rounds')}: ◂ {teamRounds} ▸
        </div>
        <div role="listbox" aria-label={t('p2p.picker.team')}>
          {teamComboOptions.map((key, idx) => {
            const adjustedIdx = idx;
            const hl = adjustedIdx === activeNavigationIndex;
            return (
              <div
                key={key}
                role="option"
                aria-selected={hl ? 'true' : 'false'}
                data-hl={hl ? 'true' : undefined}
                style={hl ? itemHighlightStyle : itemStyle}
                onClick={() => onLaunchTeam?.(key, teamRounds)}
                onMouseEnter={() => setHighlightIdx(adjustedIdx)}
              >
                <span style={{ fontWeight: 500 }}>{teamOptionLabel(key)}</span>
              </div>
            );
          })}
        </div>
        <div style={{ ...dimStyle, padding: '4px 12px 6px' }}>↑↓ · ◂▸ {t('p2p.settings_rounds')} · ⏎</div>
      </div>
    );
  }

  // ── Files list ──
  if (category === 'files') {
    return (
      <div ref={containerRef} class="at-picker" style={containerStyle}>
        <AtPickerBackButton
          label={t('p2p.picker.back')}
          onClick={() => returnToChooser(chooserIndexFor('files'))}
        />
        <div style={groupLabelStyle}>
          {t('p2p.picker.files')} {query ? `— "${query}"` : `— ${t('p2p.picker.type_to_search')}`}
        </div>
        {fileResults.length === 0 && query && (
          <div style={{ ...itemStyle, color: 'var(--light-text-muted, #64748b)', justifyContent: 'center' }}>
            {query.length < 2 ? t('p2p.picker.keep_typing') : t('p2p.picker.no_files_found')}
          </div>
        )}
        <div role="listbox" aria-label={t('p2p.picker.files')}>
          {fileResults.map((f, idx) => {
            const hl = idx === activeNavigationIndex;
            return (
              <div
                key={f.path}
                role="option"
                aria-selected={hl ? 'true' : 'false'}
                data-hl={hl ? 'true' : undefined}
                style={hl ? itemHighlightStyle : itemStyle}
                onClick={() => onSelectFile(f.path)}
                onMouseEnter={() => setHighlightIdx(idx)}
              >
                <span style={{ fontWeight: 500, color: 'var(--light-text, #e2e8f0)' }}>{f.basename}</span>
                <span style={dimStyle}>{f.dir}</span>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  // ── Agents list ──
  return (
    <div ref={containerRef} class="at-picker" style={containerStyle}>
      <AtPickerBackButton
        label={t('p2p.picker.back')}
        onClick={() => returnToChooser(0)}
      />
      <div style={groupLabelStyle}>{t('delegation.picker.agents')}</div>
      {delegateAgents.length === 0 && (
        <div style={{ ...itemStyle, color: 'var(--light-text-muted, #64748b)', justifyContent: 'center' }}>{t('p2p.picker.no_agents_available')}</div>
      )}

      <div role="listbox" aria-label={t('delegation.picker.agents')}>
        {/* Individual delegation agents only. */}
        {delegateAgents.map((a, idx) => {
          const hl = idx === activeNavigationIndex;
          const disabled = !!a.disabled;
          return (
            <div
              key={a.session}
              role="option"
              aria-selected={hl && !disabled ? 'true' : 'false'}
              data-hl={hl ? 'true' : undefined}
              aria-disabled={disabled ? 'true' : undefined}
              style={{
                ...(hl ? itemHighlightStyle : itemStyle),
                ...(disabled ? { color: 'var(--light-text-muted, #64748b)', cursor: 'not-allowed', opacity: 0.65 } : {}),
              }}
              onClick={() => {
                if (!disabled) onSelectDelegateAgent(a.session);
              }}
              onMouseEnter={() => setHighlightIdx(idx)}
            >
              <span style={{ fontWeight: 500 }}>{a.shortName}</span>
              <span style={dimStyle}>{a.agentType}</span>
              {a.busy && <span style={busyDotStyle} title={t('p2p.picker.busy')} />}
            </div>
          );
        })}
      </div>
    </div>
  );
}
