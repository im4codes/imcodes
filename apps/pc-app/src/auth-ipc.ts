import crypto from 'node:crypto';
import http from 'node:http';
import type { PcAppLocale } from './i18n.js';
import type { PcAppIpcInvokeEventLike, PcAppIpcMainLike } from './voice-ipc.js';

/** Matches shared/passkey-desktop.ts DESKTOP_PASSKEY_CALLBACK_PATH without breaking pc-app's rootDir. */
export const DESKTOP_PASSKEY_CALLBACK_PATH = '/auth/callback' as const;

export const PC_APP_AUTH_CHANNELS = Object.freeze({
  startPasskey: 'imcodes:pc-auth:start-passkey',
  cancelPasskey: 'imcodes:pc-auth:cancel-passkey',
} as const);

export const PC_APP_PASSKEY_DEFAULT_TIMEOUT_MS = 3 * 60 * 1000;

export type PcAppPasskeyAction = 'login' | 'register';

export interface PcAppPasskeyStartOptions {
  action?: PcAppPasskeyAction;
  displayName?: string;
  deviceName?: string;
}

export type PcAppPasskeyResult =
  | { ok: true; nonce: string; userId?: string }
  | { ok: false; error: string };

export interface PcAppAuthControllerDeps {
  isTrustedSender: (event: PcAppIpcInvokeEventLike) => boolean;
  getCurrentTrustedOrigin: () => string | null;
  openExternal: (url: string) => Promise<void> | void;
  focusWindow?: () => Promise<unknown> | void;
  getLocale?: () => PcAppLocale;
  timeoutMs?: number;
}

export interface PcAppAuthController {
  registerIpc: (ipcMain: PcAppIpcMainLike) => void;
  unregisterIpc: (ipcMain: PcAppIpcMainLike) => void;
  dispose: () => Promise<void>;
}

function timingSafeStringEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function renderCallbackHtml(locale: PcAppLocale | undefined, success: boolean): string {
  const isZh = locale === 'zh-CN' || locale === 'zh-TW';
  const isTw = locale === 'zh-TW';
  const title = isZh
    ? (isTw ? 'IM.codes 通行密鑰驗證' : 'IM.codes 通行密钥验证')
    : 'IM.codes Passkey Authentication';
  const heading = success
    ? (isZh ? (isTw ? '驗證成功' : '验证成功') : 'Authentication complete')
    : (isZh ? (isTw ? '驗證未完成' : '验证未完成') : 'Authentication not completed');
  const body = success
    ? (isZh ? (isTw ? '請返回 IM.codes 桌面應用，您可以關閉此分頁。' : '请返回 IM.codes 桌面应用，您可以关闭此标签页。') : 'Please return to the IM.codes desktop app. You can close this tab.')
    : (isZh ? (isTw ? '請返回 IM.codes 桌面應用查看詳情，您可以關閉此分頁。' : '请返回 IM.codes 桌面应用查看详情，您可以关闭此标签页。') : 'Please return to the IM.codes desktop app for details. You can close this tab.');

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  body { background: #0f172a; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
  .card { max-width: 380px; width: 100%; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 28px 24px; text-align: center; }
  h1 { font-size: 18px; margin: 0 0 10px; color: ${success ? '#4ade80' : '#f87171'}; }
  p { font-size: 14px; line-height: 1.6; color: #cbd5e1; margin: 0; }
</style>
</head>
<body>
  <div class="card">
    <h1>${heading}</h1>
    <p>${body}</p>
  </div>
</body>
</html>`;
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    try {
      server.closeAllConnections?.();
    } catch { /* ignore */ }
    if (!server.listening) {
      resolve();
      return;
    }
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

/**
 * RFC 8252 ephemeral loopback OAuth/Passkey ceremony controller for Electron PC App.
 * Opens the trusted server's `/api/auth/passkey/native` page in the OS system browser
 * so native platform Passkey managers (macOS Passwords / Touch ID, Windows Hello, etc.)
 * can run, then receives the single-use session nonce on a local `127.0.0.1:0` callback.
 */
export function createPcAppAuthController(deps: PcAppAuthControllerDeps): PcAppAuthController {
  const timeoutMs = Math.max(50, deps.timeoutMs ?? PC_APP_PASSKEY_DEFAULT_TIMEOUT_MS);
  let registeredIpc: PcAppIpcMainLike | null = null;

  interface ActiveCeremony {
    cancel: (error?: string) => Promise<void>;
  }
  let activeCeremony: ActiveCeremony | null = null;

  const cancelActive = async (error = 'cancelled'): Promise<void> => {
    const current = activeCeremony;
    if (!current) return;
    await current.cancel(error);
  };

  const handleStartPasskey = async (
    event: PcAppIpcInvokeEventLike,
    rawOptions?: unknown,
  ): Promise<PcAppPasskeyResult> => {
    if (!deps.isTrustedSender(event)) {
      return { ok: false, error: 'untrusted_sender' };
    }
    const trustedOrigin = deps.getCurrentTrustedOrigin();
    if (!trustedOrigin) {
      return { ok: false, error: 'untrusted_origin' };
    }

    const opts = rawOptions && typeof rawOptions === 'object'
      ? (rawOptions as PcAppPasskeyStartOptions)
      : {};
    const action: PcAppPasskeyAction = opts.action === 'register' ? 'register' : 'login';
    const displayName = typeof opts.displayName === 'string' ? opts.displayName.trim().slice(0, 100) : '';
    const deviceName = typeof opts.deviceName === 'string' ? opts.deviceName.trim().slice(0, 100) : '';

    await cancelActive('cancelled');

    const state = crypto.randomBytes(32).toString('hex');

    let server: http.Server | null = null;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let resolveResult!: (result: PcAppPasskeyResult) => void;
    const resultPromise = new Promise<PcAppPasskeyResult>((resolve) => {
      resolveResult = resolve;
    });

    const cleanup = async (result: PcAppPasskeyResult): Promise<void> => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (activeCeremony === ceremony) {
        activeCeremony = null;
      }
      const srv = server;
      server = null;
      if (srv) {
        await closeServer(srv);
      }
      resolveResult(result);
    };

    const ceremony: ActiveCeremony = {
      cancel: async (error = 'cancelled') => {
        await cleanup({ ok: false, error });
      },
    };
    activeCeremony = ceremony;

    try {
      server = http.createServer((req, res) => {
        const address = server?.address();
        const port = address && typeof address === 'object' ? address.port : 0;
        let reqUrl: URL;
        try {
          reqUrl = new URL(req.url ?? '/', `http://127.0.0.1:${port || 80}`);
        } catch {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Bad request');
          return;
        }

        if (req.method !== 'GET' || reqUrl.pathname !== DESKTOP_PASSKEY_CALLBACK_PATH) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not found');
          return;
        }

        const returnedState = reqUrl.searchParams.get('state') ?? '';
        if (!timingSafeStringEqual(returnedState, state)) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Invalid state');
          return;
        }

        const error = reqUrl.searchParams.get('error')?.trim() || '';
        const nonce = reqUrl.searchParams.get('nonce')?.trim() || '';
        const userId = reqUrl.searchParams.get('userId')?.trim() || '';
        const success = !error && Boolean(nonce);

        const html = renderCallbackHtml(deps.getLocale?.(), success);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
        });
        res.end(html);

        const outcome: PcAppPasskeyResult = error
          ? { ok: false, error }
          : nonce
            ? { ok: true, nonce, ...(userId ? { userId } : {}) }
            : { ok: false, error: 'missing_nonce' };

        void cleanup(outcome).then(() => {
          void Promise.resolve(deps.focusWindow?.()).catch(() => {});
        });
      });

      const port = await new Promise<number>((resolve, reject) => {
        const srv = server!;
        const onError = (err: Error) => reject(err);
        srv.once('error', onError);
        srv.listen(0, '127.0.0.1', () => {
          srv.off('error', onError);
          const addr = srv.address();
          if (!addr || typeof addr !== 'object' || addr.port <= 0) {
            reject(new Error('Failed to bind loopback passkey listener'));
            return;
          }
          resolve(addr.port);
        });
      });

      // Handle unexpected listener errors after startup without hanging
      server.on('error', () => {
        void cleanup({ ok: false, error: 'loopback_error' });
      });

      if (settled) {
        return resultPromise;
      }

      timer = setTimeout(() => {
        void cleanup({ ok: false, error: 'timeout' });
      }, timeoutMs);
      timer.unref?.();

      const callbackUrl = `http://127.0.0.1:${port}${DESKTOP_PASSKEY_CALLBACK_PATH}?state=${encodeURIComponent(state)}`;
      const launchUrl = new URL('/api/auth/passkey/native', trustedOrigin);
      launchUrl.searchParams.set('callback', callbackUrl);
      launchUrl.searchParams.set('action', action);
      launchUrl.searchParams.set('desktop', '1');
      if (action === 'register' && displayName) {
        launchUrl.searchParams.set('displayName', displayName);
      }
      if (action === 'register' && deviceName) {
        launchUrl.searchParams.set('deviceName', deviceName);
      }

      await Promise.resolve(deps.openExternal(launchUrl.toString()));
    } catch {
      await cleanup({ ok: false, error: 'open_external_failed' });
    }

    return resultPromise;
  };

  const handleCancelPasskey = async (event: PcAppIpcInvokeEventLike): Promise<boolean> => {
    if (!deps.isTrustedSender(event)) {
      return false;
    }
    await cancelActive('cancelled');
    return true;
  };

  const unregisterIpc = (ipcMain: PcAppIpcMainLike): void => {
    ipcMain.removeHandler?.(PC_APP_AUTH_CHANNELS.startPasskey);
    ipcMain.removeHandler?.(PC_APP_AUTH_CHANNELS.cancelPasskey);
    if (registeredIpc === ipcMain) {
      registeredIpc = null;
    }
  };

  const registerIpc = (ipcMain: PcAppIpcMainLike): void => {
    if (registeredIpc && registeredIpc !== ipcMain) {
      unregisterIpc(registeredIpc);
    }
    ipcMain.removeHandler?.(PC_APP_AUTH_CHANNELS.startPasskey);
    ipcMain.removeHandler?.(PC_APP_AUTH_CHANNELS.cancelPasskey);
    ipcMain.handle(PC_APP_AUTH_CHANNELS.startPasskey, handleStartPasskey);
    ipcMain.handle(PC_APP_AUTH_CHANNELS.cancelPasskey, handleCancelPasskey);
    registeredIpc = ipcMain;
  };

  const dispose = async (): Promise<void> => {
    await cancelActive('cancelled');
  };

  return {
    registerIpc,
    unregisterIpc,
    dispose,
  };
}

export function registerPcAppAuthIpc(
  ipcMain: PcAppIpcMainLike,
  deps: PcAppAuthControllerDeps,
): PcAppAuthController {
  const controller = createPcAppAuthController(deps);
  controller.registerIpc(ipcMain);
  return controller;
}
