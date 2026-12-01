import type { ComponentType } from 'preact';
import type { ClientUserMeResponse } from '@shared/enterprise-contract.js';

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

export interface EnterpriseWebPlugin {
  readonly enabled: boolean;
  readonly panelLabel?: string;
  readonly panelLabelKey?: string;
  registerI18n?: (i18n: I18nRegistryLike) => void;
  canAccessPanel?: (me: ClientUserMeResponse | null) => boolean;
  EnterpriseConsole?: ComponentType<EnterpriseConsoleProps>;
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
