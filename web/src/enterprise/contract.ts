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

export interface EnterpriseConsoleProps {
  onBack: () => void;
  me: ClientUserMeResponse;
  onOpenControlledNodes?: (options?: OpenControlledNodesOptions) => void;
}

export interface EnterpriseProThemeSyncParams {
  userId: string | null | undefined;
  baseUrl?: string | null;
  nativeProUnlocked: boolean;
  nativeProVerified: boolean;
  hasNativeProPlugin: boolean;
}

export interface EnterpriseWebPlugin {
  readonly enabled: boolean;
  readonly panelLabel?: string;
  readonly panelLabelKey?: string;
  registerI18n?: (i18n: I18nRegistryLike) => void;
  canAccessPanel?: (me: ClientUserMeResponse | null) => boolean;
  resolveAccountBadge?: (
    account: SavedAccountInfo | CompanionAccountInfo,
    trans: (key: string, options?: { defaultValue?: string }) => string,
  ) => string | null;
  useSyncedProTheme?: (params: EnterpriseProThemeSyncParams) => boolean;
  EnterpriseConsole?: ComponentType<EnterpriseConsoleProps>;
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
