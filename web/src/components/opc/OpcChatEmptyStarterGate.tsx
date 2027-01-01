/**
 * Isolated leaf gate owning the org-unit subscription, account-scoped
 * onboarding resolution, and completion persistence so `ChatViewImpl` stays a
 * thin host and never re-renders unrelated panels or non-empty timelines.
 */
import { useCallback, useMemo, useState } from 'preact/hooks';
import { extractSessionOrgProjectKeys } from '@shared/org-units.js';
import { getCurrentAuthScopeKey } from '../../stores/auth-scope.js';
import { useOrgUnitsSnapshot } from '../../stores/org-units-store.js';
import { ChatEmptyStarter } from '../ChatEmptyStarter.js';
import {
  markAccountOnboardingDone,
  resolveChatStarterMode,
} from './opc-onboarding-gate.js';

export interface OpcChatEmptyStarterSessionRef {
  name: string;
  project?: string | null;
  projectName?: string | null;
  contextNamespace?: { projectId?: string | null } | null;
}

export interface OpcChatEmptyStarterGateProps {
  serverId?: string;
  sessionId: string;
  starterSkipScopeKey: string;
  accountUserId?: string | null;
  accountReady?: boolean;
  externalRelayOrigin?: string | null;
  sessions?: readonly OpcChatEmptyStarterSessionRef[];
  nonDeveloperMode: boolean;
  disabled: boolean;
  onSelectPrompt: (prompt: string) => void | boolean | Promise<void | boolean>;
  onSetNonDeveloperMode?: (enabled: boolean) => void | Promise<void>;
  fallback?: preact.ComponentChildren;
}

export function OpcChatEmptyStarterGate({
  serverId,
  sessionId,
  starterSkipScopeKey,
  accountUserId,
  accountReady = true,
  externalRelayOrigin,
  sessions,
  nonDeveloperMode,
  disabled,
  onSelectPrompt,
  onSetNonDeveloperMode,
  fallback = null,
}: OpcChatEmptyStarterGateProps) {
  const accountKey = getCurrentAuthScopeKey(externalRelayOrigin, accountUserId);
  const [, setTick] = useState(0);
  const orgUnitsState = useOrgUnitsSnapshot(
    {
      accountUserId,
      relayOrigin: externalRelayOrigin,
    },
    { autoFetch: Boolean(serverId && accountReady && accountKey) },
  );

  const sessionKeys = useMemo(() => {
    if (!sessions) return undefined;
    const match = sessions.find((s) => s.name === sessionId);
    return match ? extractSessionOrgProjectKeys(match) : undefined;
  }, [sessionId, sessions]);

  const effectiveAccountKey = accountReady && accountKey && orgUnitsState.accountKey === accountKey
    ? accountKey
    : '';

  const result = resolveChatStarterMode({
    accountKey: effectiveAccountKey,
    serverId,
    sessionId,
    projectKey: sessionKeys?.projectKey,
    canonicalProjectKey: sessionKeys?.canonicalProjectKey,
    hasActiveServerContext: Boolean(serverId),
    orgUnitsLoaded: orgUnitsState.loaded,
    orgUnitsLoading: orgUnitsState.loading,
    orgUnitsError: orgUnitsState.error,
    units: orgUnitsState.units,
    bindings: orgUnitsState.bindings,
  });

  const onboardingKind = result.mode === 'opc_chairman' ? 'opc_chairman' : 'generic';

  const handleSkip = useCallback(() => {
    if (accountKey) {
      markAccountOnboardingDone(accountKey, onboardingKind);
    }
    setTick((n) => (n + 1) % 1_000_000);
  }, [accountKey, onboardingKind]);

  const handleSelectPrompt = useCallback((prompt: string) => {
    const markDone = () => {
      if (accountKey) {
        markAccountOnboardingDone(accountKey, onboardingKind);
      }
      setTick((n) => (n + 1) % 1_000_000);
    };
    const res = onSelectPrompt(prompt);
    if (res === false) return false;
    if (res && typeof (res as PromiseLike<unknown>).then === 'function') {
      return Promise.resolve(res).then((resolved) => {
        if (resolved !== false) markDone();
        return resolved;
      });
    }
    markDone();
    return res;
  }, [accountKey, onboardingKind, onSelectPrompt]);

  if (!accountReady || !accountKey || orgUnitsState.accountKey !== accountKey || result.mode === 'suppress') {
    return <>{fallback}</>;
  }

  return (
    <ChatEmptyStarter
      sessionId={`${accountKey}:${starterSkipScopeKey}`}
      mode={onboardingKind}
      chairmanName={result.matchedUnit?.name}
      nonDeveloperMode={nonDeveloperMode}
      disabled={disabled}
      onSelectPrompt={handleSelectPrompt}
      onSetNonDeveloperMode={onSetNonDeveloperMode}
      onSkip={handleSkip}
    />
  );
}
