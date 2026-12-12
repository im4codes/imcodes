/**
 * Capacitor plugin for ASWebAuthenticationSession (iOS).
 * Shows a compact auth sheet that auto-closes on redirect — much better UX
 * than SFSafariViewController (@capacitor/browser) for authentication flows.
 */
import { registerPlugin } from '@capacitor/core';

export interface PendingAuthCallback {
  url: string;
  callbackScheme?: string;
  serverOrigin?: string | null;
  attemptId?: string | null;
}

export interface AuthSessionPlugin {
  start(options: {
    url: string;
    callbackScheme: string;
    prefersEphemeral?: boolean;
    attemptId?: string;
  }): Promise<{ url: string }>;
  consumePendingCallback?(options?: { host?: string }): Promise<{ callback: PendingAuthCallback | null }>;
}

const AuthSession = registerPlugin<AuthSessionPlugin>('AuthSession');
export default AuthSession;
