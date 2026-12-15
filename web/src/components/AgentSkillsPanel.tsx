import { Fragment } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  AGENT_SKILLS_ACTION,
  AGENT_SKILLS_DIRECTORY,
  AGENT_SKILLS_ERROR,
  AGENT_SKILLS_FEATURED_CATALOG,
  AGENT_SKILLS_FEATURED_CATEGORY,
  groupAgentSkillSelectionsBySource,
  isAgentSkillSource,
  type AgentSkillAuditVerdict,
  type AgentSkillEntry,
  type AgentSkillFeaturedCategory,
  type AgentSkillFeaturedEntry,
  type AgentSkillSearchResult,
} from '@shared/agent-skills.js';
import {
  agentSkillDisplayTitle,
  deduplicateAgentSkills,
  parseAgentSkillSearchQuery,
} from '@shared/agent-skill-references.js';
import {
  auditAgentSkills,
  listAgentSkills,
  runAgentSkills,
  searchAgentSkillsDirectory,
  type AgentSkillsRunResult,
} from '../api/agent-skills.js';
import { useDaemonMachines, useMachineTargets } from '../hooks/useDaemonMachines.js';
import { MachineSelect, MachineTargets } from './MachinePicker.js';

interface Props {
  /** The machine the panel opens on. */
  serverId?: string;
  /** Incremented by parent to reload skills for the currently selected machine without remounting. */
  refreshSignal?: number;
}

interface MachineResult extends AgentSkillsRunResult {
  serverId: string;
  source?: string;
  names?: string[];
}

type FeaturedFilter = 'all' | AgentSkillFeaturedCategory;

const FEATURED_FILTERS: readonly FeaturedFilter[] = [
  'all',
  AGENT_SKILLS_FEATURED_CATEGORY.OFFICE,
  AGENT_SKILLS_FEATURED_CATEGORY.AUTOMATION,
  AGENT_SKILLS_FEATURED_CATEGORY.ENGINEERING,
  AGENT_SKILLS_FEATURED_CATEGORY.DESIGN,
];

function featuredKey(entry: { source: string; name: string }): string {
  return `${entry.source}/${entry.name}`;
}

type AuditState =
  | { state: 'loading' }
  | { state: 'ready'; verdicts: AgentSkillAuditVerdict[] }
  | { state: 'unavailable' };

type SkillsSnapshot = {
  machineId: string | undefined;
  items: AgentSkillEntry[];
};

const KNOWN_ERRORS = new Set<string>([...Object.values(AGENT_SKILLS_ERROR), 'forbidden', 'not_found']);
const KNOWN_RISKS = new Set(['safe', 'low', 'medium', 'high', 'critical']);
/** The auditors skills.sh reports, by their product names. */
const AUDITOR_NAMES: Record<string, string> = { ath: 'Gen ATH', socket: 'Socket', snyk: 'Snyk', zeroleaks: 'ZeroLeaks' };

/**
 * Agent Skills are the files in each machine's `~/.agents/skills`, which every
 * agent on that machine already reads. This panel lists them per machine,
 * searches the skills.sh directory with its security audits, and runs the
 * `skills` CLI: install on any set of machines at once, update, remove.
 */
