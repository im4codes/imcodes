import { useState, useEffect, useRef } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { listPasskeys, deletePasskey } from '../api.js';
import type { PasskeyCredential } from '../api.js';
import {
  cancelWebAuthnCeremony,
  classifyPasskeyError,
} from '../passkey-errors.js';
import { registerPasskeyForCurrentAccount } from '../passkey-add.js';

interface Props {
  serverUrl?: string | null;
  onPasskeyChanged?: (hasPasskey: boolean) => void;
}

export function PasskeyManager({ serverUrl, onPasskeyChanged }: Props = {}) {
  const { t } = useTranslation();
  const [credentials, setCredentials] = useState<PasskeyCredential[]>([]);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [deviceName, setDeviceName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [slowNotice, setSlowNotice] = useState<string | null>(null);
  const [promptPending, setPromptPending] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const slowTimerOwnerIdRef = useRef<number | null>(null);
  const activeCeremonyIdRef = useRef(0);
  const mountedRef = useRef(true);

  const clearSlowWatchdog = (clearNotice = true, ownerId?: number) => {
    if (ownerId !== undefined && slowTimerOwnerIdRef.current !== ownerId) {
      return;
    }
    slowTimerOwnerIdRef.current = null;
    if (clearNotice && mountedRef.current) setSlowNotice(null);
  };

  const cancelPendingAdd = (unmounting = false) => {
    activeCeremonyIdRef.current += 1;
    if (!unmounting && mountedRef.current) {
      setPromptPending(false);
      setAdding(false);
      setError(null);
      clearSlowWatchdog(true);
    } else {
      clearSlowWatchdog(false);
    }
    cancelWebAuthnCeremony();
  };

  const load = async () => {
    try {
      const res = await listPasskeys();
      setCredentials(res.credentials);
      return res.credentials;
    } catch {
      // user may not have any passkeys yet
      return null;
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    return () => {
      mountedRef.current = false;
      cancelPendingAdd(true);
    };
  }, []);

  const handleAdd = async () => {
    const ceremonyId = ++activeCeremonyIdRef.current;
    const isActive = () => mountedRef.current && activeCeremonyIdRef.current === ceremonyId;
    setAdding(true);
    setError(null);
    clearSlowWatchdog(true);
    slowTimerOwnerIdRef.current = ceremonyId;
    try {
      const res = await registerPasskeyForCurrentAccount({
        deviceName,
        serverUrl,
        onSlowPrompt: () => {
          if (slowTimerOwnerIdRef.current === ceremonyId && isActive()) {
            setSlowNotice(t('login.passkey_slow_prompt'));
          }
        },
        onClearSlowPrompt: () => {
          clearSlowWatchdog(true, ceremonyId);
        },
        onPromptPendingChange: (pending) => {
          if (isActive()) setPromptPending(pending);
        },
        isActive,
      });
      if (!isActive() || res.aborted) return;
      setDeviceName('');
      await load();
      onPasskeyChanged?.(true);
    } catch (err: unknown) {
      if (!isActive()) return;
      setError(t(classifyPasskeyError(err, 'passkey.add_error')));
    } finally {
      if (isActive()) {
        clearSlowWatchdog(true, ceremonyId);
        setPromptPending(false);
        setAdding(false);
      }
    }
  };

  const handleDelete = async (credId: string) => {
    try {
      await deletePasskey(credId);
      setCredentials((prev) => {
        const next = prev.filter((c) => c.id !== credId);
        onPasskeyChanged?.(next.length > 0);
        return next;
      });
    } catch {
      setError(t('passkey.delete_error'));
    } finally {
      setConfirmDelete(null);
    }
  };

  const formatDate = (ts: number | null) => {
    if (!ts) return '—';
    return new Date(ts).toLocaleDateString();
  };

  return (
    <section class="dashboard-card passkey-manager">
      <div class="dashboard-card-header">
        <h2 class="dashboard-card-title">{t('passkey.title')}</h2>
      </div>

      {error && (
        <div class="dashboard-error">{error}</div>
      )}
      {slowNotice && (
        <div role="status" class="dashboard-muted" style={{ color: 'var(--light-warn, #fbbf24)', marginBottom: 10 }}>
          <span>{slowNotice}</span>
          {promptPending && (
            <button
              type="button"
              class="btn btn-ghost"
              data-testid="passkey-manager-cancel-pending"
              style={{ marginLeft: 8, padding: '2px 8px', fontSize: 12, textDecoration: 'underline' }}
              onClick={() => cancelPendingAdd(false)}
            >
              {t('common.cancel')}
            </button>
          )}
        </div>
      )}

      {loading ? (
        <p class="dashboard-muted" style={{ margin: 0 }}>{t('common.loading')}</p>
      ) : (
        <>
          {credentials.length === 0 ? (
            <p class="dashboard-muted" style={{ marginTop: 0, marginBottom: 14 }}>{t('passkey.none')}</p>
          ) : (
            <div class="passkey-list">
              {credentials.map((cred) => (
                <div key={cred.id} class="passkey-row">
                  <div class="passkey-row-main">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--light-text-muted, #94a3b8)" stroke-width="2" style={{ flexShrink: 0 }}>
                      <path d="M12 2C9.24 2 7 4.24 7 7c0 2.08 1.26 3.86 3.08 4.63L9 22h6l-1.08-10.37C15.74 10.86 17 9.08 17 7c0-2.76-2.24-5-5-5z"/>
                      <circle cx="12" cy="7" r="2"/>
                    </svg>
                    <div class="passkey-row-text">
                      <div class="passkey-row-name">{cred.deviceName ?? t('passkey.unnamed')}</div>
                      <div class="passkey-row-meta">
                        {t('passkey.added')} {formatDate(cred.createdAt)}
                        {cred.lastUsedAt ? ` · ${t('passkey.last_used')} ${formatDate(cred.lastUsedAt)}` : ''}
                      </div>
                    </div>
                  </div>
                  <div class="passkey-row-actions">
                    {confirmDelete === cred.id ? (
                      <>
                        <button type="button" class="btn btn-danger" style={{ fontSize: 12, padding: '4px 10px' }} onClick={() => void handleDelete(cred.id)}>
                          {t('common.confirm')}
                        </button>
                        <button type="button" class="btn btn-ghost" style={{ fontSize: 12, padding: '4px 10px' }} onClick={() => setConfirmDelete(null)}>
                          {t('common.cancel')}
                        </button>
                      </>
                    ) : (
                      <button type="button" class="btn btn-ghost" style={{ fontSize: 12, padding: '4px 10px', color: 'var(--light-danger, #f87171)' }} onClick={() => setConfirmDelete(cred.id)}>
                        {t('common.delete')}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          <div class="dashboard-inline-form">
            <input
              class="input"
              type="text"
              placeholder={t('passkey.device_name_placeholder')}
              value={deviceName}
              onInput={(e) => setDeviceName((e.target as HTMLInputElement).value)}
              maxLength={100}
            />
            <button type="button" class="btn btn-primary" onClick={handleAdd} disabled={adding}>
              {adding ? t('common.loading') : t('passkey.add')}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
