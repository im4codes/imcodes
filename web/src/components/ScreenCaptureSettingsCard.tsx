import { useCallback, useEffect, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  DEFAULT_RECORD_SHORTCUT,
  DEFAULT_SCREENSHOT_SHORTCUT,
  DEFAULT_TRANSLATE_TARGET_LANG,
  type PcCaptureTranslateCapabilities,
  type PcScreenCaptureConfig,
  type PcScreenCaptureState,
  validateLoopbackHttpUrl,
} from '@shared/pc-screen-capture.js';
import { isMacPlatform } from '../keyboard-shortcuts.js';
import { getPcAppScreenCaptureBridge, type PcAppScreenCaptureBridge } from '../native-platform.js';

export interface ScreenCaptureSettingsCardProps {
  bridgeOverride?: PcAppScreenCaptureBridge | null;
  isMacOverride?: boolean;
}

const TARGET_LANG_OPTIONS = [
  { code: 'zh-Hans', labelKey: 'screen_capture.lang_zh_hans' },
  { code: 'zh-Hant', labelKey: 'screen_capture.lang_zh_hant' },
  { code: 'en', labelKey: 'screen_capture.lang_en' },
  { code: 'es', labelKey: 'screen_capture.lang_es' },
  { code: 'ru', labelKey: 'screen_capture.lang_ru' },
  { code: 'ja', labelKey: 'screen_capture.lang_ja' },
  { code: 'ko', labelKey: 'screen_capture.lang_ko' },
] as const;

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta']);

export function keyboardEventToElectronAccelerator(e: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>): string | null {
  if (MODIFIER_KEYS.has(e.key)) return null;
  const isFnKey = /^F([1-9]|1[0-9]|2[0-4])$/i.test(e.key);
  if (!e.metaKey && !e.ctrlKey && !e.altKey && !isFnKey) return null;

  const parts: string[] = [];
  if (e.metaKey || e.ctrlKey) parts.push('CommandOrControl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');

  let keyToken = e.key;
  if (keyToken === ' ') keyToken = 'Space';
  else if (keyToken.startsWith('Arrow')) keyToken = keyToken.slice(5);
  else if (keyToken.length === 1) keyToken = keyToken.toUpperCase();
  else if (isFnKey) keyToken = keyToken.toUpperCase();
  else if (e.code?.startsWith('Key') && e.code.length === 4) keyToken = e.code.slice(3).toUpperCase();
  else if (e.code?.startsWith('Digit') && e.code.length === 6) keyToken = e.code.slice(5);

  parts.push(keyToken);
  return parts.join('+');
}

export function formatAcceleratorKeycaps(accelerator: string, isMac: boolean): string[] {
  const trimmed = accelerator.trim();
  if (!trimmed) return [];
  return trimmed.split('+').filter(Boolean).map((token) => {
    const lower = token.toLowerCase();
    if (lower === 'commandorcontrol' || lower === 'cmdorctrl') return isMac ? '⌘' : 'Ctrl';
    if (lower === 'command' || lower === 'cmd' || lower === 'super') return isMac ? '⌘' : 'Win';
    if (lower === 'control' || lower === 'ctrl') return isMac ? '⌃' : 'Ctrl';
    if (lower === 'alt' || lower === 'option') return isMac ? '⌥' : 'Alt';
    if (lower === 'shift') return isMac ? '⇧' : 'Shift';
    if (token.length === 1) return token.toUpperCase();
    return token;
  });
}

