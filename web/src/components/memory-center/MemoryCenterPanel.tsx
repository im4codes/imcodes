import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import { ImportantMemoryTab } from './ImportantMemoryTab.js';
import { KnowledgeMountTab } from './KnowledgeMountTab.js';
import { IdentityRulesTab } from './IdentityRulesTab.js';
import { AutoHistoryTab } from './AutoHistoryTab.js';
import {
  closeMemoryCenterPanel,
  consumeFocusMemoryId,
  consumePendingMountTarget,
  useMemoryCenterState,
  type MemoryCenterTab,
} from './memory-center-store.js';

export interface KnowledgeProjectOption {
  key: string;
  label: string;
  projectName?: string | null;
  canonicalProjectKey?: string | null;
  sessionName?: string | null;
  parentSession?: string | null;
  serverId?: string | null;
}

export interface MemoryCenterPanelProps {
  onOpenIdentityEditor?: () => void;
  onOpenLegacyHistory?: () => void;
  onOpenCloudDoc?: (docId: string) => void;
  availableProjects?: readonly KnowledgeProjectOption[];
}

/**
 * Standalone 4-Tab "Identity · Memory · Knowledge Base" panel.
 * Kept completely decoupled from the legacy SharedContextManagementPanel.
 */
export function MemoryCenterPanel({
  onOpenIdentityEditor,
  onOpenLegacyHistory,
  onOpenCloudDoc,
  availableProjects,
}: MemoryCenterPanelProps) {
  const { t } = useTranslation();
  const state = useMemoryCenterState();
  const [activeTab, setActiveTab] = useState<MemoryCenterTab>(state.tab);
  const [editorDirty, setEditorDirty] = useState(false);
  const overlayRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (state.open) {
      setActiveTab(state.tab);
      setEditorDirty(false);
    }
  }, [state.open, state.tab, state.accountUserId]);

  const confirmDiscardIfDirty = useCallback((): boolean => {
    if (!editorDirty) return true;
    const ok = typeof window === 'undefined' || window.confirm(t('memoryCenter.unsavedDraftConfirm'));
    if (ok) setEditorDirty(false);
    return ok;
  }, [editorDirty, t]);

  const handleClose = useCallback(() => {
    if (!confirmDiscardIfDirty()) return;
    closeMemoryCenterPanel();
  }, [confirmDiscardIfDirty]);

  const handleSelectTab = useCallback((nextTab: MemoryCenterTab) => {
    if (nextTab === activeTab) return;
    if (!confirmDiscardIfDirty()) return;
    setActiveTab(nextTab);
  }, [activeTab, confirmDiscardIfDirty]);

  useEffect(() => {
    if (!state.open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const overlays = document.querySelectorAll('.dialog-overlay');
      if (overlays.length > 0 && overlays[overlays.length - 1] !== overlayRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      handleClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [state.open, handleClose]);

  if (!state.open) return null;

  const tabs: Array<{ id: MemoryCenterTab; label: string }> = [
    { id: 'important', label: t('memoryCenter.tabImportant') },
    { id: 'knowledge', label: t('memoryCenter.tabKnowledge') },
    { id: 'identity', label: t('memoryCenter.tabIdentity') },
    { id: 'history', label: t('memoryCenter.tabHistory') },
  ];

  const modal = (
    <div
      ref={overlayRef}
      class="dialog-overlay session-settings-child-overlay mc-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('memoryCenter.title')}
      data-testid="memory-center-panel"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          e.stopPropagation();
          handleClose();
        }
      }}
    >
      <div class="mc-dialog">
        <header class="mc-header">
          <div class="mc-title-group">
            <h2 class="mc-title">{t('memoryCenter.title')}</h2>
            <span class="mc-subtitle">{t('memoryCenter.subtitle')}</span>
          </div>
          <button
            type="button"
            class="mc-close-btn"
            aria-label={t('common.close', 'Close')}
            data-testid="mc-close-btn"
            onClick={handleClose}
          >
            ×
          </button>
        </header>

        <nav class="mc-tabs" role="tablist" aria-label={t('memoryCenter.tabsAria')}>
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              class={`mc-tab${activeTab === tab.id ? ' is-active' : ''}`}
              data-testid={`mc-tab-${tab.id}`}
              onClick={() => handleSelectTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </nav>

        <div class="mc-body">
          {activeTab === 'important' && (
            <ImportantMemoryTab
              initialScopeType={state.scopeType}
              initialScopeId={state.scopeId}
              projectKey={state.projectKey}
              canonicalProjectKey={state.canonicalProjectKey}
              sessionName={state.sessionName}
              parentSession={state.parentSession}
              orgUnitId={state.orgUnitId}
              orgUnitIds={state.orgUnitIds}
              focusMemoryId={state.focusMemoryId}
              onConsumeFocusMemoryId={consumeFocusMemoryId}
              serverId={state.serverId}
              sharedSession={state.sharedSession}
              accountUserId={state.accountUserId}
              identityTokens={state.identityTokens}
              onDirtyChange={setEditorDirty}
            />
          )}
          {activeTab === 'knowledge' && (
            <KnowledgeMountTab
              initialScopeType={state.scopeType}
              initialScopeId={state.scopeId}
              projectKey={state.projectKey}
              canonicalProjectKey={state.canonicalProjectKey}
              sessionName={state.sessionName}
              parentSession={state.parentSession}
              orgUnitId={state.orgUnitId}
              orgUnitIds={state.orgUnitIds}
              serverId={state.serverId}
              sharedSession={state.sharedSession}
              accountUserId={state.accountUserId}
              pendingMountTarget={state.pendingMountTarget}
              onConsumePendingMountTarget={consumePendingMountTarget}
              onOpenCloudDoc={onOpenCloudDoc}
              availableProjects={availableProjects}
            />
          )}
          {activeTab === 'identity' && (
            <IdentityRulesTab
              onOpenIdentityEditor={onOpenIdentityEditor}
              serverId={state.serverId}
              projectKey={state.projectKey}
              canonicalProjectKey={state.canonicalProjectKey}
              accountUserId={state.accountUserId}
              sharedSession={state.sharedSession}
            />
          )}
          {activeTab === 'history' && <AutoHistoryTab onOpenLegacyHistory={onOpenLegacyHistory} />}
        </div>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}
