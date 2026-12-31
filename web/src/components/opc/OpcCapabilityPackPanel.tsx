import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { AGENT_SKILLS_ACTION, type AgentSkillEntry } from '@shared/agent-skills.js';
import type { AgentMcpServerEntry } from '@shared/agent-mcp.js';
import {
  OPC_CAPABILITY_BLUEPRINT_IDS,
  OPC_CAPABILITY_BLUEPRINT_ID_LIST,
  getOpcCapabilityPack,
  groupOpcSkillsBySource,
  isOpcMcpConfigured,
  isOpcSkillInstalled,
  type OpcCapabilityBlueprintId,
  type OpcRecommendedMcp,
  type OpcRecommendedSkill,
} from '@shared/opc-capability-packs.js';
import { listAgentSkills, runAgentSkills } from '../../api/agent-skills.js';
import { listAgentMcp } from '../../api/agent-mcp.js';
import { notifyOpcSkillsChanged } from '../../stores/opc-hub-store.js';

export interface OpcCapabilityPackPanelProps {
  /** Machine id used to inspect live skills/MCP state and execute installs. */
  serverId?: string;
  /** Initially active industry blueprint pack. */
  initialBlueprintId?: OpcCapabilityBlueprintId;
  /** Fired whenever the user picks a different industry pack. */
  onBlueprintChange?: (id: OpcCapabilityBlueprintId) => void;
  /** Opens the full skills marketplace drawer/panel when provided. */
  onOpenSkillsMarket?: () => void;
  /** Opens MCP configuration prefilled with the recommended registry query. */
  onConfigureMcp?: (query: string, mcp: OpcRecommendedMcp) => void;
  /** Asks the lead/general manager session to help configure an external MCP tool. */
  onAskLeadToConfigureMcp?: (prompt: string, mcp: OpcRecommendedMcp) => void;
}

interface FailedSkillItem {
  source: string;
  name: string;
  error?: string;
}

interface SkillsState {
  serverId: string | undefined;
  items: AgentSkillEntry[];
  loaded: boolean;
  loading: boolean;
  error: boolean;
}

interface McpState {
  serverId: string | undefined;
  items: AgentMcpServerEntry[];
  loading: boolean;
  error: boolean;
}

interface InstallNotice {
  succeeded: number;
  failed: number;
  tone: 'success' | 'warning' | 'error';
}

function skillKey(skill: Pick<OpcRecommendedSkill, 'source' | 'name'>): string {
  return `${skill.source}\0${skill.name}`;
}

/**
 * Standalone OPC 2.0 industry capability pack panel: lets owners switch
 * industry blueprints, install missing core skills in one click (skipping
 * already-installed skills and isolating per-source failures), and connect
 * recommended external MCP tools with zero friction.
 */
