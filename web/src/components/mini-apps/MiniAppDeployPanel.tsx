import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { MiniAppDeployResult } from '@shared/mini-apps.js';
import { deployMiniAppToTargetServer, mapMiniAppErrorCode, type MiniAppUiErrorCode } from '../../api/mini-apps.js';
import type { PreviewServerOption } from '../LocalPreviewBookmarksView.js';

export interface MiniAppDeployPanelProps {
  open: boolean;
  sourceServerId: string;
  appId: string;
  availableServers: readonly PreviewServerOption[];
  disabled?: boolean;
  onDeploySuccess?: (result: MiniAppDeployResult, targetServerId: string) => void;
  formatError: (code: MiniAppUiErrorCode) => string | null;
}

export function MiniAppDeployPanel({
  open,
  sourceServerId,
  appId,
  availableServers,
  disabled = false,
  onDeploySuccess,
  formatError,
}: MiniAppDeployPanelProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [targetServerId, setTargetServerId] = useState('');
  const [preserveData, setPreserveData] = useState(true);
  const [autoStart, setAutoStart] = useState(true);
  const [deploying, setDeploying] = useState(false);
  const [deployError, setDeployError] = useState<string | null>(null);
  const [deploySuccess, setDeploySuccess] = useState<string | null>(null);
  const [deployBookmarkPending, setDeployBookmarkPending] = useState(false);

  const mountedRef = useRef(true);
  const activeKeyRef = useRef(`${sourceServerId}\0${appId}`);
  const genRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const candidates = useMemo(
    () => availableServers.filter((s) => Boolean(s.id) && s.id !== sourceServerId),
    [availableServers, sourceServerId],
  );
  const onlineCandidates = useMemo(
    () => candidates.filter((s) => s.online === true),
    [candidates],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  useEffect(() => {
    activeKeyRef.current = `${sourceServerId}\0${appId}`;
    genRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setExpanded(false);
    setDeploying(false);
    setDeployError(null);
    setDeploySuccess(null);
    setDeployBookmarkPending(false);
    setPreserveData(true);
    setAutoStart(true);
  }, [open, sourceServerId, appId]);

  useEffect(() => {
    if (targetServerId && onlineCandidates.some((s) => s.id === targetServerId)) {
      return;
    }
    setTargetServerId(onlineCandidates[0]?.id ?? '');
  }, [onlineCandidates, targetServerId]);

  const handleDeploy = async () => {
    if (!targetServerId || deploying || disabled) return;
    const target = onlineCandidates.find((s) => s.id === targetServerId);
    if (!target) return;
    const gen = genRef.current;
    const key = activeKeyRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setDeploying(true);
    setDeployError(null);
    setDeploySuccess(null);
    setDeployBookmarkPending(false);
    try {
      const result = await deployMiniAppToTargetServer(
        sourceServerId,
        appId,
        targetServerId,
        {
          preserveData,
          autoStart,
          pinned: true,
          startImmediately: true,
          signal: controller.signal,
        },
      );
      if (!mountedRef.current || genRef.current !== gen || activeKeyRef.current !== key) return;
      const port = result.runtime?.port ?? result.manifest?.port ?? null;
      const bookmarkPending = result.bookmarkSynced === false;
      const keyName = result.upgraded
        ? (bookmarkPending ? 'miniApps.deploy.updatedBookmarkPending' : 'miniApps.deploy.updatedSuccess')
        : (bookmarkPending ? 'miniApps.deploy.deployedBookmarkPending' : 'miniApps.deploy.deployedSuccess');
      const label = t(keyName, {
        server: target.name || targetServerId,
        port: port ? `:${port}` : '',
      });
      setDeployBookmarkPending(bookmarkPending);
      setDeploySuccess(label);
      onDeploySuccess?.(result, targetServerId);
    } catch (err) {
      if (!mountedRef.current || genRef.current !== gen || activeKeyRef.current !== key) return;
      if (err && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError') return;
      const code = mapMiniAppErrorCode(err);
      setDeployError(formatError(code) ?? t('miniApps.error.generic'));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (mountedRef.current && genRef.current === gen && activeKeyRef.current === key) {
        setDeploying(false);
      }
    }
  };

  return (
    <div class="ma-deploy-section" data-testid="ma-deploy-section">
      <button
        type="button"
        class={`ma-btn ma-deploy-toggle${expanded ? ' is-active' : ''}`}
        data-testid="ma-deploy-toggle"
        disabled={disabled}
        aria-expanded={expanded}
        onClick={() => {
          setDeployError(null);
          setExpanded((prev) => !prev);
        }}
      >
        <span>{t('miniApps.deploy.toggleButton')}</span>
        <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
      </button>

      {expanded && (
        <div class="ma-deploy-panel" data-testid="ma-deploy-panel">
          <p class="ma-deploy-hint">{t('miniApps.deploy.hint')}</p>

          {onlineCandidates.length === 0 ? (
            <div class="ma-empty-box ma-deploy-empty" data-testid="ma-deploy-no-servers">
              {t('miniApps.deploy.noOnlineServers')}
            </div>
          ) : (
            <>
              <label class="ma-deploy-field">
                <span class="ma-deploy-label">{t('miniApps.deploy.targetLabel')}</span>
                <select
                  class="ma-deploy-select"
                  data-testid="ma-deploy-target-select"
                  value={targetServerId}
                  disabled={deploying || disabled}
                  onChange={(e) => setTargetServerId((e.currentTarget as HTMLSelectElement).value)}
                >
                  {onlineCandidates.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name || s.id}
                    </option>
                  ))}
                </select>
              </label>

              <label class="ma-checkbox-row">
                <input
                  type="checkbox"
                  data-testid="ma-deploy-preserve-data"
                  checked={preserveData}
                  disabled={deploying || disabled}
                  onChange={(e) => setPreserveData((e.currentTarget as HTMLInputElement).checked)}
                />
                <span>{t('miniApps.deploy.preserveData')}</span>
              </label>

              <label class="ma-checkbox-row">
                <input
                  type="checkbox"
                  data-testid="ma-deploy-auto-start"
                  checked={autoStart}
                  disabled={deploying || disabled}
                  onChange={(e) => setAutoStart((e.currentTarget as HTMLInputElement).checked)}
                />
                <span>{t('miniApps.deploy.autoStart')}</span>
              </label>

              <div class="ma-deploy-actions">
                <button
                  type="button"
                  class="ma-btn is-primary"
                  data-testid="ma-deploy-submit"
                  disabled={!targetServerId || deploying || disabled}
                  onClick={() => void handleDeploy()}
                >
                  {deploying ? t('miniApps.deploy.deploying') : t('miniApps.deploy.submitButton')}
                </button>
              </div>
            </>
          )}

          {deployError && (
            <div class="ma-alert is-error" role="alert" data-testid="ma-deploy-error">
              <span class="ma-alert-content">{deployError}</span>
            </div>
          )}

          {deploySuccess && (
            <div
              class={`ma-alert ${deployBookmarkPending ? 'is-warn' : 'is-success'}`}
              role="status"
              data-testid={deployBookmarkPending ? 'ma-deploy-bookmark-pending' : 'ma-deploy-success'}
            >
              <span class="ma-alert-content">{deploySuccess}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