export function AgentSkillsPanel({ serverId, refreshSignal }: Props) {
  const { t } = useTranslation();
  const { machines, onlineMachines, machineName } = useDaemonMachines();
  const { targets, toggle: toggleTarget } = useMachineTargets(serverId);
  const onlineMachineIds = useMemo(
    () => new Set(onlineMachines.map((machine) => machine.id)),
    [onlineMachines],
  );
  const effectiveTargetIds = useMemo(
    () => [...targets].filter((id) => onlineMachineIds.has(id)),
    [targets, onlineMachineIds],
  );
  const effectiveTargets = useMemo(
    () => new Set(effectiveTargetIds),
    [effectiveTargetIds],
  );
  const [machineId, setMachineId] = useState<string | undefined>(serverId);
  const lastRefreshSignalRef = useRef(refreshSignal ?? 0);
  const [skillsSnapshot, setSkillsSnapshot] = useState<SkillsSnapshot>({ machineId: serverId, items: [] });
  const visibleSkills = machineId && skillsSnapshot.machineId === machineId ? skillsSnapshot.items : [];
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [source, setSource] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [results, setResults] = useState<MachineResult[]>([]);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [found, setFound] = useState<AgentSkillSearchResult[] | null>(null);
  const [selected, setSelected] = useState<AgentSkillSearchResult | null>(null);
  const [audit, setAudit] = useState<AuditState | null>(null);
  const [featuredCategory, setFeaturedCategory] = useState<FeaturedFilter>('all');
  const [featuredSelected, setFeaturedSelected] = useState<Set<string>>(() => new Set());
  const mountedRef = useRef(true);
  const currentMachineIdRef = useRef(machineId);
  currentMachineIdRef.current = machineId;
  const loadGenerationRef = useRef(0);
  const searchSeqRef = useRef(0);
  const chooseSeqRef = useRef(0);

  useEffect(() => () => {
    mountedRef.current = false;
    loadGenerationRef.current += 1;
    searchSeqRef.current += 1;
    chooseSeqRef.current += 1;
  }, []);

  useEffect(() => {
    setMachineId(serverId);
  }, [serverId]);

  const commitLoadedSkills = useCallback((targetMachineId: string | undefined, nextSkills: AgentSkillEntry[]) => {
    if (!targetMachineId || currentMachineIdRef.current !== targetMachineId) return;
    loadGenerationRef.current += 1;
    setSkillsSnapshot({ machineId: targetMachineId, items: nextSkills });
    setLoadError(false);
    setLoading(false);
  }, []);

  const loadForMachine = useCallback(async (targetMachineId: string | undefined) => {
    const generation = ++loadGenerationRef.current;
    if (!targetMachineId) {
      setSkillsSnapshot({ machineId: undefined, items: [] });
      setLoadError(false);
      setLoading(false);
      return;
    }
    setSkillsSnapshot((prev) => (prev.machineId === targetMachineId ? prev : { machineId: targetMachineId, items: [] }));
    setLoading(true);
    setLoadError(false);
    try {
      const nextSkills = await listAgentSkills(targetMachineId);
      if (loadGenerationRef.current !== generation || currentMachineIdRef.current !== targetMachineId) return;
      setSkillsSnapshot({ machineId: targetMachineId, items: deduplicateAgentSkills(nextSkills) });
    } catch {
      if (loadGenerationRef.current !== generation || currentMachineIdRef.current !== targetMachineId) return;
      setSkillsSnapshot({ machineId: targetMachineId, items: [] });
      setLoadError(true);
    } finally {
      if (loadGenerationRef.current === generation) {
        setLoading(false);
      }
    }
  }, []);

  const load = useCallback(() => loadForMachine(machineId), [loadForMachine, machineId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (refreshSignal === undefined || refreshSignal === lastRefreshSignalRef.current) return;
    lastRefreshSignalRef.current = refreshSignal;
    if (machineId) void load();
  }, [load, machineId, refreshSignal]);


  const errorText = (error?: string) => t(
    `sharedContext.management.agentSkills.errors.${error && KNOWN_ERRORS.has(error) ? error : 'generic'}`,
  );

  /** Run one request on each machine; each machine reports on its own. */
  const runOn = async (
    ids: string[],
    request: Parameters<typeof runAgentSkills>[1],
    label: string,
  ) => {
    setBusy(label);
    setResults([]);
    const operatedOn = new Set(ids);
    try {
      const settled = await Promise.all(ids.map(async (id) => {
        const response = await runAgentSkills(id, request);
        const committed = Boolean(
          response.skills
          && mountedRef.current
          && currentMachineIdRef.current === id,
        );
        if (committed && response.skills) {
          commitLoadedSkills(id, response.skills);
        }
        return {
          result: { serverId: id, ...response } satisfies MachineResult,
          committed,
        };
      }));
      if (!mountedRef.current) return;
      setResults(settled.map((entry) => entry.result));
      const activeMachineId = currentMachineIdRef.current;
      if (!activeMachineId || !operatedOn.has(activeMachineId)) return;
      const current = settled.find((entry) => entry.result.serverId === activeMachineId);
      if (!current?.committed) {
        await loadForMachine(activeMachineId);
      }
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const visibleFeatured = featuredCategory === 'all'
    ? AGENT_SKILLS_FEATURED_CATALOG
    : AGENT_SKILLS_FEATURED_CATALOG.filter((entry) => entry.category === featuredCategory);
  const selectedFeaturedEntries = AGENT_SKILLS_FEATURED_CATALOG.filter(
    (entry) => featuredSelected.has(featuredKey(entry)),
  );

  const isFeaturedInstalled = (entry: AgentSkillFeaturedEntry) => (
    Boolean(machineId)
    && visibleSkills.some((skill) => skill.name === entry.name && (!skill.source || skill.source === entry.source))
  );

  const toggleFeaturedSelection = (entry: AgentSkillFeaturedEntry) => {
    const key = featuredKey(entry);
    setFeaturedSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectFeaturedCategory = () => {
    setFeaturedSelected((prev) => {
      const next = new Set(prev);
      for (const entry of visibleFeatured) next.add(featuredKey(entry));
      return next;
    });
  };

  const selectOfficeSuite = () => {
    setFeaturedSelected((prev) => {
      const next = new Set(prev);
      for (const entry of AGENT_SKILLS_FEATURED_CATALOG) {
        if (entry.category === AGENT_SKILLS_FEATURED_CATEGORY.OFFICE) {
          next.add(featuredKey(entry));
        }
      }
      return next;
    });
  };

  const clearFeaturedSelection = () => {
    setFeaturedSelected(new Set());
  };

  const installFeaturedOne = (entry: AgentSkillFeaturedEntry) => {
    if (effectiveTargetIds.length === 0 || busy !== null) return;
    void runOn(
      effectiveTargetIds,
      { action: AGENT_SKILLS_ACTION.ADD, source: entry.source, names: [entry.name] },
      `install-featured:${featuredKey(entry)}`,
    );
  };

  const installFeaturedBatch = async () => {
    if (selectedFeaturedEntries.length === 0 || effectiveTargetIds.length === 0 || busy !== null) return;
    const groups = groupAgentSkillSelectionsBySource(selectedFeaturedEntries);
    const ids = [...effectiveTargetIds];
    const operatedOn = new Set(ids);
    setBusy('install-featured-batch');
    setResults([]);
    try {
      const settledPerMachine = await Promise.all(ids.map(async (id): Promise<{
        machineId: string;
        machineResults: MachineResult[];
        lastGroupCommitted: boolean;
      }> => {
        const machineResults: MachineResult[] = [];
        let lastGroupCommitted = false;
        for (const group of groups) {
          const response = await runAgentSkills(id, {
            action: AGENT_SKILLS_ACTION.ADD,
            source: group.source,
            names: group.names,
          });
          if (response.skills && mountedRef.current && currentMachineIdRef.current === id) {
            commitLoadedSkills(id, response.skills);
            lastGroupCommitted = true;
          } else {
            lastGroupCommitted = false;
          }
          machineResults.push({
            serverId: id,
            source: group.source,
            names: group.names,
            ...response,
          });
        }
        return { machineId: id, machineResults, lastGroupCommitted };
      }));
      if (!mountedRef.current) return;
      setResults(settledPerMachine.flatMap((entry) => entry.machineResults));
      const activeMachineId = currentMachineIdRef.current;
      if (!activeMachineId || !operatedOn.has(activeMachineId)) return;
      const activeOutcome = settledPerMachine.find((entry) => entry.machineId === activeMachineId);
      if (!activeOutcome?.lastGroupCommitted) {
        await loadForMachine(activeMachineId);
      }
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const search = async () => {
    const text = query.trim();
    if (!text) return;
    const parsed = parseAgentSkillSearchQuery(text);
    const searchQuery = (parsed.onlineQuery || parsed.npxSource || text).slice(0, AGENT_SKILLS_DIRECTORY.QUERY_CHARS);
    const seq = ++searchSeqRef.current;
    chooseSeqRef.current += 1;
    setSearching(true);
    setSearchError(false);
    setSelected(null);
    setAudit(null);
    try {
      const results = await searchAgentSkillsDirectory(searchQuery);
      if (!mountedRef.current || searchSeqRef.current !== seq) return;
      setFound(results);
    } catch {
      if (!mountedRef.current || searchSeqRef.current !== seq) return;
      setFound(null);
      setSearchError(true);
    } finally {
      if (mountedRef.current && searchSeqRef.current === seq) {
        setSearching(false);
      }
    }
  };

  /** Pick a directory result and show what skills.sh's auditors say about it. */
  const choose = async (result: AgentSkillSearchResult) => {
    const seq = ++chooseSeqRef.current;
    setSelected(result);
    setAudit({ state: 'loading' });
    try {
      const audits = await auditAgentSkills(result.source, [result.name]);
      if (!mountedRef.current || chooseSeqRef.current !== seq) return;
      setAudit({ state: 'ready', verdicts: audits[result.name] ?? [] });
    } catch {
      if (!mountedRef.current || chooseSeqRef.current !== seq) return;
      setAudit({ state: 'unavailable' });
    }
  };

  const sourceValid = isAgentSkillSource(source.trim());
  const install = () => {
    if (!sourceValid || effectiveTargetIds.length === 0) return;
    void runOn(effectiveTargetIds, { action: AGENT_SKILLS_ACTION.ADD, source: source.trim() }, 'install');
  };
  const installSelected = () => {
    if (!selected || effectiveTargetIds.length === 0) return;
    void runOn(effectiveTargetIds, { action: AGENT_SKILLS_ACTION.ADD, source: selected.source, names: [selected.name] }, 'install-selected');
  };

  const remove = (skill: AgentSkillEntry) => {
    if (!machineId) return;
    const confirmed = globalThis.confirm?.(t('sharedContext.management.agentSkills.removeConfirm', {
      name: skill.name,
      machine: machineName(machineId),
    })) ?? true;
    if (!confirmed) return;
    void runOn([machineId], { action: AGENT_SKILLS_ACTION.REMOVE, names: [skill.name] }, `remove:${skill.name}`);
  };


  const riskLabel = (risk: string) => t(`sharedContext.management.agentSkills.risk.${KNOWN_RISKS.has(risk) ? risk : 'unknown'}`);

  return (
    <section class="capabilities-panel shared-context-capability-panel" aria-labelledby="agent-skills-title">
      <header class="capabilities-panel-header">
        <div>
          <h2 id="agent-skills-title">{t('sharedContext.management.agentSkills.title')}</h2>
          <p>{t('sharedContext.management.agentSkills.description')}</p>
        </div>
        <button class="capability-button" type="button" onClick={() => void load()} disabled={!machineId || loading}>
          {t('sharedContext.refresh')}
        </button>
      </header>

      <div class="capability-inventory-toolbar">
        <MachineSelect
          machines={machines}
          value={machineId}
          onChange={setMachineId}
          label={t('sharedContext.management.agentSkills.machineLabel')}
        />
        <button
          class="capability-button"
          type="button"
          disabled={!machineId || busy !== null || visibleSkills.length === 0}
          onClick={() => machineId && void runOn([machineId], { action: AGENT_SKILLS_ACTION.UPDATE }, 'update-all')}
        >
          {busy === 'update-all' ? t('capabilities.working') : t('sharedContext.management.agentSkills.updateAll')}
        </button>
      </div>

      {loadError ? (
        <div class="capability-inline-alert" role="alert">
          <span>{t('sharedContext.management.agentSkills.loadError')}</span>
          <button class="capability-link-button" type="button" onClick={() => void load()}>{t('capabilities.retry')}</button>
        </div>
      ) : null}

      {!machineId ? (
        <div class="capability-empty">{t('sharedContext.management.capabilityInventory.noServer')}</div>
      ) : loading ? (
        <div class="capability-empty" aria-busy="true">{t('common.loading')}</div>
      ) : visibleSkills.length === 0 && !loadError ? (
        <div class="capability-empty">{t('sharedContext.management.agentSkills.empty')}</div>
      ) : (
        <div class="capability-inventory" data-testid="agent-skills-inventory">
          {visibleSkills.map((skill) => (
            <article key={skill.name} class="capability-item">
              <header>
                <div><h3>{skill.title && skill.title !== skill.name ? `${agentSkillDisplayTitle(skill)} (${skill.name})` : skill.name}</h3></div>
                <div class="capability-chip-row">
                  <button
                    class="capability-button"
                    type="button"
                    disabled={busy !== null || !skill.source}
                    onClick={() => machineId && void runOn([machineId], { action: AGENT_SKILLS_ACTION.UPDATE, names: [skill.name] }, `update:${skill.name}`)}
                  >
                    {busy === `update:${skill.name}` ? t('capabilities.working') : t('sharedContext.management.agentSkills.update')}
                  </button>
                  <button
                    class="capability-button capability-button-danger"
                    type="button"
                    disabled={busy !== null}
                    onClick={() => remove(skill)}
                  >
                    {busy === `remove:${skill.name}` ? t('capabilities.working') : t('sharedContext.management.agentSkills.remove')}
                  </button>
                </div>
              </header>
              {skill.missingBins?.length ? (
                <div class="capability-inline-alert" role="alert" data-testid={`agent-skill-missing-${skill.name}`}>
                  <span>{t('sharedContext.management.agentSkills.missingBins', { bins: skill.missingBins.join(', ') })}</span>
                </div>
              ) : null}
              {skill.description ? <p class="capability-muted">{skill.description}</p> : null}
              {skill.source ? (
                <dl class="capability-facts">
                  <dt>{t('capabilities.sourceLabel')}</dt><dd>{skill.source}</dd>
                </dl>
              ) : null}
            </article>
          ))}
        </div>
      )}

      <section class="capability-item" aria-labelledby="agent-skills-install-title">
        <header><div><h3 id="agent-skills-install-title">{t('sharedContext.management.agentSkills.installTitle')}</h3></div></header>

        <MachineTargets
          machines={onlineMachines}
          targets={effectiveTargets}
          onToggle={toggleTarget}
          legend={t('sharedContext.management.agentSkills.machinesLabel')}
        />

        <div class="agent-skills-featured" data-testid="agent-skills-featured">
          <div class="agent-skills-featured-header">
            <div>
              <h4>{t('sharedContext.management.agentSkills.featured.title')}</h4>
              <p class="capability-muted">{t('sharedContext.management.agentSkills.featured.subtitle')}</p>
            </div>
          </div>

          <div class="agent-skills-featured-tabs" role="group" aria-label={t('sharedContext.management.agentSkills.featured.title')}>
            {FEATURED_FILTERS.map((filter) => (
              <button
                key={filter}
                type="button"
                class={`capability-button agent-skills-featured-tab${featuredCategory === filter ? ' is-active' : ''}`}
                aria-pressed={featuredCategory === filter}
                data-testid={`agent-skills-featured-tab-${filter}`}
                onClick={() => setFeaturedCategory(filter)}
              >
                {t(`sharedContext.management.agentSkills.featured.categories.${filter}`)}
              </button>
            ))}
          </div>

          <div class="agent-skills-featured-actions">
            <button
              type="button"
              class="capability-button"
              disabled={busy !== null}
              data-testid="agent-skills-featured-select-office"
              onClick={selectOfficeSuite}
            >
              {t('sharedContext.management.agentSkills.featured.selectOffice')}
            </button>
            <button
              type="button"
              class="capability-button"
              disabled={busy !== null || visibleFeatured.length === 0}
              data-testid="agent-skills-featured-select-category"
              onClick={selectFeaturedCategory}
            >
              {t('sharedContext.management.agentSkills.featured.selectCategory')}
            </button>
            <button
              type="button"
              class="capability-button"
              disabled={busy !== null || featuredSelected.size === 0}
              data-testid="agent-skills-featured-clear"
              onClick={clearFeaturedSelection}
            >
              {t('sharedContext.management.agentSkills.featured.clearSelection')}
            </button>
            <button
              type="button"
              class="capability-button capability-button-primary"
              disabled={selectedFeaturedEntries.length === 0 || effectiveTargets.size === 0 || busy !== null}
              data-testid="agent-skills-featured-batch-install"
              onClick={() => void installFeaturedBatch()}
            >
              {busy === 'install-featured-batch'
                ? t('sharedContext.management.agentSkills.installing')
                : t('sharedContext.management.agentSkills.featured.batchInstall', {
                  count: selectedFeaturedEntries.length,
                  machines: effectiveTargets.size,
                })}
            </button>
          </div>

          <div class="agent-skills-featured-grid">
            {visibleFeatured.map((entry) => {
              const key = featuredKey(entry);
              const checked = featuredSelected.has(key);
              const installed = isFeaturedInstalled(entry);
              const busyOne = busy === `install-featured:${key}`;
              return (
                <article key={key} class="capability-item agent-skills-featured-card" data-testid={`agent-skill-featured-${entry.name}`}>
                  <div class="agent-skills-featured-card-top">
                    <label class="agent-skills-featured-check">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy !== null}
                        aria-label={t('sharedContext.management.agentSkills.featured.checkboxLabel', {
                          name: entry.name,
                          source: entry.source,
                        })}
                        onChange={() => toggleFeaturedSelection(entry)}
                      />
                      <span class="agent-skills-featured-meta">
                        <strong>{entry.name}</strong>
                        <span class="capability-muted agent-skills-featured-source">{entry.source}</span>
                      </span>
                    </label>
                    {installed ? (
                      <span
                        class="capability-state capability-state-installed"
                        data-testid={`agent-skill-featured-installed-${entry.name}`}
                      >
                        {t('sharedContext.management.agentSkills.featured.installed')}
                      </span>
                    ) : null}
                  </div>
                  <p class="capability-muted agent-skills-featured-summary">{t(entry.summaryKey)}</p>
                  <div class="agent-skills-featured-card-actions">
                    <button
                      type="button"
                      class="capability-button"
                      disabled={effectiveTargets.size === 0 || busy !== null}
                      data-testid={`agent-skill-featured-install-${entry.name}`}
                      onClick={() => installFeaturedOne(entry)}
                    >
                      {busyOne
                        ? t('sharedContext.management.agentSkills.installing')
                        : t('sharedContext.management.agentSkills.featured.installOne')}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        </div>

        <div class="capability-inventory-toolbar">
          <input
            type="search"
            value={query}
            onInput={(event) => {
              searchSeqRef.current += 1;
              setSearching(false);
              setSearchError(false);
              setQuery((event.target as HTMLInputElement).value);
            }}
            onKeyDown={(event) => { if (event.key === 'Enter') void search(); }}
            placeholder={t('sharedContext.management.agentSkills.searchPlaceholder')}
            aria-label={t('sharedContext.management.agentSkills.searchLabel')}
          />
          <button class="capability-button" type="button" disabled={!query.trim() || searching} onClick={() => void search()}>
            {searching ? t('sharedContext.management.agentSkills.searching') : t('sharedContext.management.agentSkills.search')}
          </button>
        </div>
        {searchError ? (
          <p class="capability-muted" role="alert">{t('sharedContext.management.agentSkills.directoryUnavailable')}</p>
        ) : found && found.length === 0 ? (
          <p class="capability-muted">{t('sharedContext.management.agentSkills.searchEmpty')}</p>
        ) : found ? (
          <div class="capability-binding-list" data-testid="agent-skills-search-results">
            {found.map((result) => (
              <button
                key={`${result.source}/${result.name}`}
                type="button"
                class={`capability-binding-row${selected === result ? ' is-selected' : ''}`}
                aria-pressed={selected === result}
                onClick={() => void choose(result)}
              >
                <strong>{result.name}</strong>{' '}
                <span class="capability-muted">{result.source}</span>{' '}
                <span class="capability-muted">{t('sharedContext.management.agentSkills.installs', { count: result.installs })}</span>
              </button>
            ))}
          </div>
        ) : null}

        {selected ? (
          <div class="capability-item" data-testid="agent-skills-selected">
            <header>
              <div>
                <h3>{selected.name}</h3>
                <a class="capability-muted" href={`${AGENT_SKILLS_DIRECTORY.PAGE_URL}/${selected.source}/${selected.name}`} target="_blank" rel="noopener noreferrer">
                  {selected.source}
                </a>
              </div>
              <button
                class="capability-button"
                type="button"
                disabled={effectiveTargets.size === 0 || busy !== null}
                onClick={installSelected}
              >
                {busy === 'install-selected'
                  ? t('sharedContext.management.agentSkills.installing')
                  : t('sharedContext.management.agentSkills.installSelected', { name: selected.name, count: effectiveTargets.size })}
              </button>
            </header>
            <p class="capability-muted">{t('sharedContext.management.agentSkills.auditTitle')}</p>
            {audit?.state === 'loading' ? (
              <p class="capability-muted" aria-busy="true">{t('common.loading')}</p>
            ) : audit?.state === 'unavailable' ? (
              <p class="capability-muted" role="alert">{t('sharedContext.management.agentSkills.directoryUnavailable')}</p>
            ) : audit?.state === 'ready' && audit.verdicts.length === 0 ? (
              <p class="capability-muted">{t('sharedContext.management.agentSkills.auditNone')}</p>
            ) : audit?.state === 'ready' ? (
              <dl class="capability-facts" data-testid="agent-skills-audit">
                {audit.verdicts.map((verdict) => (
                  <Fragment key={verdict.auditor}>
                    <dt>{AUDITOR_NAMES[verdict.auditor] ?? verdict.auditor}</dt>
                    <dd class={`capability-state capability-risk-${KNOWN_RISKS.has(verdict.risk) ? verdict.risk : 'unknown'}`}>
                      {riskLabel(verdict.risk)}
                    </dd>
                  </Fragment>
                ))}
              </dl>
            ) : null}
          </div>
        ) : null}

        <details>
          <summary class="capability-muted">{t('sharedContext.management.agentSkills.installBySource')}</summary>
          <div class="capability-inventory-toolbar">
            <input
              type="text"
              value={source}
              onInput={(event) => setSource((event.target as HTMLInputElement).value)}
              placeholder={t('sharedContext.management.agentSkills.sourcePlaceholder')}
              aria-label={t('sharedContext.management.agentSkills.sourceLabel')}
              aria-invalid={source.trim() !== '' && !sourceValid}
            />
            <button
              class="capability-button"
              type="button"
              disabled={!sourceValid || effectiveTargets.size === 0 || busy !== null}
              onClick={install}
            >
              {busy === 'install' ? t('sharedContext.management.agentSkills.installing') : t('sharedContext.management.agentSkills.install')}
            </button>
          </div>
          {source.trim() !== '' && !sourceValid ? (
            <p class="capability-muted" role="alert">{t('sharedContext.management.agentSkills.sourceInvalid')}</p>
          ) : null}
        </details>
      </section>

      {results.length > 0 ? (
        <div class="capability-binding-list" data-testid="agent-skills-results" role="status">
          {results.map((result, index) => (
            <div key={`${result.serverId}:${result.source ?? 'run'}:${index}`} class="capability-binding-row">
              <div>
                <strong>{machineName(result.serverId)}</strong>{' '}
                {result.source ? (
                  <span class="capability-muted">
                    {result.source}{result.names?.length ? ` (${result.names.join(', ')})` : ''}
                  </span>
                ) : null}{' '}
                <span class="capability-muted">
                  {result.ok ? t('sharedContext.management.agentSkills.done') : errorText(result.error)}
                </span>
                {result.output ? (
                  <details>
                    <summary>{t('sharedContext.management.agentSkills.details')}</summary>
                    <pre>{result.output}</pre>
                  </details>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
