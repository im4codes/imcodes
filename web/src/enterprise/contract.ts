import type { ComponentType } from 'preact';
import type { ClientUserMeResponse } from '@shared/enterprise-contract.js';
import type { CompanionAccountInfo, SavedAccountInfo } from '@shared/multi-account.js';

export interface I18nRegistryLike {
  addResourceBundle(
    lng: string,
    ns: string,
    resources: Record<string, unknown>,
    deep?: boolean,
    overwrite?: boolean,
  ): void;
}

export type ControlledNodesInitialTab = 'machines' | 'teams' | 'install' | 'verification';

export interface OpenControlledNodesOptions {
  initialTab?: ControlledNodesInitialTab;
  onClose?: () => void;
}

export interface OpenRemoteDesktopOptions {
  displayId?: string;
}

export interface OpenTaskModeOptions {
  initialGroupId?: string;
}

export interface EnterpriseConsoleProps {
  onBack: () => void;
  me: ClientUserMeResponse;
  onOpenControlledNodes?: (options?: OpenControlledNodesOptions) => void;
  onOpenRemoteDesktop?: (targetId: string, options?: OpenRemoteDesktopOptions) => void;
  onOpenTaskMode?: (options?: OpenTaskModeOptions) => void;
}

export interface EnterpriseProThemeSyncParams {
  userId: string | null | undefined;
  baseUrl?: string | null;
  nativeProUnlocked: boolean;
  nativeProVerified: boolean;
  hasNativeProPlugin: boolean;
}

export type LoginAuthMode =
  | 'buttons'
  | 'register'
  | 'password'
  | 'password_register'
  | 'change_password'
  | 'forgot_password'
  | 'qr'
  | (string & {});

export type LoginAuthSurface = 'buttons' | 'panel';

export interface LoginNativeSubmission {
  userId: string;
  serverUrl: string;
  apiKey: string;
  keyId: string;
  username?: string | null;
  displayName?: string | null;
  r2RelayEnabled?: boolean;
  httpFileRelayEnabled?: boolean;
}

export interface LoginAuthExtensionProps {
  surface: LoginAuthSurface;
  mode: LoginAuthMode;
  setMode: (mode: LoginAuthMode) => void;
  native: boolean;
  serverUrl?: string | null;
  loading: boolean;
  setLoading: (loading: boolean) => void;
  error: string | null;
  setError: (error: string | null) => void;
  addAccountMode: boolean;
  emailAuthEnabled: boolean;
  rememberPassword: boolean;
  onPersistRememberedCredentials: (remember: boolean, username: string, password: string) => void;
  onCompleteWebLogin: (options?: { markSessionNotStuck?: boolean }) => void;
  onSubmitNativeCredentials: (submission: LoginNativeSubmission) => Promise<void>;
  onAuthErrorMessage: (err: unknown, options?: { mapOldPasswordError?: boolean }) => string;
}

export interface AccountSecurityExtensionProps {
  serverUrl?: string | null;
  username?: string | null;
  displayName?: string | null;
  email?: string | null;
  emailVerified?: boolean;
  emailAuthEnabled: boolean;
  hasPassword: boolean;
  activeUserId?: string | null;
}

export interface EnterpriseWebPlugin {
  readonly enabled: boolean;
  readonly panelLabel?: string;
  readonly panelLabelKey?: string;
  registerI18n?: (i18n: I18nRegistryLike) => void;
  canAccessPanel?: (me: ClientUserMeResponse | null) => boolean;
  shouldAutoOpenConsole?: (location: Pick<Location, 'hash' | 'search' | 'pathname'>) => boolean;
  resolveAccountBadge?: (
    account: SavedAccountInfo | CompanionAccountInfo,
    trans: (key: string, options?: { defaultValue?: string }) => string,
  ) => string | null;
  useSyncedProTheme?: (params: EnterpriseProThemeSyncParams) => boolean;
  EnterpriseConsole?: ComponentType<EnterpriseConsoleProps>;
  LoginAuthExtension?: ComponentType<LoginAuthExtensionProps>;
  AccountSecurityExtension?: ComponentType<AccountSecurityExtensionProps>;
  OrgHubBannerExtension?: ComponentType<{ onOpenConsole?: () => void }>;
}

export function resolveEnterpriseAccountBadge(
  plugin: Pick<EnterpriseWebPlugin, 'resolveAccountBadge'>,
  account: SavedAccountInfo | CompanionAccountInfo,
  trans: (key: string, options?: { defaultValue?: string }) => string,
): string | null {
  const fromPlugin = plugin.resolveAccountBadge?.(account, trans)?.trim();
  if (fromPlugin) return fromPlugin;
  if ('badgeLabel' in account && typeof account.badgeLabel === 'string' && account.badgeLabel.trim()) {
    return account.badgeLabel.trim();
  }
  const entName = account.enterprise?.enterpriseName?.trim();
  return entName || null;
}

export function resolveEnterprisePanelLabel(
  plugin: Pick<EnterpriseWebPlugin, 'panelLabel' | 'panelLabelKey'>,
  trans: (key: string, options?: { defaultValue?: string }) => string,
): string {
  const defaultFallback = trans('enterprise.navLabel', {
    defaultValue: trans('enterprise.title', { defaultValue: plugin.panelLabel ?? 'Enterprise' }),
  });
  if (plugin.panelLabelKey) {
    return trans(plugin.panelLabelKey, { defaultValue: defaultFallback });
  }
  return defaultFallback;
}

export function resolveEnterprisePanelTitle(
  plugin: Pick<EnterpriseWebPlugin, 'panelLabel' | 'panelLabelKey'>,
  trans: (key: string, options?: { defaultValue?: string }) => string,
): string {
  const panelLabel = resolveEnterprisePanelLabel(plugin, trans);
  return trans('enterprise.title', { defaultValue: panelLabel });
}
