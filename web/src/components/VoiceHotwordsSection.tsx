import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  VOICE_HOTWORDS_MAX_RAW_CHARS,
  VOICE_HOTWORDS_MAX_TERMS,
  mergeVoiceHotwords,
  parseVoiceHotwordsInput,
} from '@shared/voice-hotwords.js';
import {
  formatVoiceHotwordProjectLabel,
  getActiveVoiceHotwordProject,
  getGlobalVoiceHotwordsRaw,
  getProjectVoiceHotwordsRaw,
  getShareHotwordsWithOthers,
  listVoiceHotwordProjectKeys,
  normalizeVoiceHotwordProjectKey,
  setGlobalVoiceHotwordsRaw,
  setProjectVoiceHotwordsRaw,
  setShareHotwordsWithOthers,
  subscribeVoiceHotwordsChange,
  syncVoiceHotwordsFromServer,
  type VoiceHotwordProjectInput,
} from '../voice-hotwords.js';

interface Props {
  currentProjectName?: VoiceHotwordProjectInput;
  targetProjectKey?: VoiceHotwordProjectInput;
  targetProjectToken?: number;
  serverNamesById?: Record<string, string> | null;
  sectionRef?: { current: HTMLDivElement | null };
}

const fieldLabelStyle = { fontSize: '13px', fontWeight: 600, color: 'var(--light-text, #e2e8f0)' } as const;
const hintStyle = { fontSize: '12px', color: 'var(--light-text-muted, #94a3b8)', lineHeight: 1.45 } as const;
const compactHeaderBtnStyle = { minHeight: 26, padding: '2px 8px', fontSize: '11px', lineHeight: 1.3, flexShrink: 0 } as const;
const textareaStyle = {
  width: '100%',
  boxSizing: 'border-box',
  minHeight: 84,
  padding: '8px 10px',
  borderRadius: 8,
  border: '1px solid var(--light-border, rgba(255, 255, 255, 0.14))',
  background: 'var(--light-bg, #080b10)',
  color: 'var(--light-text, #e2e8f0)',
  fontSize: '12px',
  lineHeight: 1.5,
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  resize: 'vertical',
} as const;