export function OpcCapabilityPackPanel({
  serverId,
  initialBlueprintId = OPC_CAPABILITY_BLUEPRINT_IDS.GENERAL_OWNER,
  onBlueprintChange,
  onOpenSkillsMarket,
  onConfigureMcp,
  onAskLeadToConfigureMcp,
}: OpcCapabilityPackPanelProps) {
  const { t } = useTranslation();
  const [blueprintId, setBlueprintId] = useState<OpcCapabilityBlueprintId>(initialBlueprintId);
  const [skillsState, setSkillsState] = useState<SkillsState>({
    serverId,
    items: [],
    loaded: false,
    loading: Boolean(serverId),
    error: false,
  });
  const [mcpState, setMcpState] = useState<McpState>({
    serverId,
    items: [],
    loading: Boolean(serverId),
    error: false,
  });
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [failedSkills, setFailedSkills] = useState<FailedSkillItem[]>([]);
  const [notice, setNotice] = useState<InstallNotice | null>(null);

  const mountedRef = useRef(true);
  const activeServerIdRef = useRef(serverId);
  activeServerIdRef.current = serverId;
  const activeBlueprintRef = useRef(blueprintId);
  activeBlueprintRef.current = blueprintId;
  const skillsGenRef = useRef(0);
  const mcpGenRef = useRef(0);
  const serverVisitGenRef = useRef(0);
  const installRunRef = useRef(0);
  const noticeGenRef = useRef(0);

  useEffect(() => () => {
    mountedRef.current = false;
    skillsGenRef.current += 1;
    mcpGenRef.current += 1;
    serverVisitGenRef.current += 1;
    installRunRef.current += 1;
    noticeGenRef.current += 1;
  }, []);

  useEffect(() => {
    setBlueprintId(initialBlueprintId);
    noticeGenRef.current += 1;
    setFailedSkills([]);
    setNotice(null);
  }, [initialBlueprintId]);

  const loadSkills = useCallback(async (targetServerId: string | undefined) => {
    const gen = ++skillsGenRef.current;
    const visitGen = serverVisitGenRef.current;
    if (!targetServerId) {
      setSkillsState({ serverId: undefined, items: [], loaded: false, loading: false, error: false });
      return;
    }
    setSkillsState((prev) => ({
      serverId: targetServerId,
      items: prev.serverId === targetServerId ? prev.items : [],
      loaded: prev.serverId === targetServerId ? prev.loaded : false,
      loading: true,
      error: false,
    }));
    try {
      const items = await listAgentSkills(targetServerId);
      if (
        !mountedRef.current
        || skillsGenRef.current !== gen
        || serverVisitGenRef.current !== visitGen
        || activeServerIdRef.current !== targetServerId
      ) {
        return;
      }
      setSkillsState({ serverId: targetServerId, items, loaded: true, loading: false, error: false });
    } catch {
      if (
        !mountedRef.current
        || skillsGenRef.current !== gen
        || serverVisitGenRef.current !== visitGen
        || activeServerIdRef.current !== targetServerId
      ) {
        return;
      }
      setSkillsState({ serverId: targetServerId, items: [], loaded: false, loading: false, error: true });
    }
  }, []);

  const loadMcp = useCallback(async (targetServerId: string | undefined) => {
    const gen = ++mcpGenRef.current;
    const visitGen = serverVisitGenRef.current;
    if (!targetServerId) {
      setMcpState({ serverId: undefined, items: [], loading: false, error: false });
      return;
    }
    setMcpState((prev) => ({
      serverId: targetServerId,
      items: prev.serverId === targetServerId ? prev.items : [],
      loading: true,
      error: false,
    }));
    try {
      const result = await listAgentMcp(targetServerId);
      if (
        !mountedRef.current
        || mcpGenRef.current !== gen
        || serverVisitGenRef.current !== visitGen
        || activeServerIdRef.current !== targetServerId
      ) {
        return;
      }
      setMcpState({ serverId: targetServerId, items: result.servers, loading: false, error: false });
    } catch {
      if (
        !mountedRef.current
        || mcpGenRef.current !== gen
        || serverVisitGenRef.current !== visitGen
        || activeServerIdRef.current !== targetServerId
      ) {
        return;
      }
      setMcpState({ serverId: targetServerId, items: [], loading: false, error: true });
    }
  }, []);

  useEffect(() => {
    serverVisitGenRef.current += 1;
    installRunRef.current += 1;
    noticeGenRef.current += 1;
    setFailedSkills([]);
    setNotice(null);
    setBusyKey(null);
    void loadSkills(serverId);
    void loadMcp(serverId);
  }, [serverId, loadSkills, loadMcp]);

  const pack = useMemo(() => getOpcCapabilityPack(blueprintId), [blueprintId]);
  const visibleSkills = skillsState.serverId === serverId ? skillsState.items : [];
  const visibleMcps = mcpState.serverId === serverId ? mcpState.items : [];

  const installedSkillKeys = useMemo(() => {
    const set = new Set<string>();
    if (!serverId) return set;
    for (const skill of pack.skills) {
      if (isOpcSkillInstalled(skill, visibleSkills)) {
        set.add(skillKey(skill));
      }
    }
    return set;
  }, [pack.skills, serverId, visibleSkills]);

  const missingSkills = useMemo(
    () => pack.skills.filter((skill) => !installedSkillKeys.has(skillKey(skill))),
    [pack.skills, installedSkillKeys],
  );

  const failedByKey = useMemo(() => {
    const map = new Map<string, FailedSkillItem>();
    for (const item of failedSkills) {
      const key = skillKey(item);
      if (!installedSkillKeys.has(key)) {
        map.set(key, item);
      }
    }
    return map;
  }, [failedSkills, installedSkillKeys]);

  const retryableSkills = useMemo(
    () => missingSkills.filter((skill) => failedByKey.has(skillKey(skill))),
    [missingSkills, failedByKey],
  );

  const selectBlueprint = (nextId: OpcCapabilityBlueprintId) => {
    if (nextId === blueprintId) return;
    noticeGenRef.current += 1;
    setBlueprintId(nextId);
    setFailedSkills([]);
    setNotice(null);
    onBlueprintChange?.(nextId);
  };

  const skillsReady = Boolean(serverId)
    && skillsState.serverId === serverId
    && skillsState.loaded
    && !skillsState.loading
    && !skillsState.error;
  const canInstall = skillsReady && busyKey === null;

  const installSkills = async (
    targetSkills: readonly OpcRecommendedSkill[],
    modeKey: string,
  ) => {
    const targetServerId = serverId;
    const targetBlueprint = blueprintId;
    if (!targetServerId || !skillsReady || busyKey !== null) return;

    const pending = targetSkills.filter((skill) => !isOpcSkillInstalled(skill, visibleSkills));
    if (pending.length === 0) return;

    const visitGen = serverVisitGenRef.current;
    const runId = ++installRunRef.current;
    const noticeGen = ++noticeGenRef.current;
    const groups = groupOpcSkillsBySource(pending);
    setBusyKey(modeKey);
    setNotice(null);

    let latestInstalled = visibleSkills;
    let succeededCount = 0;
    const nextFailures: FailedSkillItem[] = [];
    const succeededKeys = new Set<string>();

    try {
      // Run per-source sequentially so the daemon never rejects overlapping adds with BUSY.
      for (const group of groups) {
        let resultOk = false;
        let resultError: string | undefined;
        try {
          const response = await runAgentSkills(targetServerId, {
            action: AGENT_SKILLS_ACTION.ADD,
            source: group.source,
            names: group.names,
          });
          resultOk = Boolean(response.ok);
          resultError = response.error;
          const sameVisit = mountedRef.current
            && serverVisitGenRef.current === visitGen
            && activeServerIdRef.current === targetServerId;
          if (response.skills && sameVisit) {
            latestInstalled = response.skills;
            // Bump skills generation only within the same visit so stale responses after A -> B -> A cannot overwrite fresh state.
            skillsGenRef.current += 1;
            setSkillsState({ serverId: targetServerId, items: response.skills, loaded: true, loading: false, error: false });
          }
        } catch {
          resultOk = false;
        }

        if (resultOk) {
          succeededCount += group.names.length;
          for (const name of group.names) {
            succeededKeys.add(`${group.source}\0${name}`);
          }
        } else {
          for (const name of group.names) {
            nextFailures.push({ source: group.source, name, error: resultError });
          }
        }
      }

      const stillSameVisit = mountedRef.current
        && serverVisitGenRef.current === visitGen
        && activeServerIdRef.current === targetServerId;

      if (!stillSameVisit) {
        // Reconcile live disk state via a guarded reload if the user returned to this server in a later visit.
        if (mountedRef.current && activeServerIdRef.current === targetServerId && succeededCount > 0) {
          void loadSkills(targetServerId);
        }
        return;
      }

      if (noticeGenRef.current !== noticeGen || activeBlueprintRef.current !== targetBlueprint) {
        return;
      }

      setFailedSkills((prev) => {
        const merged = new Map<string, FailedSkillItem>();
        // Keep failures from unrelated skills when installing a single item.
        if (modeKey.startsWith('single:')) {
          for (const item of prev) {
            const key = skillKey(item);
            if (!succeededKeys.has(key)) merged.set(key, item);
          }
        }
        for (const item of nextFailures) {
          merged.set(skillKey(item), item);
        }
        return Array.from(merged.values()).filter(
          (item) => !isOpcSkillInstalled(item, latestInstalled),
        );
      });

      const tone: InstallNotice['tone'] = nextFailures.length === 0
        ? 'success'
        : succeededCount > 0
          ? 'warning'
          : 'error';
      setNotice({ succeeded: succeededCount, failed: nextFailures.length, tone });
      if (succeededCount > 0) {
        notifyOpcSkillsChanged(targetServerId);
      }
    } finally {
      if (
        mountedRef.current
        && installRunRef.current === runId
        && serverVisitGenRef.current === visitGen
        && activeServerIdRef.current === targetServerId
      ) {
        setBusyKey(null);
      }
    }
  };

  return (
    <section class="opc-cap-panel" data-testid="opc-capability-pack-panel" aria-label={t('opcCapabilities.title')}>
      <header class="opc-cap-header">
        <div class="opc-cap-header-copy">
          <h2 class="opc-cap-title">{t('opcCapabilities.title')}</h2>
          <p class="opc-cap-subtitle">{t('opcCapabilities.subtitle')}</p>
        </div>
        {onOpenSkillsMarket ? (
          <button
            type="button"
            class="opc-cap-btn opc-cap-btn-ghost"
            onClick={onOpenSkillsMarket}
          >
            {t('opcCapabilities.actions.browseMarket')}
          </button>
        ) : null}
      </header>

      <div
        class="opc-cap-switcher"
        role="tablist"
        aria-label={t('opcCapabilities.switcherLabel')}
      >
        {OPC_CAPABILITY_BLUEPRINT_ID_LIST.map((id) => {
          const item = getOpcCapabilityPack(id);
          const selected = id === blueprintId;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={selected}
              data-blueprint-id={id}
              class={`opc-cap-tab${selected ? ' is-active' : ''}`}
              onClick={() => selectBlueprint(id)}
            >
              {t(item.titleKey)}
            </button>
          );
        })}
      </div>

      <p class="opc-cap-pack-summary">{t(pack.summaryKey)}</p>

      {!serverId ? (
        <div class="opc-cap-alert opc-cap-alert-info" role="status">
          <span>{t('opcCapabilities.states.noServer')}</span>
        </div>
      ) : null}

      <div class="opc-cap-section" aria-labelledby="opc-cap-skills-heading">
        <div class="opc-cap-section-head">
          <div class="opc-cap-section-title-group">
            <h3 id="opc-cap-skills-heading" class="opc-cap-section-title">
              {t('opcCapabilities.sections.skillsTitle')}
            </h3>
            <span class="opc-cap-section-count" data-testid="opc-cap-skills-progress">
              {t('opcCapabilities.sections.skillsProgress', {
                installed: installedSkillKeys.size,
                total: pack.skills.length,
              })}
            </span>
          </div>
          <div class="opc-cap-section-actions">
            {retryableSkills.length > 0 ? (
              <button
                type="button"
                class="opc-cap-btn opc-cap-btn-warning"
                data-testid="opc-cap-retry-failed"
                disabled={!canInstall}
                onClick={() => void installSkills(retryableSkills, 'retry-failed')}
              >
                {busyKey === 'retry-failed'
                  ? t('opcCapabilities.actions.installing')
                  : t('opcCapabilities.actions.retryFailed', { count: retryableSkills.length })}
              </button>
            ) : null}
            <button
              type="button"
              class="opc-cap-btn opc-cap-btn-primary"
              data-testid="opc-cap-install-missing"
              disabled={!canInstall || missingSkills.length === 0}
              onClick={() => void installSkills(missingSkills, 'batch')}
            >
              {busyKey === 'batch'
                ? t('opcCapabilities.actions.installing')
                : skillsReady && missingSkills.length === 0
                  ? t('opcCapabilities.actions.allInstalled')
                  : t('opcCapabilities.actions.installMissing', { count: missingSkills.length })}
            </button>
          </div>
        </div>

        {skillsState.error ? (
          <div class="opc-cap-alert opc-cap-alert-error" role="alert">
            <span>{t('opcCapabilities.states.skillsLoadError')}</span>
            <button
              type="button"
              class="opc-cap-btn opc-cap-btn-link"
              onClick={() => void loadSkills(serverId)}
            >
              {t('opcCapabilities.actions.retry')}
            </button>
          </div>
        ) : null}

        {notice ? (
          <div
            class={`opc-cap-alert opc-cap-alert-${notice.tone}`}
            role={notice.tone === 'success' ? 'status' : 'alert'}
            data-testid="opc-cap-install-notice"
          >
            <span>
              {notice.tone === 'success'
                ? t('opcCapabilities.notices.installSuccess', { count: notice.succeeded })
                : notice.tone === 'warning'
                  ? t('opcCapabilities.notices.installPartial', {
                    succeeded: notice.succeeded,
                    failed: notice.failed,
                  })
                  : t('opcCapabilities.notices.installFailed', { count: notice.failed })}
            </span>
          </div>
        ) : null}

        <div class="opc-cap-grid" data-testid="opc-cap-skills-grid">
          {pack.skills.map((skill) => {
            const key = skillKey(skill);
            const installed = installedSkillKeys.has(key);
            const failure = failedByKey.get(key);
            const isInstallingThis = busyKey === `single:${key}`;
            return (
              <article
                key={key}
                class={`opc-cap-card${installed ? ' is-ready' : failure ? ' is-failed' : ''}`}
                data-skill-id={skill.id}
              >
                <div class="opc-cap-card-head">
                  <h4 class="opc-cap-card-title">{t(skill.titleKey)}</h4>
                  <span class={`opc-cap-badge${installed ? ' is-ready' : failure ? ' is-failed' : ' is-pending'}`}>
                    {installed
                      ? t('opcCapabilities.status.installed')
                      : failure
                        ? t('opcCapabilities.status.failed')
                        : t('opcCapabilities.status.pending')}
                  </span>
                </div>
                <p class="opc-cap-card-summary">{t(skill.summaryKey)}</p>
                <div class="opc-cap-card-foot">
                  <code class="opc-cap-source">{skill.source}</code>
                  {installed ? (
                    <span class="opc-cap-ready-mark">{t('opcCapabilities.status.ready')}</span>
                  ) : (
                    <button
                      type="button"
                      class="opc-cap-btn opc-cap-btn-secondary"
                      disabled={!canInstall}
                      onClick={() => void installSkills([skill], `single:${key}`)}
                    >
                      {isInstallingThis
                        ? t('opcCapabilities.actions.installing')
                        : failure
                          ? t('opcCapabilities.actions.retry')
                          : t('opcCapabilities.actions.installOne')}
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </div>

      <div class="opc-cap-section" aria-labelledby="opc-cap-mcps-heading">
        <div class="opc-cap-section-head">
          <div class="opc-cap-section-title-group">
            <h3 id="opc-cap-mcps-heading" class="opc-cap-section-title">
              {t('opcCapabilities.sections.mcpsTitle')}
            </h3>
            <span class="opc-cap-section-count">
              {t('opcCapabilities.sections.mcpsSubtitle')}
            </span>
          </div>
        </div>

        {mcpState.error ? (
          <div class="opc-cap-alert opc-cap-alert-error" role="alert">
            <span>{t('opcCapabilities.states.mcpLoadError')}</span>
            <button
              type="button"
              class="opc-cap-btn opc-cap-btn-link"
              onClick={() => void loadMcp(serverId)}
            >
              {t('opcCapabilities.actions.retry')}
            </button>
          </div>
        ) : null}

        <div class="opc-cap-grid" data-testid="opc-cap-mcps-grid">
          {pack.mcps.map((mcp) => {
            const configured = Boolean(serverId) && isOpcMcpConfigured(mcp, visibleMcps);
            return (
              <article
                key={mcp.id}
                class={`opc-cap-card${configured ? ' is-ready' : ''}`}
                data-mcp-id={mcp.id}
              >
                <div class="opc-cap-card-head">
                  <h4 class="opc-cap-card-title">{t(mcp.titleKey)}</h4>
                  <span class={`opc-cap-badge${configured ? ' is-ready' : ' is-pending'}`}>
                    {configured
                      ? t('opcCapabilities.status.configured')
                      : t('opcCapabilities.status.notConfigured')}
                  </span>
                </div>
                <p class="opc-cap-card-summary">{t(mcp.summaryKey)}</p>
                <div class="opc-cap-card-meta">
                  <code class="opc-cap-source">{mcp.registryQuery}</code>
                  {mcp.requiresAuth ? (
                    <span class="opc-cap-auth-tag">{t('opcCapabilities.status.authRequired')}</span>
                  ) : null}
                </div>
                <div class="opc-cap-card-actions">
                  <button
                    type="button"
                    class="opc-cap-btn opc-cap-btn-secondary"
                    onClick={() => onConfigureMcp?.(mcp.registryQuery, mcp)}
                  >
                    {t('opcCapabilities.actions.configureMcp')}
                  </button>
                  <button
                    type="button"
                    class="opc-cap-btn opc-cap-btn-ghost"
                    onClick={() => onAskLeadToConfigureMcp?.(t(mcp.setupPromptKey), mcp)}
                  >
                    {t('opcCapabilities.actions.askLeadToConfigure')}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      </div>
    </section>
  );
}