function resolveCapabilityStatus(caps: PcCaptureTranslateCapabilities | null | undefined): {
  labelKey: string;
  pillClass: string;
} {
  if (!caps) return { labelKey: 'screen_capture.cap_checking', pillClass: 'sc-pill' };
  if (caps.translateAvailable) {
    if (caps.translateEngine === 'apple_translation') {
      return { labelKey: 'screen_capture.cap_apple_translation', pillClass: 'sc-pill is-ready' };
    }
    if (caps.translateEngine === 'apple_foundation_models') {
      return { labelKey: 'screen_capture.cap_apple_foundation', pillClass: 'sc-pill is-ready' };
    }
    if (caps.translateEngine === 'local_llm') {
      return { labelKey: 'screen_capture.cap_local_llm', pillClass: 'sc-pill is-ready' };
    }
  }
  if (caps.ocrAvailable) {
    return { labelKey: 'screen_capture.cap_ocr_only', pillClass: 'sc-pill is-ocr-only' };
  }
  return { labelKey: 'screen_capture.cap_unavailable', pillClass: 'sc-pill' };
}

function mapConfigErrorKey(code: string | undefined): string {
  switch (code) {
    case 'duplicate_shortcut': return 'screen_capture.err_duplicate_shortcut';
    case 'non_loopback_llm_endpoint': return 'screen_capture.err_non_loopback_url';
    case 'invalid_screenshot_shortcut':
    case 'invalid_record_shortcut': return 'screen_capture.err_invalid_shortcut';
    case 'invalid_local_llm_model': return 'screen_capture.err_invalid_model';
    case 'invalid_translate_target_lang': return 'screen_capture.err_invalid_target_lang';
    case 'invalid_config': return 'screen_capture.err_invalid_config';
    default: return 'screen_capture.err_save_failed';
  }
}

function mapActionErrorKey(code: string | undefined): string {
  switch (code) {
    case 'screen_permission_denied': return 'screen_capture.permission_denied';
    case 'overlay_unavailable': return 'screen_capture.err_overlay_unavailable';
    case 'recording_already_active': return 'screen_capture.err_recording_already_active';
    case 'recording_not_active': return 'screen_capture.err_recording_not_active';
    case 'screenshot_failed': return 'screen_capture.err_screenshot_failed';
    case 'recording_failed': return 'screen_capture.err_recording_failed';
    default: return 'screen_capture.err_action_failed';
  }
}

function mapShortcutErrorKey(code: string | null | undefined): string {
  if (code === 'shortcut_conflict') return 'screen_capture.err_shortcut_conflict';
  return 'screen_capture.err_shortcut_register_failed';
}

