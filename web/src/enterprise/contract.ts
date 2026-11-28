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

export interface EnterpriseConsoleProps {
  onBack: () => void;
  me: ClientUserMeResponse;
}

export interface EnterpriseWebPlugin {
  readonly enabled: boolean;
  readonly panelLabel?: string;
  registerI18n?: (i18n: I18nRegistryLike) => void;
  canAccessPanel?: (me: ClientUserMeResponse | null) => boolean;
  EnterpriseConsole?: ComponentType<EnterpriseConsoleProps>;
}
