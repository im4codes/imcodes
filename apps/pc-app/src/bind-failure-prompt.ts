import { normalizePcAppLocale, tPcApp } from './i18n.js';
import { MAIN_WINDOW_WEB_PREFERENCES } from './security.js';
import { escapeHtml, type PromptWindowFactory } from './server-prompt.js';

export const BIND_FAILURE_PROMPT_ORIGIN = 'https://imcodes-bind-prompt.local';

export type BindFailurePromptOutcome = 'retry' | 'close';

export interface BindFailurePromptOptions {
  locale?: string;
  severity: 'warning' | 'error';
  title: string;
  message: string;
  checkNote?: string;
  errorText?: string;
  manualCommand?: string;
  controlledNodeNote?: string;
  copiedTarget?: 'error' | 'command' | null;
}

export function buildBindFailurePromptDataUrl(opts: BindFailurePromptOptions): string {
  const locale = normalizePcAppLocale(opts.locale ?? Intl.DateTimeFormat().resolvedOptions().locale);
  const errorDetailsLabel = escapeHtml(tPcApp(locale, 'bind.failure.errorDetailsLabel'));
  const manualCommandLabel = escapeHtml(tPcApp(locale, 'bind.failure.manualCommandLabel'));
  const copyErrorLabel = escapeHtml(tPcApp(locale, 'bind.failure.copyError'));
  const copyCommandLabel = escapeHtml(tPcApp(locale, 'bind.failure.copyCommand'));
  const copiedLabel = escapeHtml(tPcApp(locale, 'bind.failure.copied'));
  const retryLabel = escapeHtml(tPcApp(locale, 'bind.failure.retry'));
  const closeLabel = escapeHtml(tPcApp(locale, 'bind.failure.close'));
  const controlledNodeTitle = escapeHtml(tPcApp(locale, 'bind.failure.controlledNodeTitle'));

  const errorText = opts.errorText?.trim() ?? '';
  const manualCommand = opts.manualCommand?.trim() ?? '';
  const checkBlock = opts.checkNote?.trim()
    ? `<p class="check-note">${escapeHtml(opts.checkNote.trim())}</p>`
    : '';
  const errorBlock = errorText
    ? `<div class="field">
        <div class="field-label">${errorDetailsLabel}</div>
        <pre class="code-box" data-box="error">${escapeHtml(errorText)}</pre>
      </div>`
    : '';
  const manualCommandBlock = manualCommand
    ? `<details class="cmd-details">
        <summary>${manualCommandLabel}</summary>
        <pre class="code-box" data-box="command">${escapeHtml(manualCommand)}</pre>
      </details>`
    : '';
  const controlledNodeBlock = opts.controlledNodeNote?.trim()
    ? `<div class="field">
        <div class="field-label">${controlledNodeTitle}</div>
        <div class="info-box" data-box="controlled-node">${escapeHtml(opts.controlledNodeNote.trim())}</div>
      </div>`
    : '';
  const copyErrorAction = errorText
    ? `<a class="btn${opts.copiedTarget === 'error' ? ' is-copied' : ''}" data-action="copy-error" href="${BIND_FAILURE_PROMPT_ORIGIN}/copy-error">${opts.copiedTarget === 'error' ? copiedLabel : copyErrorLabel}</a>`
    : '';
  const copyCommandAction = manualCommand
    ? `<a class="btn${opts.copiedTarget === 'command' ? ' is-copied' : ''}" data-action="copy-command" href="${BIND_FAILURE_PROMPT_ORIGIN}/copy-command">${opts.copiedTarget === 'command' ? copiedLabel : copyCommandLabel}</a>`
    : '';

  const badgeColor = opts.severity === 'warning' ? '#fbbf24' : '#f87171';
  const badgeBg = opts.severity === 'warning'
    ? 'rgba(251, 191, 36, 0.14)'
    : 'rgba(248, 113, 113, 0.14)';
  const badgeBorder = opts.severity === 'warning'
    ? 'rgba(251, 191, 36, 0.35)'
    : 'rgba(248, 113, 113, 0.35)';

  const html = `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
  <title>${escapeHtml(opts.title)}</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background:
        radial-gradient(circle at 20% 15%, rgba(34, 211, 238, 0.08), transparent 45%),
        radial-gradient(circle at 80% 85%, rgba(52, 211, 153, 0.06), transparent 45%),
        #070b14;
      color: #e2e8f0;
      padding: 18px;
      display: flex;
      align-items: stretch;
      justify-content: center;
    }
    .card {
      width: 100%;
      background: #080b10;
      border: 1px solid rgba(148, 163, 184, 0.22);
      border-radius: 14px;
      padding: 20px;
      display: flex;
      flex-direction: column;
      gap: 14px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.05);
    }
    .hdr {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .dot {
      width: 10px;
      height: 10px;
      border-radius: 999px;
      flex: 0 0 10px;
      background: ${badgeColor};
      box-shadow: 0 0 0 4px ${badgeBg};
      border: 1px solid ${badgeBorder};
    }
    h1 {
      margin: 0;
      font-size: 16px;
      font-weight: 600;
      color: #f8fafc;
    }
    .msg {
      margin: 0;
      font-size: 13px;
      line-height: 1.5;
      color: #e2e8f0;
      user-select: text;
      -webkit-user-select: text;
    }
    .check-note {
      margin: 0;
      font-size: 12.5px;
      line-height: 1.45;
      color: #94a3b8;
      user-select: text;
      -webkit-user-select: text;
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .field-label {
      font-size: 11.5px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: #94a3b8;
    }
    .cmd-details {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .cmd-details > summary {
      font-size: 11.5px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: #94a3b8;
      cursor: pointer;
      user-select: none;
    }
    .cmd-details[open] > summary {
      margin-bottom: 6px;
    }
    .code-box {
      margin: 0;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid #1e293b;
      background: #020617;
      color: #e2e8f0;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12px;
      line-height: 1.45;
      white-space: pre-wrap;
      word-break: break-word;
      overflow-wrap: anywhere;
      max-height: 120px;
      overflow-y: auto;
      user-select: text;
      -webkit-user-select: text;
    }
    .info-box {
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid rgba(56, 189, 248, 0.25);
      background: rgba(14, 165, 233, 0.08);
      color: #bae6fd;
      font-size: 12.5px;
      line-height: 1.45;
      user-select: text;
      -webkit-user-select: text;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-top: auto;
      padding-top: 6px;
    }
    .action-group {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    a.btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 7px 13px;
      border-radius: 7px;
      font-size: 12.5px;
      font-weight: 500;
      text-decoration: none;
      border: 1px solid #334155;
      background: #131c2e;
      color: #e2e8f0;
      cursor: pointer;
    }
    a.btn:hover { background: #1e293b; border-color: #475569; }
    a.btn.is-copied {
      background: rgba(16, 185, 129, 0.16);
      border-color: rgba(52, 211, 153, 0.45);
      color: #6ee7b7;
    }
    a.btn-primary {
      background: #0284c7;
      border-color: #0ea5e9;
      color: #ffffff;
      font-weight: 600;
    }
    a.btn-primary:hover { background: #0369a1; }
  </style>
</head>
<body>
  <main class="card">
    <div class="hdr">
      <span class="dot" aria-hidden="true"></span>
      <h1>${escapeHtml(opts.title)}</h1>
    </div>
    <p class="msg">${escapeHtml(opts.message)}</p>
    ${checkBlock}
    ${errorBlock}
    ${manualCommandBlock}
    ${controlledNodeBlock}
    <div class="actions">
      <div class="action-group">
        ${copyErrorAction}
        ${copyCommandAction}
      </div>
      <div class="action-group">
        <a class="btn btn-primary" data-action="retry" href="${BIND_FAILURE_PROMPT_ORIGIN}/retry">${retryLabel}</a>
        <a class="btn" data-action="close" href="${BIND_FAILURE_PROMPT_ORIGIN}/close">${closeLabel}</a>
      </div>
    </div>
  </main>
</body>
</html>`;

  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/**
 * Open a dark-themed, sandboxed, preload-free prompt window for bind failures with
 * selectable text, one-click clipboard copy actions, retry, and close.
 */
export function openBindFailurePrompt(
  createPromptWindow: PromptWindowFactory,
  opts: BindFailurePromptOptions & {
    writeClipboardText?: (text: string) => Promise<void> | void;
    onRegisterCancel?: (cancel: () => void) => () => void;
  },
): Promise<BindFailurePromptOutcome> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let nativeClosed = false;
    let unregisterCancel: (() => void) | undefined;

    const modal = createPromptWindow({
      width: 560,
      height: 520,
      resizable: true,
      minimizable: false,
      maximizable: false,
      modal: true,
      title: opts.title,
      webPreferences: {
        ...MAIN_WINDOW_WEB_PREFERENCES,
        partition: 'pc-app-bind-prompt-ephemeral',
      },
    });

    // Capture webContents up front so native 'closed' never reads destroyed modal properties.
    const webContents = modal.webContents;

    type RemovableEmitter = {
      removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    };

    const cleanupListeners = () => {
      unregisterCancel?.();
      unregisterCancel = undefined;
      if (nativeClosed) return;
      try {
        if (!modal.isDestroyed()) {
          (webContents as unknown as RemovableEmitter).removeListener?.(
            'will-navigate',
            onWillNavigate as (...args: unknown[]) => void,
          );
          (modal as unknown as RemovableEmitter).removeListener?.('closed', onClosed);
        }
      } catch {
        // Ignore already-destroyed Electron objects.
      }
    };

    const closeSafely = () => {
      if (nativeClosed) return;
      try {
        if (!modal.isDestroyed()) {
          modal.close();
        }
      } catch {
        // Ignore close errors on already-destroyed window.
      }
    };

    const finish = (outcome: BindFailurePromptOutcome) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve(outcome);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      closeSafely();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const handleCopyAction = async (target: 'error' | 'command', text: string) => {
      if (!opts.writeClipboardText) return;
      try {
        await opts.writeClipboardText(text);
      } catch {
        return;
      }
      if (settled || nativeClosed) return;
      try {
        if (modal.isDestroyed()) return;
        await modal.loadURL(buildBindFailurePromptDataUrl({ ...opts, copiedTarget: target }));
      } catch {
        // Keep manual text selection and retry available if feedback reload fails.
      }
    };

    const onWillNavigate = (event: { preventDefault(): void }, rawTarget: string) => {
      event.preventDefault();
      if (settled || nativeClosed) return;
      let parsed: URL;
      try {
        parsed = new URL(rawTarget);
      } catch {
        return;
      }
      if (parsed.origin !== BIND_FAILURE_PROMPT_ORIGIN) {
        return;
      }
      if (parsed.pathname === '/copy-error') {
        const text = opts.errorText?.trim();
        if (!text) return;
        void handleCopyAction('error', text);
        return;
      }
      if (parsed.pathname === '/copy-command') {
        const text = opts.manualCommand?.trim();
        if (!text) return;
        void handleCopyAction('command', text);
        return;
      }
      if (parsed.pathname === '/retry') {
        finish('retry');
        closeSafely();
        return;
      }
      if (parsed.pathname === '/close') {
        finish('close');
        closeSafely();
      }
    };

    const onClosed = () => {
      nativeClosed = true;
      if (settled) return;
      settled = true;
      unregisterCancel?.();
      unregisterCancel = undefined;
      resolve('close');
    };

    webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    webContents.on('will-navigate', onWillNavigate);
    modal.on('closed', onClosed);

    unregisterCancel = opts.onRegisterCancel?.(() => {
      finish('close');
      closeSafely();
    });

    try {
      void Promise.resolve(modal.loadURL(buildBindFailurePromptDataUrl(opts))).catch((err) => {
        fail(err);
      });
    } catch (err) {
      fail(err);
    }
  });
}
