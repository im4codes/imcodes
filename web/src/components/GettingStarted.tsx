import { useState, useEffect, useRef } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { API_KEY_SCOPE_BIND_ONLY, buildDaemonBindCommands } from '@shared/api-key-bind.js';
import { apiFetch, getApiBaseUrl } from '../api.js';
import type { ApiKeyInfo } from './ApiKeyManager.js';
import { DaemonInstallGuide } from './DaemonInstallGuide.js';

interface Props {
  keys: ApiKeyInfo[];
  onKeyCreated: () => void;
  onDeviceAppeared: () => void;
}

export function GettingStarted({ keys, onKeyCreated, onDeviceAppeared }: Props) {
  const { t } = useTranslation();
  const existingKey = keys.find((k) => !k.revokedAt);
  const [apiKey, setApiKey] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [copiedTarget, setCopiedTarget] = useState<string | null>(null);
  const [copyFallback, setCopyFallback] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const hasBindUrl = !!(apiKey || existingKey);

  // Poll for devices once we have a key
  useEffect(() => {
    if (!hasBindUrl) return;
    pollRef.current = setInterval(async () => {
      try {
        const res = await apiFetch<{ servers: unknown[] }>('/api/server');
        if (res.servers.length > 0) onDeviceAppeared();
      } catch { /* ignore */ }
    }, 5000);
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [hasBindUrl, onDeviceAppeared]);

  const handleGenerate = async () => {
    setGenerating(true);
    setCopyFallback(false);
    try {
      const res = await apiFetch<{ apiKey: string }>('/api/auth/user/me/keys', {
        method: 'POST',
        body: JSON.stringify({ label: 'first-key', scope: API_KEY_SCOPE_BIND_ONLY }),
      });
      setApiKey(res.apiKey);
      onKeyCreated();
    } catch (err) {
      console.error('Failed to generate key:', err);
    } finally {
      setGenerating(false);
    }
  };

  const handleCopy = (target: string, text: string) => {
    if (!text) return;
    if (!navigator.clipboard?.writeText) {
      setCopyFallback(true);
      return;
    }
    void Promise.resolve(navigator.clipboard.writeText(text)).then(() => {
      setCopyFallback(false);
      setCopiedTarget(target);
      setTimeout(() => setCopiedTarget((prev) => (prev === target ? null : prev)), 2000);
    }).catch(() => {
      setCopyFallback(true);
    });
  };

  // Use the configured server URL (not window.location.origin which is https://localhost on native)
  const serverUrl = (() => {
    try {
      const raw = localStorage.getItem('rcc_auth');
      if (raw) {
        const parsed = (JSON.parse(raw) as { baseUrl?: string }).baseUrl;
        if (parsed) return parsed;
      }
    } catch { /* ignore */ }
    try {
      if (typeof getApiBaseUrl === 'function') {
        const apiBase = getApiBaseUrl();
        if (apiBase) return apiBase;
      }
    } catch { /* ignore partial test mocks */ }
    return window.location.origin;
  })();

  const bindUrl = apiKey
    ? `${serverUrl}/bind/${apiKey}`
    : `${serverUrl}/bind/YOUR_API_KEY`;
  const commands = buildDaemonBindCommands(bindUrl);

  const pendingHint = !hasBindUrl
    ? t('getting_started.step2_generate_hint')
    : !apiKey && existingKey
      ? t('getting_started.existing_key_note')
      : null;

  return (
    <section class="dashboard-card getting-started-card">
      <h2 class="dashboard-card-title" style={{ marginBottom: 4 }}>{t('getting_started.title')}</h2>
      <p class="dashboard-card-subtitle" style={{ marginBottom: 20 }}>
        {t('getting_started.subtitle')}
      </p>

      {/* Step 1 */}
      <div style={{ marginBottom: 20 }}>
        <div style={{ fontWeight: 600, marginBottom: 10, color: hasBindUrl ? 'var(--light-text-muted, #94a3b8)' : 'var(--light-text, #e2e8f0)', fontSize: 15 }}>
          {hasBindUrl ? t('getting_started.step1_done') : t('getting_started.step1_pending')}
        </div>
        {!hasBindUrl && (
          <button type="button" class="btn btn-primary" onClick={handleGenerate} disabled={generating}>
            {generating ? t('api_key.generating') : t('api_key.generate')}
          </button>
        )}
      </div>

      {/* Step 2 */}
      <div>
        <div style={{ fontWeight: 600, marginBottom: 10, color: 'var(--light-text, #e2e8f0)', fontSize: 15 }}>
          {t('getting_started.step2_title')}
        </div>
        <div class="getting-started-guide-box">
          {copyFallback && (
            <div class="api-key-banner-hint" style={{ color: 'var(--light-warn, #fbbf24)' }}>{t('api_key.clipboard_fallback_hint')}</div>
          )}
          <DaemonInstallGuide
            commands={commands}
            hasRealBindKey={Boolean(apiKey)}
            downloadBaseUrl={serverUrl}
            canCopy={true}
            copiedTarget={copiedTarget}
            onCopy={handleCopy}
            unixCopyLabelKey="api_key.copy"
            compactButtons
            pendingHint={pendingHint}
          />
          <div class="api-key-banner-hint" style={{ marginTop: 12, marginBottom: 0 }}>
            {t('getting_started.rebind_hint')}
          </div>
        </div>
        {hasBindUrl && (
          <div style={{ marginTop: 14, fontSize: 13, color: 'var(--light-text-muted, #94a3b8)' }}>
            {t('getting_started.waiting_device')}
          </div>
        )}
      </div>
    </section>
  );
}
