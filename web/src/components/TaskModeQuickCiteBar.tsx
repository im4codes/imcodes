import { useMemo, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { buildAliasMarker, type AliasEntry } from '@shared/alias-types.js';
import { isControlledNodeId } from '@shared/controlled-node-identity.js';
import { buildMachineComposerReference, MACHINE_IDENTITY_UNAVAILABLE } from '@shared/machine-reference.js';
import type { MachineListItem } from '../api/machines.js';
import { filterAliases } from '../hooks/useAliases.js';
import { filterMachines } from '../hooks/useMachines.js';
import { tryBuildAliasDirectLink, tryBuildControlledNodeDirectLink } from '../util/direct-link.js';
import { copyToClipboard } from '../util/clipboard.js';

export interface TextareaInsertResult {
  nextText: string;
  nextCaret: number;
}

/**
 * Insert a citation marker (`^^(nodeId)-(name)` or `;;(alias)`) at the current
 * selection/caret of a `<textarea>`, preserving surrounding text with clean
 * single-space separation and never triggering a send.
 */
export function insertCitationIntoTextarea(
  textarea: HTMLTextAreaElement | null,
  currentText: string,
  marker: string,
): TextareaInsertResult {
  const hasSelection = textarea != null
    && typeof textarea.selectionStart === 'number'
    && typeof textarea.selectionEnd === 'number';
  const start = hasSelection ? Math.max(0, Math.min(textarea!.selectionStart, currentText.length)) : currentText.length;
  const end = hasSelection ? Math.max(start, Math.min(textarea!.selectionEnd, currentText.length)) : currentText.length;

  const before = currentText.slice(0, start);
  const after = currentText.slice(end);
  const needsLeadingSpace = before.length > 0 && !/[\s\n]$/.test(before);
  const needsTrailingSpace = after.length === 0 || !/^[\s\n]/.test(after);
  const inserted = `${needsLeadingSpace ? ' ' : ''}${marker}${needsTrailingSpace ? ' ' : ''}`;
  const nextText = `${before}${inserted}${after}`;
  const nextCaret = before.length + inserted.length;
  return { nextText, nextCaret };
}

export interface TaskModeQuickCiteBarProps {
  aliases: readonly AliasEntry[];
  aliasLoaded: boolean;
  aliasError: unknown | null;
  machines: readonly MachineListItem[];
  machineLoaded: boolean;
  machineError: unknown | null;
  testIdPrefix: string;
  onInsertMarker: (marker: string) => void;
}

type ActiveCitePicker = 'machine' | 'alias' | null;

/**
 * Compact controlled-node (`^^`) and alias (`;;`) quick-citation bar for Task Mode composers.
 * Strictly renders alias names & optional descriptions — NEVER renders raw alias secret values.
 */
export function TaskModeQuickCiteBar({
  aliases,
  aliasLoaded,
  aliasError,
  machines,
  machineLoaded,
  machineError,
  testIdPrefix,
  onInsertMarker,
}: TaskModeQuickCiteBarProps) {
  const { t } = useTranslation();
  const [activePicker, setActivePicker] = useState<ActiveCitePicker>(null);
  const [query, setQuery] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const filteredMachines = useMemo(
    () => (activePicker === 'machine' ? filterMachines(machines, query) : []),
    [activePicker, machines, query],
  );
  const filteredAliases = useMemo(
    () => (activePicker === 'alias' ? filterAliases(aliases, query) : []),
    [activePicker, aliases, query],
  );

  const togglePicker = (kind: Exclude<ActiveCitePicker, null>) => {
    setQuery('');
    setActivePicker((prev) => (prev === kind ? null : kind));
  };

  const handleCopyLink = (id: string, url: string) => {
    copyToClipboard(url, () => {
      setCopiedId(id);
      setTimeout(() => {
        setCopiedId((cur) => (cur === id ? null : cur));
      }, 1500);
    });
  };

  return (
    <div class="global-task-cite-wrap" data-testid={`${testIdPrefix}-cite-bar`}>
      <div class="global-task-cite-actions">
        <button
          type="button"
          class={`global-task-composer-chip global-task-cite-toggle${activePicker === 'machine' ? ' is-active' : ''}`}
          data-testid={`${testIdPrefix}-cite-machine-toggle`}
          aria-expanded={activePicker === 'machine'}
          onClick={() => togglePicker('machine')}
        >
          {t('taskMode.cite_node', '+ Node (^^)')}
        </button>
        <button
          type="button"
          class={`global-task-composer-chip global-task-cite-toggle${activePicker === 'alias' ? ' is-active' : ''}`}
          data-testid={`${testIdPrefix}-cite-alias-toggle`}
          aria-expanded={activePicker === 'alias'}
          onClick={() => togglePicker('alias')}
        >
          {t('taskMode.cite_alias', '+ Alias (;;)')}
        </button>
      </div>

      {activePicker === 'machine' && (
        <div
          class="global-task-cite-panel"
          data-testid={`${testIdPrefix}-cite-machine-panel`}
          role="region"
          aria-label={t('machine.category', 'Controlled Nodes')}
        >
          <div class="global-task-cite-search-row">
            <input
              type="text"
              class="global-task-cite-search"
              data-testid={`${testIdPrefix}-cite-search`}
              value={query}
              placeholder={t('machine.search_placeholder', 'Search controlled nodes')}
              onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)}
            />
          </div>
          {!machineLoaded && machines.length === 0 && !machineError && (
            <div class="global-task-cite-empty">{t('common.loading', 'Loading…')}</div>
          )}
          {machineError != null && machines.length === 0 && (
            <div class="global-task-cite-empty is-error">{t('machine.error.list_unavailable', 'Controlled nodes unavailable')}</div>
          )}
          {machineLoaded && filteredMachines.length === 0 && (
            <div class="global-task-cite-empty" data-testid={`${testIdPrefix}-cite-empty`}>
              {query.trim() ? t('machine.no_results', 'No controlled nodes match your search') : t('machine.empty', 'No controlled nodes available')}
            </div>
          )}
          {filteredMachines.length > 0 && (
            <div class="global-task-cite-list">
              {filteredMachines.map((m) => {
                const nodeId = m.nodeId;
                const isCanonicalNode = Boolean(nodeId && isControlledNodeId(nodeId));
                const directUrl = tryBuildControlledNodeDirectLink(nodeId, 'cite');
                const copyKey = `m:${m.serverId}`;
                const isCopied = copiedId === copyKey;
                return (
                  <div key={m.serverId} class="global-task-cite-row">
                    <button
                      type="button"
                      class="global-task-cite-item"
                      data-testid={`${testIdPrefix}-cite-machine-${m.serverId}`}
                      disabled={!isCanonicalNode}
                      onClick={() => {
                        if (!isCanonicalNode || !nodeId) return;
                        onInsertMarker(buildMachineComposerReference(nodeId, m.displayName, {
                          capabilities: m.capabilities,
                        }));
                        setActivePicker(null);
                        setQuery('');
                      }}
                    >
                      <span
                        class={`global-task-cite-dot ${m.online ? 'is-online' : 'is-offline'}`}
                        aria-hidden="true"
                      />
                      <span class="global-task-cite-name">{m.displayName}</span>
                      <code class="global-task-cite-code">{nodeId ?? MACHINE_IDENTITY_UNAVAILABLE}</code>
                    </button>
                    {directUrl && (
                      <button
                        type="button"
                        class={`global-task-cite-link-btn${isCopied ? ' is-copied' : ''}`}
                        data-testid={`${testIdPrefix}-cite-machine-link-${m.serverId}`}
                        title={isCopied ? t('common.copied', 'Copied') : t('controlled_nodes.copy_link_action', 'Copy direct link')}
                        aria-label={isCopied ? t('common.copied', 'Copied') : t('controlled_nodes.copy_link_action', 'Copy direct link')}
                        onClick={() => handleCopyLink(copyKey, directUrl)}
                      >
                        {isCopied ? '✓' : '🔗'}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {activePicker === 'alias' && (
        <div
          class="global-task-cite-panel"
          data-testid={`${testIdPrefix}-cite-alias-panel`}
          role="region"
          aria-label={t('alias.category', 'Alias')}
        >
          <div class="global-task-cite-search-row">
            <input
              type="text"
              class="global-task-cite-search"
              data-testid={`${testIdPrefix}-cite-search`}
              value={query}
              placeholder={t('alias.search_placeholder', 'Search aliases')}
              onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)}
            />
          </div>
          {!aliasLoaded && aliases.length === 0 && !aliasError && (
            <div class="global-task-cite-empty">{t('common.loading', 'Loading…')}</div>
          )}
          {aliasError != null && aliases.length === 0 && (
            <div class="global-task-cite-empty is-error">{t('alias.error.list_unavailable', 'Aliases unavailable')}</div>
          )}
          {aliasLoaded && filteredAliases.length === 0 && (
            <div class="global-task-cite-empty" data-testid={`${testIdPrefix}-cite-empty`}>
              {query.trim() ? t('alias.no_results', 'No aliases match your search') : t('alias.empty', 'No aliases yet')}
            </div>
          )}
          {filteredAliases.length > 0 && (
            <div class="global-task-cite-list">
              {filteredAliases.map((a) => {
                const copyKey = `a:${a.name}`;
                const isCopied = copiedId === copyKey;
                const aliasDirectUrl = tryBuildAliasDirectLink(a.name);
                return (
                  <div key={a.name} class="global-task-cite-row">
                    <button
                      type="button"
                      class="global-task-cite-item"
                      data-testid={`${testIdPrefix}-cite-alias-${a.name}`}
                      onClick={() => {
                        onInsertMarker(buildAliasMarker(a.name));
                        setActivePicker(null);
                        setQuery('');
                      }}
                    >
                      <code class="global-task-cite-code">;;({a.name})</code>
                      {a.description && (
                        <span class="global-task-cite-desc">{a.description}</span>
                      )}
                    </button>
                    {aliasDirectUrl && (
                      <button
                        type="button"
                        class={`global-task-cite-link-btn${isCopied ? ' is-copied' : ''}`}
                        data-testid={`${testIdPrefix}-cite-alias-link-${a.name}`}
                        title={isCopied ? t('common.copied', 'Copied') : t('alias.copy_link', 'Copy citation link')}
                        aria-label={isCopied ? t('common.copied', 'Copied') : t('alias.copy_link', 'Copy citation link')}
                        onClick={() => handleCopyLink(copyKey, aliasDirectUrl)}
                      >
                        {isCopied ? '✓' : '🔗'}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