export function ScreenCaptureSettingsCard({
  bridgeOverride,
  isMacOverride,
}: ScreenCaptureSettingsCardProps) {
  const { t } = useTranslation();
  const bridge = bridgeOverride !== undefined ? bridgeOverride : getPcAppScreenCaptureBridge();
  const isMac = isMacOverride ?? isMacPlatform();

  const [state, setState] = useState<PcScreenCaptureState | null>(null);
  const [capabilities, setCapabilities] = useState<PcCaptureTranslateCapabilities | null>(null);
  const [recordingSlot, setRecordingSlot] = useState<'screenshot' | 'record' | null>(null);
  const [llmEndpointDraft, setLlmEndpointDraft] = useState('');
  const [llmModelDraft, setLlmModelDraft] = useState('');
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!bridge) return undefined;
    let active = true;
    void bridge.getState?.().then((next) => {
      if (!active || !next) return;
      setState(next);
      setCapabilities(next.capabilities);
      setLlmEndpointDraft(next.config.localLlmEndpoint);
      setLlmModelDraft(next.config.localLlmModel);
    }).catch(() => {});

    void bridge.getCapabilities?.().then((caps) => {
      if (!active || !caps) return;
      setCapabilities(caps);
    }).catch(() => {});

    const unsub = bridge.onChanged?.((next) => {
      if (!active || !next) return;
      setState(next);
      setCapabilities(next.capabilities);
    });
    return () => {
      active = false;
      unsub?.();
    };
  }, [bridge]);

  const applyConfigPatch = useCallback(async (patch: Partial<PcScreenCaptureConfig>) => {
    if (!bridge?.updateConfig || !state) return;
    setBusy(true);
    setNotice(null);
    try {
      const nextConfig: PcScreenCaptureConfig = { ...state.config, ...patch };
      const res = await bridge.updateConfig(nextConfig);
      if (res?.state) {
        setState(res.state);
        setCapabilities(res.state.capabilities);
        setLlmEndpointDraft(res.state.config.localLlmEndpoint);
        setLlmModelDraft(res.state.config.localLlmModel);
      }
      if (res?.ok) {
        setNotice({ kind: 'ok', text: t('screen_capture.saved') });
      } else {
        setNotice({ kind: 'err', text: t(mapConfigErrorKey(res?.error)) });
      }
    } catch {
      setNotice({ kind: 'err', text: t('screen_capture.err_save_failed') });
    } finally {
      setBusy(false);
    }
  }, [bridge, state, t]);

  useEffect(() => {
    if (!recordingSlot) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setRecordingSlot(null);
        return;
      }
      const accelerator = keyboardEventToElectronAccelerator(e);
      if (!accelerator) return;
      setRecordingSlot(null);
      if (recordingSlot === 'screenshot') {
        void applyConfigPatch({ screenshotShortcut: accelerator });
      } else {
        void applyConfigPatch({ recordShortcut: accelerator });
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [applyConfigPatch, recordingSlot]);

  if (!bridge) return null;

  const config = state?.config;
  const permissionBlocked = state?.permissionStatus === 'denied' || state?.permissionStatus === 'restricted';
  const capabilityStatus = resolveCapabilityStatus(capabilities ?? state?.capabilities);
  const screenshotKeycaps = formatAcceleratorKeycaps(config?.screenshotShortcut ?? DEFAULT_SCREENSHOT_SHORTCUT, isMac);
  const recordKeycaps = formatAcceleratorKeycaps(config?.recordShortcut ?? DEFAULT_RECORD_SHORTCUT, isMac);
  const screenshotErr = state?.shortcutErrors?.screenshot ?? null;
  const recordErr = state?.shortcutErrors?.record ?? null;

  const handleSaveLlm = () => {
    const trimmed = llmEndpointDraft.trim();
    if (trimmed && !validateLoopbackHttpUrl(trimmed)) {
      setNotice({ kind: 'err', text: t('screen_capture.err_non_loopback_url') });
      return;
    }
    void applyConfigPatch({
      localLlmEndpoint: trimmed,
      localLlmModel: llmModelDraft.trim(),
    });
  };

  const handleTrigger = async (action: 'screenshot' | 'start_recording' | 'stop_recording') => {
    setNotice(null);
    try {
      const res = action === 'screenshot'
        ? await bridge.startScreenshot?.()
        : action === 'start_recording'
          ? await bridge.startRecording?.()
          : await bridge.stopRecording?.();
      if (res?.state) {
        setState(res.state);
        setCapabilities(res.state.capabilities);
      }
      if (res && !res.ok) {
        setNotice({ kind: 'err', text: t(mapActionErrorKey(res.error)) });
      }
    } catch {
      setNotice({ kind: 'err', text: t('screen_capture.err_action_failed') });
    }
  };

  return (
    <section class="settings-card sc-card" data-testid="screen-capture-settings-card">
      <div class="sc-card-head">
        <div>
          <h2 class="settings-card-heading sc-card-title">{t('screen_capture.title')}</h2>
          <p class="sc-card-desc">{t('screen_capture.desc')}</p>
        </div>
        <label class="sc-toggle-label">
          <input
            type="checkbox"
            data-testid="screen-capture-enabled-toggle"
            checked={config?.enabled ?? true}
            disabled={!config || busy}
            onChange={(e) => {
              void applyConfigPatch({ enabled: (e.currentTarget as HTMLInputElement).checked });
            }}
          />
          <span>{t('screen_capture.enabled')}</span>
        </label>
      </div>

      {permissionBlocked && (
        <div class="sc-banner is-warn" data-testid="screen-capture-permission-warning">
          <span>{t('screen_capture.permission_denied')}</span>
          <button
            type="button"
            class="settings-btn-secondary sc-compact-btn"
            onClick={() => { void bridge.openPermissionSettings?.(); }}
          >
            {t('screen_capture.open_permission_settings')}
          </button>
        </div>
      )}

      {notice && (
        <div
          class={`sc-banner ${notice.kind === 'ok' ? 'is-ok' : 'is-err'}`}
          data-testid="screen-capture-notice"
          role="status"
        >
          <span>{notice.text}</span>
        </div>
      )}

      <div class="sc-shortcut-list">
        <div class="sc-shortcut-row">
          <div class="sc-shortcut-meta">
            <span class="sc-shortcut-name">{t('screen_capture.shortcut_screenshot')}</span>
            {screenshotErr && (
              <p class="sc-shortcut-error" data-testid="screen-capture-screenshot-error">
                {t(mapShortcutErrorKey(screenshotErr))}
              </p>
            )}
          </div>
          <div class="sc-shortcut-controls">
            <span class="sc-keycaps" data-testid="screen-capture-screenshot-keycaps">
              {recordingSlot === 'screenshot' ? (
                <span class="sc-kbd-unset">{t('screen_capture.recording_prompt')}</span>
              ) : screenshotKeycaps.length > 0 ? (
                screenshotKeycaps.map((cap, idx) => <kbd key={`${cap}-${idx}`} class="sc-kbd">{cap}</kbd>)
              ) : (
                <span class="sc-kbd-unset">{t('screen_capture.shortcut_unset')}</span>
              )}
            </span>
            <button
              type="button"
              class="settings-btn-secondary sc-compact-btn"
              data-testid="screen-capture-record-screenshot-btn"
              disabled={!config || busy}
              onClick={() => setRecordingSlot(recordingSlot === 'screenshot' ? null : 'screenshot')}
            >
              {recordingSlot === 'screenshot' ? t('screen_capture.cancel_record') : t('screen_capture.record_shortcut')}
            </button>
            <button
              type="button"
              class="settings-btn-secondary sc-compact-btn"
              data-testid="screen-capture-reset-screenshot-btn"
              disabled={!config || busy}
              onClick={() => { void applyConfigPatch({ screenshotShortcut: DEFAULT_SCREENSHOT_SHORTCUT }); }}
            >
              {t('screen_capture.reset')}
            </button>
          </div>
        </div>

        <div class="sc-shortcut-row">
          <div class="sc-shortcut-meta">
            <span class="sc-shortcut-name">{t('screen_capture.shortcut_record')}</span>
            {recordErr && (
              <p class="sc-shortcut-error" data-testid="screen-capture-record-error">
                {t(mapShortcutErrorKey(recordErr))}
              </p>
            )}
          </div>
          <div class="sc-shortcut-controls">
            <span class="sc-keycaps" data-testid="screen-capture-record-keycaps">
              {recordingSlot === 'record' ? (
                <span class="sc-kbd-unset">{t('screen_capture.recording_prompt')}</span>
              ) : recordKeycaps.length > 0 ? (
                recordKeycaps.map((cap, idx) => <kbd key={`${cap}-${idx}`} class="sc-kbd">{cap}</kbd>)
              ) : (
                <span class="sc-kbd-unset">{t('screen_capture.shortcut_unset')}</span>
              )}
            </span>
            <button
              type="button"
              class="settings-btn-secondary sc-compact-btn"
              data-testid="screen-capture-record-video-btn"
              disabled={!config || busy}
              onClick={() => setRecordingSlot(recordingSlot === 'record' ? null : 'record')}
            >
              {recordingSlot === 'record' ? t('screen_capture.cancel_record') : t('screen_capture.record_shortcut')}
            </button>
            <button
              type="button"
              class="settings-btn-secondary sc-compact-btn"
              data-testid="screen-capture-reset-record-btn"
              disabled={!config || busy}
              onClick={() => { void applyConfigPatch({ recordShortcut: DEFAULT_RECORD_SHORTCUT }); }}
            >
              {t('screen_capture.reset')}
            </button>
          </div>
        </div>
      </div>

      <div class="sc-action-row">
        <button
          type="button"
          class="settings-btn-primary sc-compact-btn"
          data-testid="screen-capture-trigger-screenshot-btn"
          disabled={!config}
          onClick={() => { void handleTrigger('screenshot'); }}
        >
          {t('screen_capture.action_screenshot')}
        </button>
        {state?.recordingActive ? (
          <button
            type="button"
            class="settings-btn-secondary sc-compact-btn"
            data-testid="screen-capture-stop-recording-btn"
            onClick={() => { void handleTrigger('stop_recording'); }}
          >
            {t('screen_capture.action_stop_recording')}
          </button>
        ) : (
          <button
            type="button"
            class="settings-btn-secondary sc-compact-btn"
            data-testid="screen-capture-trigger-recording-btn"
            disabled={!config}
            onClick={() => { void handleTrigger('start_recording'); }}
          >
            {t('screen_capture.action_record')}
          </button>
        )}
      </div>

      <div class="sc-cap-section">
        <div class="sc-cap-head">
          <h3 class="sc-cap-title">{t('screen_capture.ocr_translate_title')}</h3>
          <span class={capabilityStatus.pillClass} data-testid="screen-capture-capability-badge">
            {t(capabilityStatus.labelKey)}
          </span>
        </div>

        <label class="sc-field sc-field-inline">
          <span>{t('screen_capture.target_lang')}</span>
          <select
            class="settings-input"
            data-testid="screen-capture-target-lang-select"
            value={config?.translateTargetLang ?? DEFAULT_TRANSLATE_TARGET_LANG}
            disabled={!config || busy}
            onChange={(e) => {
              void applyConfigPatch({ translateTargetLang: (e.currentTarget as HTMLSelectElement).value });
            }}
          >
            {TARGET_LANG_OPTIONS.map((opt) => (
              <option key={opt.code} value={opt.code}>{t(opt.labelKey)}</option>
            ))}
          </select>
        </label>

        <details class="sc-llm-details" data-testid="screen-capture-llm-details">
          <summary>{t('screen_capture.local_llm_title')}</summary>
          <div class="sc-llm-body">
            <p class="sc-hint">{t('screen_capture.local_llm_hint')}</p>
            <div class="sc-llm-grid">
              <label class="sc-field">
                <span>{t('screen_capture.local_llm_endpoint')}</span>
                <input
                  type="url"
                  class="settings-input"
                  data-testid="screen-capture-llm-endpoint-input"
                  placeholder="http://127.0.0.1:11434"
                  value={llmEndpointDraft}
                  onInput={(e) => setLlmEndpointDraft((e.currentTarget as HTMLInputElement).value)}
                />
              </label>
              <label class="sc-field">
                <span>{t('screen_capture.local_llm_model')}</span>
                <input
                  type="text"
                  class="settings-input"
                  data-testid="screen-capture-llm-model-input"
                  list="screen-capture-llm-models"
                  placeholder="qwen2.5:7b"
                  value={llmModelDraft}
                  onInput={(e) => setLlmModelDraft((e.currentTarget as HTMLInputElement).value)}
                />
                {(capabilities?.localLlmModels?.length ?? 0) > 0 && (
                  <datalist id="screen-capture-llm-models">
                    {capabilities!.localLlmModels!.map((m) => (
                      <option key={m} value={m} />
                    ))}
                  </datalist>
                )}
              </label>
            </div>
            <div class="sc-llm-actions">
              <button
                type="button"
                class="settings-btn-secondary sc-compact-btn"
                data-testid="screen-capture-llm-save-btn"
                disabled={!config || busy}
                onClick={handleSaveLlm}
              >
                {t('screen_capture.save')}
              </button>
            </div>
          </div>
        </details>
      </div>
    </section>
  );
}
