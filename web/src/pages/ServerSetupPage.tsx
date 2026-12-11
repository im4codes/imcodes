import { useState, useEffect, useMemo, useRef } from 'preact/hooks';
import { isLoopbackServerHostname } from '@shared/locale-default-servers.js';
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
import { readFromClipboard } from '../util/clipboard.js';
import {
  checkCanAddCustomServer,
  hasNativeProPlugin,
  openNativeProPaywall,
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
  const [httpWarning, setHttpWarning] = useState(false);
  const [pasteHint, setPasteHint] = useState<string | null>(null);
  const [checkingProQuota, setCheckingProQuota] = useState(false);
  const serversRef = useRef<string[]>([]);
  serversRef.current = servers;
  const baseListLoadedRef = useRef(false);
  const addRequestGenRef = useRef(0);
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
    let cancelled = false;
    baseListLoadedRef.current = false;
    const mountListGen = listMutationGenRef.current;
    getServerList(activeLocale).then((list) => {
      if (cancelled) return;
      baseListLoadedRef.current = true;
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
      addRequestGenRef.current += 1;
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
    addRequestGenRef.current += 1;
    setCheckingProQuota(false);
    await handleConnect(url);
  };

  const handleAdd = async () => {
    const rawTrimmed = inputUrl.trim().replace(/\/$/, '');
    if (!rawTrimmed) return;
    if (!isValidServerUrl(rawTrimmed)) {
      setError(t('serverSetup.errorNotHttps'));
      return;
    }
    const trimmed = normalizeServerUrl(rawTrimmed) ?? rawTrimmed;
    if (hasNativeProPlugin()) {
      const requestGen = ++addRequestGenRef.current;
      setCheckingProQuota(true);
      try {
        const knownServers = baseListLoadedRef.current
          ? serversRef.current
          : await getServerList(activeLocale);
        if (addRequestGenRef.current !== requestGen) return;
        const normalizedKnown = knownServers.map((u) => normalizeServerUrl(u) ?? u);
        const isNewCustomServer =
          !isBuiltInDefaultServerUrl(trimmed)
          && !normalizedKnown.includes(trimmed);
        if (isNewCustomServer) {
          const customCount = normalizedKnown.filter((u) => !isBuiltInDefaultServerUrl(u)).length;
          const quota = await checkCanAddCustomServer(customCount);
          if (addRequestGenRef.current !== requestGen) return;
          if (!quota.allowed) {
            const paywall = await openNativeProPaywall('server_limit');
            if (addRequestGenRef.current !== requestGen || !paywall.unlocked) return;
          }
        }
      } finally {
        if (addRequestGenRef.current === requestGen) {
          setCheckingProQuota(false);
        }
      }
      if (addRequestGenRef.current !== requestGen) return;
    }
    // Warn if using HTTP on a non-localhost host
    try {
      const parsed = new URL(trimmed);
      setHttpWarning(parsed.protocol === 'http:' && !isLoopbackServerHostname(parsed.hostname));
    } catch {
      setHttpWarning(false);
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
      setInputUrl(result.text);
      setError(null);
      setPasteHint(null);
      inputRef.current?.focus();
      requestAnimationFrame(keepAddPanelVisible);
      return;
    }
    setPasteHint(t(result.reason === 'empty' ? 'serverSetup.pasteEmpty' : 'serverSetup.pasteUnavailable'));
  };

  const cancelAdd = () => {
    addRequestGenRef.current += 1;
    setCheckingProQuota(false);
    setAdding(false);
    setInputUrl('');
    setError(null);
    setPasteHint(null);
  };

  return (
    <div class="login-page">
      <div class="login-card server-setup-card">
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

        {httpWarning && (
          <div class="server-setup-banner is-warning">
            {t('serverSetup.httpWarning')}
          </div>
        )}

        <div class="server-setup-list">
          {servers.map((url) => {
            const isVerifying = connecting === url;
            const isDimmed = Boolean(connecting && !isVerifying);
            const defaultLabel = localeDefaultByUrl.get(normalizeServerUrl(url) ?? url);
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
              <input
                ref={inputRef}
                class="input server-setup-input"
                type="url"
                placeholder={t('serverSetup.placeholder')}
                value={inputUrl}
                onFocus={keepAddPanelVisible}
                onInput={(e) => {
                  setInputUrl((e.target as HTMLInputElement).value);
                  setError(null);
                  setPasteHint(null);
                }}
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleAdd();
                  if (e.key === 'Escape') cancelAdd();
                }}
              />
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
                disabled={!inputUrl.trim() || !!connecting || checkingProQuota}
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