export function VoiceHotwordsSection({
  currentProjectName,
  targetProjectKey,
  targetProjectToken,
  serverNamesById,
  sectionRef,
}: Props) {
  const { t } = useTranslation();
  const [storeRevision, setStoreRevision] = useState(0);
  const [selectedProject, setSelectedProject] = useState<string | null>(() => {
    if (targetProjectKey !== undefined) {
      return normalizeVoiceHotwordProjectKey(targetProjectKey);
    }
    return (
      normalizeVoiceHotwordProjectKey(currentProjectName)
      ?? getActiveVoiceHotwordProject()
      ?? listVoiceHotwordProjectKeys()[0]
      ?? null
    );
  });
  const [projectRaw, setProjectRaw] = useState<string>(() => (
    selectedProject ? getProjectVoiceHotwordsRaw(selectedProject) : ''
  ));
  const [globalRaw, setGlobalRaw] = useState<string>(() => getGlobalVoiceHotwordsRaw());
  const [shareWithOthers, setShareWithOthersState] = useState<boolean>(() => getShareHotwordsWithOthers());
  const [savedFeedback, setSavedFeedback] = useState(false);
  const projectInputRef = useRef<HTMLTextAreaElement | null>(null);
  const globalInputRef = useRef<HTMLTextAreaElement | null>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearSavedFeedback = () => {
    if (savedTimerRef.current !== null) {
      clearTimeout(savedTimerRef.current);
      savedTimerRef.current = null;
    }
    setSavedFeedback(false);
  };

  useEffect(() => () => {
    if (savedTimerRef.current !== null) clearTimeout(savedTimerRef.current);
  }, []);

  const projectOptions = useMemo(() => {
    void storeRevision;
    const keys = new Set(listVoiceHotwordProjectKeys());
    const explicit = normalizeVoiceHotwordProjectKey(currentProjectName) ?? getActiveVoiceHotwordProject();
    if (explicit) keys.add(explicit);
    if (selectedProject) keys.add(selectedProject);
    return [...keys].sort((a, b) => a.localeCompare(b));
  }, [currentProjectName, selectedProject, projectRaw, storeRevision]);

  useEffect(() => {
    if (targetProjectToken !== undefined) {
      setSelectedProject(normalizeVoiceHotwordProjectKey(targetProjectKey));
    }
  }, [targetProjectKey, targetProjectToken]);

  useEffect(() => {
    if (targetProjectToken !== undefined) return;
    const nextCurrent = normalizeVoiceHotwordProjectKey(currentProjectName);
    if (nextCurrent) {
      setSelectedProject(nextCurrent);
    }
  }, [currentProjectName, targetProjectToken]);

  useEffect(() => {
    void syncVoiceHotwordsFromServer();
  }, []);

  useEffect(() => {
    setProjectRaw(selectedProject ? getProjectVoiceHotwordsRaw(selectedProject) : '');
    setGlobalRaw(getGlobalVoiceHotwordsRaw());
    setShareWithOthersState(getShareHotwordsWithOthers());
    return subscribeVoiceHotwordsChange(() => {
      setStoreRevision((n) => n + 1);
      setProjectRaw(selectedProject ? getProjectVoiceHotwordsRaw(selectedProject) : '');
      setGlobalRaw(getGlobalVoiceHotwordsRaw());
      setShareWithOthersState(getShareHotwordsWithOthers());
    });
  }, [selectedProject]);

  const projectCount = useMemo(() => parseVoiceHotwordsInput(projectRaw).terms.length, [projectRaw]);
  const globalCount = useMemo(() => parseVoiceHotwordsInput(globalRaw).terms.length, [globalRaw]);
  const mergedCount = useMemo(
    () => mergeVoiceHotwords({ projectRaw: selectedProject ? projectRaw : '', globalRaw }).terms.length,
    [selectedProject, projectRaw, globalRaw],
  );

  const selectedProjectLabel = selectedProject
    ? formatVoiceHotwordProjectLabel(selectedProject, serverNamesById)
    : null;

  const handleProjectSelect = (e: Event) => {
    const el = (e.currentTarget ?? e.target) as HTMLSelectElement;
    const next = el.value || null;
    clearSavedFeedback();
    setSelectedProject(next);
    setProjectRaw(next ? getProjectVoiceHotwordsRaw(next) : '');
  };

  const insertArrowAtCursor = (
    textarea: HTMLTextAreaElement | null,
    currentValue: string,
    onUpdate: (next: string) => void,
  ) => {
    const source = textarea ? textarea.value : currentValue;
    const rawStart = textarea?.selectionStart;
    const rawEnd = textarea?.selectionEnd;
    const hasSelection = typeof rawStart === 'number' && typeof rawEnd === 'number';
    const start = hasSelection ? Math.min(rawStart, rawEnd) : source.length;
    const end = hasSelection ? Math.max(rawStart, rawEnd) : source.length;
    const prevChar = start > 0 ? source[start - 1] : '';
    const token = prevChar === ' ' || prevChar === '\t' ? '=> ' : ' => ';
    const next = (source.slice(0, start) + token + source.slice(end)).slice(0, VOICE_HOTWORDS_MAX_RAW_CHARS);
    const cursorPos = Math.min(start + token.length, next.length);
    if (textarea) {
      textarea.value = next;
      textarea.focus();
      textarea.setSelectionRange(cursorPos, cursorPos);
    }
    onUpdate(next);
    if (textarea) {
      queueMicrotask(() => {
        if (document.activeElement === textarea) {
          textarea.setSelectionRange(cursorPos, cursorPos);
        }
      });
    }
  };

  const handleSave = () => {
    if (selectedProject) {
      setProjectVoiceHotwordsRaw(selectedProject, projectRaw);
    }
    setGlobalVoiceHotwordsRaw(globalRaw);
    setShareHotwordsWithOthers(shareWithOthers);
    if (savedTimerRef.current !== null) clearTimeout(savedTimerRef.current);
    setSavedFeedback(true);
    savedTimerRef.current = setTimeout(() => {
      savedTimerRef.current = null;
      setSavedFeedback(false);
    }, 2000);
  };

  return (
    <div ref={sectionRef} class="settings-card" data-testid="settings-voice-hotwords-card">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <h2 class="settings-card-heading" style={{ marginBottom: 0 }}>
          {t('settings.voice_hotwords_title')}
        </h2>
        <span style={{ fontSize: '11px', color: 'var(--light-text-muted, #94a3b8)', fontVariantNumeric: 'tabular-nums' }}>
          {t('settings.voice_hotwords_count', { count: mergedCount, max: VOICE_HOTWORDS_MAX_TERMS })}
        </span>
      </div>

      <p style={{ ...hintStyle, marginTop: 6, marginBottom: 12 }}>
        {t('settings.voice_hotwords_desc')}
      </p>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
            <div style={fieldLabelStyle}>
              {selectedProjectLabel
                ? t('settings.voice_hotwords_project_label', { project: selectedProjectLabel })
                : t('settings.voice_hotwords_project_empty_title')}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {(projectOptions.length > 1 || (!selectedProject && projectOptions.length > 0)) && (
                <select
                  aria-label={t('settings.voice_hotwords_project_select')}
                  data-testid="voice-hotwords-project-select"
                  value={selectedProject ?? ''}
                  onInput={handleProjectSelect}
                  onChange={handleProjectSelect}
                  style={{
                    background: 'var(--light-bg, #080b10)',
                    color: 'var(--light-text, #e2e8f0)',
                    border: '1px solid var(--light-border, rgba(255, 255, 255, 0.14))',
                    borderRadius: 6,
                    padding: '2px 8px',
                    fontSize: '12px',
                  }}
                >
                  {!selectedProject && (
                    <option value="">{t('settings.voice_hotwords_project_empty_title')}</option>
                  )}
                  {projectOptions.map((key) => (
                    <option key={key} value={key} selected={selectedProject === key}>
                      {formatVoiceHotwordProjectLabel(key, serverNamesById)}
                    </option>
                  ))}
                </select>
              )}
              {selectedProject && (
                <>
                  <button
                    type="button"
                    data-testid="voice-hotwords-project-insert-arrow"
                    class="settings-btn-secondary"
                    style={compactHeaderBtnStyle}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => insertArrowAtCursor(projectInputRef.current, projectRaw, (next) => {
                      clearSavedFeedback();
                      setProjectRaw(next);
                      setProjectVoiceHotwordsRaw(selectedProject, next);
                    })}
                  >
                    {t('settings.voice_hotwords_insert_arrow')}
                  </button>
                  <span style={{ fontSize: '11px', color: 'var(--light-text-muted, #94a3b8)', fontVariantNumeric: 'tabular-nums' }}>
                    {t('settings.voice_hotwords_count', { count: projectCount, max: VOICE_HOTWORDS_MAX_TERMS })}
                  </span>
                </>
              )}
            </div>
          </div>

          {selectedProject ? (
            <textarea
              ref={projectInputRef}
              key={selectedProject}
              data-testid="voice-hotwords-project-input"
              maxLength={VOICE_HOTWORDS_MAX_RAW_CHARS}
              value={projectRaw}
              placeholder={t('settings.voice_hotwords_project_placeholder')}
              onInput={(e) => {
                const next = (e.currentTarget as HTMLTextAreaElement).value.slice(0, VOICE_HOTWORDS_MAX_RAW_CHARS);
                clearSavedFeedback();
                setProjectRaw(next);
                setProjectVoiceHotwordsRaw(selectedProject, next);
              }}
              style={textareaStyle}
            />
          ) : (
            <div data-testid="voice-hotwords-no-project" style={hintStyle}>
              {t('settings.voice_hotwords_no_project')}
            </div>
          )}
        </div>

        <div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 6, flexWrap: 'wrap' }}>
            <div style={fieldLabelStyle}>{t('settings.voice_hotwords_global_label')}</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button
                type="button"
                data-testid="voice-hotwords-global-insert-arrow"
                class="settings-btn-secondary"
                style={compactHeaderBtnStyle}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => insertArrowAtCursor(globalInputRef.current, globalRaw, (next) => {
                  clearSavedFeedback();
                  setGlobalRaw(next);
                  setGlobalVoiceHotwordsRaw(next);
                })}
              >
                {t('settings.voice_hotwords_insert_arrow')}
              </button>
              <span style={{ fontSize: '11px', color: 'var(--light-text-muted, #94a3b8)', fontVariantNumeric: 'tabular-nums' }}>
                {t('settings.voice_hotwords_count', { count: globalCount, max: VOICE_HOTWORDS_MAX_TERMS })}
              </span>
            </div>
          </div>
          <textarea
            ref={globalInputRef}
            data-testid="voice-hotwords-global-input"
            maxLength={VOICE_HOTWORDS_MAX_RAW_CHARS}
            value={globalRaw}
            placeholder={t('settings.voice_hotwords_global_placeholder')}
            onInput={(e) => {
              const next = (e.currentTarget as HTMLTextAreaElement).value.slice(0, VOICE_HOTWORDS_MAX_RAW_CHARS);
              clearSavedFeedback();
              setGlobalRaw(next);
              setGlobalVoiceHotwordsRaw(next);
            }}
            style={textareaStyle}
          />
          <div style={{ fontSize: '11px', color: 'var(--light-text-muted, #64748b)', marginTop: 4 }}>
            {t('settings.voice_hotwords_hint')}
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            paddingTop: 4,
            borderTop: '1px solid rgba(148, 163, 184, 0.12)',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ minWidth: 0, flex: '1 1 200px' }}>
            <div style={fieldLabelStyle}>{t('settings.voice_hotwords_share_toggle')}</div>
            <div style={hintStyle}>{t('settings.voice_hotwords_share_desc')}</div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={shareWithOthers}
            data-testid="voice-hotwords-share-toggle"
            class={shareWithOthers ? 'settings-btn-primary' : 'settings-btn-secondary'}
            style={{ minWidth: 52, padding: '6px 12px', fontSize: '12px', flexShrink: 0 }}
            onClick={() => {
              const next = !shareWithOthers;
              clearSavedFeedback();
              setShareWithOthersState(next);
              setShareHotwordsWithOthers(next);
            }}
          >
            {shareWithOthers
              ? t('common.on', { defaultValue: 'On' })
              : t('common.off', { defaultValue: 'Off' })}
          </button>
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: 10,
            paddingTop: 4,
            flexWrap: 'wrap',
          }}
        >
          {savedFeedback && (
            <span
              data-testid="voice-hotwords-saved-status"
              role="status"
              style={{ fontSize: '12px', color: 'var(--light-success, #4ade80)', fontWeight: 500 }}
            >
              {t('settings.voice_hotwords_saved')}
            </span>
          )}
          <button
            type="button"
            data-testid="voice-hotwords-save-btn"
            class="settings-btn-primary"
            style={{ minHeight: 36, padding: '7px 16px', fontSize: '13px' }}
            onClick={handleSave}
          >
            {t('settings.voice_hotwords_save')}
          </button>
        </div>
      </div>
    </div>
  );
}
