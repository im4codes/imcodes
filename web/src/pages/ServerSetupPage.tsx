import { useState, useEffect, useMemo, useRef } from 'preact/hooks';
import {
  HTTPS_SERVER_URL_PREFIX,
  buildHttpsServerUrlFromHostInput,
  mergePastedHostInput,
  stripServerUrlSchemePrefix,
} from '@shared/server-url.js';
import { shouldShowPrimaryServerInternationalBadge } from '@shared/locale-default-servers.js';
import { useTranslation } from 'react-i18next';
import {
  isNative,
  isValidServerUrl,
  normalizeServerUrl,
  setServerUrl,
  getServerList,
  addServerToList,
  removeServerFromList,
  getLocaleDefaultServers,
  isDefaultServerUrl,
  isBuiltInDefaultServerUrl,
} from '../native.js';
import { LanguageSwitcher } from '../components/LanguageSwitcher.js';
import { markFirstContentReady } from '../native-platform.js';
import { readFromClipboard } from '../util/clipboard.js';
import {
  hasNativeProPlugin,
  readSyncedCustomServersFromNativePro,
  syncCustomServersToNativePro,
} from '../pro-extension.js';

interface Props {
  onConnect: (serverUrl: string) => void | Promise<void>;
}

export function ServerSetupPage({ onConnect }: Props) {
  const { t, i18n } = useTranslation();
  const activeLocale = i18n?.resolvedLanguage || i18n?.language;
  const localeDefaultByUrl = useMemo(() => {
    const map = new Map<string, string>();
    for (const rule of getLocaleDefaultServers(activeLocale)) {
      const normalized = normalizeServerUrl(rule.url);
      if (normalized && rule.label) map.set(normalized, rule.label);
    }
    return map;
  }, [activeLocale]);
  const [servers, setServers] = useState<string[]>([]);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [inputUrl, setInputUrl] = useState('');
  const [pasteHint, setPasteHint] = useState<string | null>(null);
  const serversRef = useRef<string[]>([]);
  serversRef.current = servers;
  const listMutationGenRef = useRef(0);
  const removedUrlsInSessionRef = useRef<Set<string>>(new Set());
  const localWriteChainRef = useRef<Promise<void>>(Promise.resolve());
  const outboundSyncChainRef = useRef<Promise<void>>(Promise.resolve());
  const addPanelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const runLocalListWrite = <T,>(fn: () => Promise<T>): Promise<T> => {
    if (!hasNativeProPlugin()) return fn();
    const task = localWriteChainRef.current.catch(() => {}).then(fn);
    localWriteChainRef.current = task.then(() => undefined, () => undefined);
    return task;
  };

  const scheduleNativeCustomServersSync = (locale: string | undefined, expectedGen: number) => {
    if (!hasNativeProPlugin()) return;
    outboundSyncChainRef.current = outboundSyncChainRef.current
      .catch(() => {})
      .then(async () => {
        if (listMutationGenRef.current !== expectedGen) return;
        const updatedList = await runLocalListWrite(async () => {
          if (listMutationGenRef.current !== expectedGen) return null;
          return getServerList(locale);
        });
        if (!updatedList || listMutationGenRef.current !== expectedGen) return;
        await syncCustomServersToNativePro(
          updatedList.filter((u) => {
            const normalized = normalizeServerUrl(u) ?? u;
            return !isBuiltInDefaultServerUrl(normalized) && !removedUrlsInSessionRef.current.has(normalized);
          }),
        );
      })
      .catch(() => {});
  };

  useEffect(() => {
    markFirstContentReady();
    let cancelled = false;
    const mountListGen = listMutationGenRef.current;
    getServerList(activeLocale).then((list) => {
      if (cancelled) return;
      const visibleBase = list.filter((u) => !removedUrlsInSessionRef.current.has(u));
      setServers((prev) => {
        if (listMutationGenRef.current === mountListGen) return visibleBase;
        const merged = [...visibleBase];
        for (const u of prev) {
          if (!removedUrlsInSessionRef.current.has(u) && !merged.includes(u)) merged.push(u);
        }
        return merged;
      });
      if (!hasNativeProPlugin()) return;
      void readSyncedCustomServersFromNativePro().then(async (synced) => {
        if (cancelled || synced.length === 0 || listMutationGenRef.current !== mountListGen) return;
        const extraSynced = synced
          .map((raw) => normalizeServerUrl(raw) ?? raw)
          .filter(
            (url) =>
              isValidServerUrl(url)
              && !isBuiltInDefaultServerUrl(url)
              && !serversRef.current.some((s) => (normalizeServerUrl(s) ?? s) === url)
              && !removedUrlsInSessionRef.current.has(url),
          );
        if (extraSynced.length === 0) return;
        const persistedUrls: string[] = [];
        for (const url of extraSynced) {
          if (cancelled || listMutationGenRef.current !== mountListGen || removedUrlsInSessionRef.current.has(url)) {
            break;
          }
          const persisted = await runLocalListWrite(async () => {
            if (cancelled || listMutationGenRef.current !== mountListGen || removedUrlsInSessionRef.current.has(url)) {
              return false;
            }
            await addServerToList(url);
            return true;
          });
          if (!persisted) break;
          persistedUrls.push(url);
          if (cancelled || listMutationGenRef.current !== mountListGen) break;
        }
        if (cancelled || persistedUrls.length === 0) return;
        setServers((prev) => {
          const next = prev.filter((u) => !removedUrlsInSessionRef.current.has(u));
          for (const url of persistedUrls) {
            if (!removedUrlsInSessionRef.current.has(url) && !next.includes(url)) {
              next.push(url);
            }
          }
          return next;
        });
      });
    });
    return () => {
      cancelled = true;
    };
  }, [activeLocale]);

  const keepAddPanelVisible = () => {
    addPanelRef.current?.scrollIntoView?.({ block: 'nearest' });
  };

  useEffect(() => {
    if (!adding) return;
    inputRef.current?.focus();
    keepAddPanelVisible();
    const timer = setTimeout(keepAddPanelVisible, 180);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', keepAddPanelVisible);
    return () => {
      clearTimeout(timer);
      vv?.removeEventListener('resize', keepAddPanelVisible);
    };
  }, [adding]);

  const handleConnect = async (url: string) => {
    setConnecting(url);
    setError(null);
    try {
      if (isNative()) {
        // Native: use no-cors to bypass CORS restrictions (cross-origin self-hosted servers).
        // Response is opaque but a successful fetch confirms reachability.
        await fetch(`${url}/health`, { signal: AbortSignal.timeout(8000), mode: 'no-cors' });
      } else {
        const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error('not_ok');
      }
      const normalized = normalizeServerUrl(url) ?? url.trim().replace(/\/+$/, '');
      removedUrlsInSessionRef.current.delete(normalized);
      const mutationGen = ++listMutationGenRef.current;
      await runLocalListWrite(async () => {
        await addServerToList(url);
        await setServerUrl(url);
      });
      scheduleNativeCustomServersSync(activeLocale, mutationGen);
      await onConnect(url);
    } catch {
      setError(t('serverSetup.error'));
    } finally {
      setConnecting(null);
    }
  };

  const handleSelectExisting = async (url: string) => {
    await handleConnect(url);
  };

  const handleAdd = async () => {
    if (!inputUrl.trim()) return;
    const trimmed = buildHttpsServerUrlFromHostInput(inputUrl);
    if (!trimmed) {
      setError(t('serverSetup.errorNotHttps'));
      return;
    }
    setError(null);
    setPasteHint(null);
    if (!serversRef.current.includes(trimmed)) {
      setServers((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
    }
    setInputUrl('');
    setAdding(false);
    await handleConnect(trimmed);
  };

  const handleRemove = async (url: string, e: MouseEvent) => {
    e.stopPropagation();
    const normalized = normalizeServerUrl(url) ?? url.trim().replace(/\/+$/, '');
    removedUrlsInSessionRef.current.add(normalized);
    const mutationGen = ++listMutationGenRef.current;
    await runLocalListWrite(() => removeServerFromList(url));
    setServers((prev) => prev.filter((u) => (normalizeServerUrl(u) ?? u) !== normalized));
    scheduleNativeCustomServersSync(activeLocale, mutationGen);
  };

  const handlePaste = async () => {
    const result = await readFromClipboard();
    if (result.ok) {
      const cleaned = stripServerUrlSchemePrefix(result.text.trim());
      setInputUrl(cleaned);
      setError(null);
      setPasteHint(null);
      inputRef.current?.focus();
      requestAnimationFrame(() => {
        keepAddPanelVisible();
        const el = inputRef.current;
        if (el) {
          try {
            el.setSelectionRange(cleaned.length, cleaned.length);
          } catch {
            // Ignore selection range errors on unsupported input environments
          }
        }
      });
      return;
    }
    setPasteHint(t(result.reason === 'empty' ? 'serverSetup.pasteEmpty' : 'serverSetup.pasteUnavailable'));
  };

  const cancelAdd = () => {
    setAdding(false);
    setInputUrl('');
    setError(null);
    setPasteHint(null);
  };

  return (
    <div class="login-page">
      <div class="login-card server-setup-card">
        <div class="login-card-toolbar">
          <LanguageSwitcher />
        </div>
        <div class="server-setup-header">
          <h1>IM.codes</h1>
          <p class="server-setup-subtitle">
            {t('serverSetup.title')}
          </p>
        </div>

        {error && (
          <div class="server-setup-banner is-error">
            {error}
          </div>
        )}

        <div class="server-setup-list">
          {servers.map((url) => {
            const isVerifying = connecting === url;
            const isDimmed = Boolean(connecting && !isVerifying);
            const normalizedUrl = normalizeServerUrl(url) ?? url;
            const defaultLabel = localeDefaultByUrl.get(normalizedUrl);
            const showInternationalBadge = !defaultLabel && shouldShowPrimaryServerInternationalBadge(normalizedUrl, activeLocale);
            const removable = !isDefaultServerUrl(url, activeLocale);
            return (
              <div
                key={url}
                class={`server-setup-item${isVerifying ? ' is-verifying' : ''}${isDimmed ? ' is-dimmed' : ''}`}
                onClick={() => !connecting && handleSelectExisting(url)}
              >
                <span class="server-setup-node-dot" aria-hidden="true" />
                <div class="server-setup-item-body">
                  <div class="server-setup-url">{url}</div>
                  {isVerifying ? (
                    <div class="server-setup-status">
                      {t('serverSetup.verifying')}
                    </div>
                  ) : defaultLabel ? (
                    <div class="server-setup-status">
                      {defaultLabel}
                    </div>
                  ) : showInternationalBadge ? (
                    <div class="server-setup-status">
                      {t('serverSetup.internationalBadge')}
                    </div>
                  ) : null}
                </div>
                {!connecting && removable && (
                  <button
                    type="button"
                    class="server-setup-remove"
                    onClick={(e) => handleRemove(url, e as unknown as MouseEvent)}
                    aria-label="Remove"
                  >
                    ×
                  </button>
                )}
              </div>
            );
          })}
        </div>

        {adding ? (
          <div ref={addPanelRef} class="server-setup-add-panel">
            <div class="server-setup-input-row">
              <div class="server-setup-url-field">
                <span class="server-setup-url-prefix" aria-hidden="true">{HTTPS_SERVER_URL_PREFIX}</span>
                <input
                  ref={inputRef}
                  class="input server-setup-input"
                  type="text"
                  inputMode="url"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellcheck={false}
                  placeholder={stripServerUrlSchemePrefix(t('serverSetup.placeholder'))}
                  value={inputUrl}
                  onFocus={keepAddPanelVisible}
                  onPaste={(e) => {
                    const pasted = e.clipboardData?.getData('text/plain');
                    if (!pasted) return;
                    e.preventDefault();
                    const el = e.currentTarget;
                    const { value: next, caretPosition } = mergePastedHostInput(
                      el.value,
                      pasted,
                      el.selectionStart,
                      el.selectionEnd,
                    );
                    el.value = next;
                    setInputUrl(next);
                    setError(null);
                    setPasteHint(null);
                    requestAnimationFrame(() => {
                      try {
                        el.setSelectionRange(caretPosition, caretPosition);
                      } catch {
                        // Ignore selection range errors on unsupported input environments
                      }
                    });
                  }}
                  onInput={(e) => {
                    const el = e.currentTarget;
                    const rawValue = el.value;
                    const next = stripServerUrlSchemePrefix(rawValue);
                    if (next !== rawValue) {
                      const prevPos = el.selectionStart;
                      const delta = rawValue.length - next.length;
                      el.value = next;
                      if (typeof prevPos === 'number') {
                        const nextPos = Math.max(0, prevPos - delta);
                        try {
                          el.setSelectionRange(nextPos, nextPos);
                        } catch {
                          // Ignore selection range errors on unsupported input environments
                        }
                      }
                    }
                    setInputUrl(next);
                    setError(null);
                    setPasteHint(null);
                  }}
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleAdd();
                    if (e.key === 'Escape') cancelAdd();
                  }}
                />
              </div>
              <button
                type="button"
                class="btn btn-secondary server-setup-paste-btn"
                onClick={handlePaste}
                disabled={!!connecting}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <rect x="8" y="2" width="8" height="4" rx="1" ry="1" />
                  <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
                </svg>
                <span>{t('serverSetup.paste')}</span>
              </button>
            </div>
            {pasteHint && (
              <div class="server-setup-paste-hint" role="status">
                {pasteHint}
              </div>
            )}
            <div class="server-setup-actions">
              <button
                type="button"
                class="btn btn-primary"
                onClick={handleAdd}
                disabled={!stripServerUrlSchemePrefix(inputUrl).trim() || !!connecting}
              >
                {t('serverSetup.connect')}
              </button>
              <button
                type="button"
                class="btn btn-ghost"
                onClick={cancelAdd}
              >
                {t('common.cancel')}
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            class="btn btn-ghost server-setup-add-trigger"
            onClick={() => {
              setAdding(true);
              setError(null);
              setPasteHint(null);
            }}
            disabled={!!connecting}
          >
            {t('serverSetup.addServer')}
          </button>
        )}
      </div>
    </div>
  );
}
