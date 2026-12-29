import { Component } from 'preact';
import type { ComponentChildren } from 'preact';
import i18next from 'i18next';
import { dispatchAppUpdateRequired, getLoadedWebBuildId, isChunkLoadFailure } from '../app-update.js';
import { dismissHtmlSplashForDirectEntry } from '../html-splash.js';

interface Props {
  fallback?: ComponentChildren;
  fullScreen?: boolean;
  children: ComponentChildren;
}

interface State {
  error: Error | null;
}

/**
 * localStorage ring of recent boundary crashes. The chat-area "组件错误" had
 * been recurring for months and was undiagnosable because the boundary
 * swallowed the error: nothing surfaced it and nothing persisted it. Keep the
 * last few crashes (message + stack head + component stack head + build id)
 * so a screenshot or a quick localStorage dump identifies the culprit.
 */
export const ERROR_BOUNDARY_LOG_KEY = 'imcodes_error_boundary_log';
const ERROR_BOUNDARY_LOG_MAX = 10;

interface BoundaryErrorRecord {
  at: number;
  buildId: string | null;
  message: string;
  stack?: string;
  componentStack?: string;
}

function persistBoundaryError(record: BoundaryErrorRecord): void {
  try {
    const raw = window.localStorage.getItem(ERROR_BOUNDARY_LOG_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    const list = Array.isArray(parsed) ? parsed : [];
    list.push(record);
    window.localStorage.setItem(
      ERROR_BOUNDARY_LOG_KEY,
      JSON.stringify(list.slice(-ERROR_BOUNDARY_LOG_MAX)),
    );
  } catch { /* storage unavailable/full — never let diagnostics crash the fallback */ }
}

function headLines(text: string | undefined | null, lines: number): string | undefined {
  if (!text) return undefined;
  return text.split('\n').slice(0, lines).join('\n');
}

export function safeBoundaryT(key: string, fallback: string): string {
  if (!i18next.isInitialized) return fallback;
  const value = i18next.t(key, fallback);
  return typeof value === 'string' && value.trim() ? value : fallback;
}

export function recordErrorBoundaryCrash(
  error: Error,
  componentStack?: string,
  logTag = '[ErrorBoundary]',
): void {
  console.error(logTag, error, componentStack);
  persistBoundaryError({
    at: Date.now(),
    buildId: getLoadedWebBuildId(),
    message: error?.message ? String(error.message) : String(error),
    stack: headLines(error?.stack, 6),
    componentStack: headLines(componentStack, 6),
  });
  if (isChunkLoadFailure(error)) {
    dispatchAppUpdateRequired({
      reason: 'chunk_load_failed',
      loadedBuildId: getLoadedWebBuildId(),
      blocking: true,
    });
  }
}

/** Catches render errors in children — prevents one broken panel from crashing the whole app. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, errorInfo?: { componentStack?: string }) {
    dismissHtmlSplashForDirectEntry();
    recordErrorBoundaryCrash(error, errorInfo?.componentStack, '[ErrorBoundary]');
  }

  render() {
    if (this.state.error) {
      const chunkLoadFailure = isChunkLoadFailure(this.state.error);
      const detail = this.state.error?.message ? String(this.state.error.message) : String(this.state.error);
      const buttonStyle = {
        background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.06))',
        border: '1px solid var(--light-border, rgba(255, 255, 255, 0.14))',
        color: 'var(--light-text-muted, #94a3b8)',
        padding: this.props.fullScreen ? '8px 16px' : '4px 12px',
        borderRadius: this.props.fullScreen ? 8 : 4,
        cursor: 'pointer',
        fontSize: this.props.fullScreen ? 13 : 11,
      };
      return this.props.fallback ?? (
        <div
          data-testid={this.props.fullScreen ? 'root-error-boundary' : undefined}
          style={this.props.fullScreen
            ? {
                minHeight: '100vh',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 12,
                padding: 24,
                fontSize: 13,
                background: 'var(--light-bg, #0a0e1a)',
                color: 'var(--light-danger, #ef4444)',
                textAlign: 'center',
              }
            : { padding: 12, fontSize: 11, color: 'var(--light-danger, #ef4444)', textAlign: 'center' }}
        >
          <div>
            {chunkLoadFailure
              ? safeBoundaryT('appUpdate.error_reload_message', 'App updated — reload to continue')
              : safeBoundaryT('appUpdate.error_retry_message', 'Component error — tap to retry')}
          </div>
          {this.props.fullScreen ? (
            <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
              <button style={buttonStyle} onClick={() => this.setState({ error: null })}>
                {safeBoundaryT('appUpdate.retry', 'Retry')}
              </button>
              <button
                style={chunkLoadFailure
                  ? { ...buttonStyle, borderColor: 'var(--chrome-accent, #0ea5e9)', color: 'var(--light-text, #e2e8f0)', fontWeight: 600 }
                  : buttonStyle}
                onClick={() => window.location.reload()}
              >
                {safeBoundaryT('appUpdate.reload', 'Reload')}
              </button>
            </div>
          ) : (
            <button
              style={{ ...buttonStyle, display: 'block', margin: '8px auto' }}
              onClick={() => chunkLoadFailure ? window.location.reload() : this.setState({ error: null })}
            >
              {chunkLoadFailure
                ? safeBoundaryT('appUpdate.reload', 'Reload')
                : safeBoundaryT('appUpdate.retry', 'Retry')}
            </button>
          )}
          {!chunkLoadFailure && (
            // Raw error message (dynamic data, not a translatable label) so a
            // screenshot of this fallback is enough to identify the crash.
            <div style={{ marginTop: 6, fontSize: 10, color: 'var(--light-text-muted, #64748b)', wordBreak: 'break-all', maxWidth: 480, marginLeft: 'auto', marginRight: 'auto' }}>
              {detail.slice(0, 300)}
            </div>
          )}
        </div>
      );
    }
    return this.props.children;
  }
}
