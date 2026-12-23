import {
  SUPERVISION_USER_DEFAULT_PREF_KEY,
  normalizeSupervisorDefaultConfig,
  parseSupervisorDefaultConfig,
  type SupervisorDefaultConfig,
  type SupervisorDefaultsEffectiveScope,
} from '@shared/supervision-config.js';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import {
  fetchSessionSupervisorDefaults,
  saveSessionSupervisorDefaults,
  type SaveSessionSupervisorDefaultsOptions,
  type SessionSupervisorDefaultsState,
  type SessionSupervisorExecutionPoolCatalogSession,
} from '../api.js';
import * as supervisorApi from '../api.js';
import { usePref, type UsePrefResult } from './usePref.js';

export interface SupervisorDefaultsReloadOptions {
  /** Keep existing loaded data visible while refreshing in the background. */
  silent?: boolean;
}

export interface UseSupervisorDefaultsResult extends Omit<UsePrefResult<SupervisorDefaultConfig>, 'save' | 'set' | 'reload'> {
  executionPoolSessions: readonly SessionSupervisorExecutionPoolCatalogSession[];
  accountDefaults: SupervisorDefaultConfig | null;
  deviceDefaults: SupervisorDefaultConfig | null;
  deviceOverrideEnabled: boolean;
  effectiveScope: SupervisorDefaultsEffectiveScope;
  canEditAccountDefaults: boolean;
  save: (
    config: Partial<SupervisorDefaultConfig> | null | undefined,
    options?: SaveSessionSupervisorDefaultsOptions,
  ) => Promise<SupervisorDefaultConfig>;
  saveState: (
    config: Partial<SupervisorDefaultConfig> | null | undefined,
    options?: SaveSessionSupervisorDefaultsOptions,
  ) => Promise<SessionSupervisorDefaultsState>;
  set: (config: Partial<SupervisorDefaultConfig> | null | undefined) => void;
  reload: (options?: SupervisorDefaultsReloadOptions) => Promise<SupervisorDefaultConfig | null>;
  /** Full scope-separated refresh result (returns null if superseded by a newer authority write or scope change). */
  reloadState: (options?: SupervisorDefaultsReloadOptions) => Promise<SessionSupervisorDefaultsState | null>;
}

async function fetchDefaultsState(
  serverId: string,
  sessionName: string,
): Promise<SessionSupervisorDefaultsState> {
  if (Object.prototype.hasOwnProperty.call(supervisorApi, 'fetchSessionSupervisorDefaultsState')) {
    return supervisorApi.fetchSessionSupervisorDefaultsState(serverId, sessionName);
  }
  const defaults = await fetchSessionSupervisorDefaults(serverId, sessionName);
  return {
    defaults,
    accountDefaults: defaults,
    deviceDefaults: null,
    deviceOverrideEnabled: false,
    effectiveScope: defaults ? 'account' : 'none',
    canEditAccountDefaults: true,
  };
}

async function saveDefaultsState(
  serverId: string,
  sessionName: string,
  config: Partial<SupervisorDefaultConfig> | null | undefined,
  options?: SaveSessionSupervisorDefaultsOptions,
): Promise<SessionSupervisorDefaultsState> {
  if (Object.prototype.hasOwnProperty.call(supervisorApi, 'saveSessionSupervisorDefaultsState')) {
    return supervisorApi.saveSessionSupervisorDefaultsState(serverId, sessionName, config, options);
  }
  const defaults = await saveSessionSupervisorDefaults(serverId, sessionName, config);
  const deviceOverrideEnabled = options?.deviceOverrideEnabled === true;
  return {
    defaults,
    accountDefaults: deviceOverrideEnabled ? null : defaults,
    deviceDefaults: deviceOverrideEnabled ? defaults : null,
    deviceOverrideEnabled,
    effectiveScope: deviceOverrideEnabled ? 'device' : 'account',
    canEditAccountDefaults: true,
  };
}

function fetchExecutionPoolCatalog(
  serverId: string,
  sessionName: string,
): Promise<SessionSupervisorExecutionPoolCatalogSession[]> {
  // Several unrelated component suites intentionally use narrow partial API
  // mocks. Missing catalog support is a fail-closed empty projection, matching
  // a denied/old server rather than making the entire settings surface crash.
  if (!Object.prototype.hasOwnProperty.call(supervisorApi, 'fetchSessionSupervisorExecutionPoolCatalog')) {
    return Promise.resolve([]);
  }
  return supervisorApi.fetchSessionSupervisorExecutionPoolCatalog(serverId, sessionName);
}

export function useSupervisorDefaults(
  enabled = true,
  scope?: { serverId: string; sessionName: string } | null,
): UseSupervisorDefaultsResult {
  const hasScope = !!(scope?.serverId.trim() && scope.sessionName.trim());
  const pref = usePref<SupervisorDefaultConfig>(enabled && !hasScope ? SUPERVISION_USER_DEFAULT_PREF_KEY : null, {
    parse: parseSupervisorDefaultConfig,
    serialize: normalizeSupervisorDefaultConfig,
  });
  const [scopedState, setScopedState] = useState<{
    scopeKey: string;
    value: SupervisorDefaultConfig | null;
    accountDefaults: SupervisorDefaultConfig | null;
    deviceDefaults: SupervisorDefaultConfig | null;
    deviceOverrideEnabled: boolean;
    effectiveScope: SupervisorDefaultsEffectiveScope;
    canEditAccountDefaults: boolean;
    loaded: boolean;
    loading: boolean;
    error: unknown | null;
    executionPoolSessions: SessionSupervisorExecutionPoolCatalogSession[];
  }>({
    scopeKey: '',
    value: null,
    accountDefaults: null,
    deviceDefaults: null,
    deviceOverrideEnabled: false,
    effectiveScope: 'none',
    canEditAccountDefaults: true,
    loaded: false,
    loading: false,
    error: null,
    executionPoolSessions: [],
  });
  const serverId = scope?.serverId.trim() ?? '';
  const sessionName = scope?.sessionName.trim() ?? '';
  const scopeKey = `${serverId}\0${sessionName}`;

  const scopedStateRef = useRef(scopedState);
  scopedStateRef.current = scopedState;

  // One authority token for reads and writes. A late load/save from this or a
  // previous covered session must not replace the newest local result.
  const authority = useRef({ scopeKey, enabled, version: 0 });
  if (authority.current.scopeKey !== scopeKey || authority.current.enabled !== enabled) {
    authority.current = { scopeKey, enabled, version: authority.current.version + 1 };
  }
  const reloadScopedState = useCallback(async (
    options?: SupervisorDefaultsReloadOptions,
  ): Promise<SessionSupervisorDefaultsState | null> => {
    if (!enabled || !serverId || !sessionName) return null;
    const version = ++authority.current.version;
    const current = () => authority.current.version === version && authority.current.scopeKey === scopeKey;
    const currentState = scopedStateRef.current;
    const keepVisible = options?.silent === true
      && currentState.scopeKey === scopeKey
      && currentState.loaded
      && !currentState.loading
      && currentState.error == null;
    if (!keepVisible) {
      setScopedState({
        scopeKey,
        value: null,
        accountDefaults: null,
        deviceDefaults: null,
        deviceOverrideEnabled: false,
        effectiveScope: 'none',
        canEditAccountDefaults: true,
        loaded: false,
        loading: true,
        error: null,
        executionPoolSessions: [],
      });
    }
    try {
      const [defaultsState, executionPoolSessions] = await Promise.all([
        fetchDefaultsState(serverId, sessionName),
        fetchExecutionPoolCatalog(serverId, sessionName),
      ]);
      if (!current()) return null;
      setScopedState({
        scopeKey,
        value: defaultsState.defaults,
        accountDefaults: defaultsState.accountDefaults,
        deviceDefaults: defaultsState.deviceDefaults,
        deviceOverrideEnabled: defaultsState.deviceOverrideEnabled,
        effectiveScope: defaultsState.effectiveScope,
        canEditAccountDefaults: defaultsState.canEditAccountDefaults,
        loaded: true,
        loading: false,
        error: null,
        executionPoolSessions,
      });
      return defaultsState;
    } catch (error) {
      if (current() && !keepVisible) {
        setScopedState({
          scopeKey,
          value: null,
          accountDefaults: null,
          deviceDefaults: null,
          deviceOverrideEnabled: false,
          effectiveScope: 'none',
          canEditAccountDefaults: true,
          loaded: true,
          loading: false,
          error,
          executionPoolSessions: [],
        });
      }
      throw error;
    }
  }, [enabled, scopeKey, serverId, sessionName]);

  const reloadScoped = useCallback(async (
    options?: SupervisorDefaultsReloadOptions,
  ): Promise<SupervisorDefaultConfig | null> => {
    const state = await reloadScopedState(options);
    return state?.defaults ?? null;
  }, [reloadScopedState]);

  useEffect(() => {
    if (!enabled || !hasScope) {
      setScopedState({
        scopeKey: '',
        value: null,
        accountDefaults: null,
        deviceDefaults: null,
        deviceOverrideEnabled: false,
        effectiveScope: 'none',
        canEditAccountDefaults: true,
        loaded: false,
        loading: false,
        error: null,
        executionPoolSessions: [],
      });
    } else {
      void reloadScoped().catch(() => undefined);
    }
    return () => { authority.current.version++; };
  }, [enabled, hasScope, reloadScoped]);

  if (hasScope) {
    // Scope changes render before effects run. Never expose the previous
    // machine owner's catalogue/defaults for even one paint while the new
    // covered-session request is pending.
    const current = scopedState.scopeKey === scopeKey
      ? scopedState
      : {
          scopeKey,
          value: null,
          accountDefaults: null,
          deviceDefaults: null,
          deviceOverrideEnabled: false,
          effectiveScope: 'none' as const,
          canEditAccountDefaults: true,
          loaded: false,
          loading: true,
          error: null,
          executionPoolSessions: [],
        };
    const set = (config: Partial<SupervisorDefaultConfig> | null | undefined): void => {
      authority.current.version++;
      setScopedState({
        ...current,
        scopeKey,
        value: normalizeSupervisorDefaultConfig(config),
        loaded: true,
        loading: false,
        error: null,
      });
    };
    const saveState = async (
      config: Partial<SupervisorDefaultConfig> | null | undefined,
      options?: SaveSessionSupervisorDefaultsOptions,
    ): Promise<SessionSupervisorDefaultsState> => {
      const version = ++authority.current.version;
      const saved = await saveDefaultsState(serverId, sessionName, config, options);
      if (authority.current.version === version && authority.current.scopeKey === scopeKey) {
        setScopedState({
          scopeKey,
          value: saved.defaults,
          accountDefaults: saved.accountDefaults,
          deviceDefaults: saved.deviceDefaults,
          deviceOverrideEnabled: saved.deviceOverrideEnabled,
          effectiveScope: saved.effectiveScope,
          canEditAccountDefaults: saved.canEditAccountDefaults,
          loaded: true,
          loading: false,
          error: null,
          executionPoolSessions: current.executionPoolSessions,
        });
      }
      return saved;
    };
    const save = async (
      config: Partial<SupervisorDefaultConfig> | null | undefined,
      options?: SaveSessionSupervisorDefaultsOptions,
    ): Promise<SupervisorDefaultConfig> => {
      const saved = await saveState(config, options);
      return saved.defaults ?? normalizeSupervisorDefaultConfig(config);
    };
    return {
      value: current.value,
      rawValue: current.value,
      accountDefaults: current.accountDefaults,
      deviceDefaults: current.deviceDefaults,
      deviceOverrideEnabled: current.deviceOverrideEnabled,
      effectiveScope: current.effectiveScope,
      canEditAccountDefaults: current.canEditAccountDefaults,
      loaded: current.loaded,
      loading: current.loading,
      stale: false,
      error: current.error,
      executionPoolSessions: current.executionPoolSessions,
      set,
      save,
      saveState,
      reload: reloadScoped,
      reloadState: reloadScopedState,
    };
  }

  const set = (config: Partial<SupervisorDefaultConfig> | null | undefined): void => {
    pref.set(normalizeSupervisorDefaultConfig(config));
  };

  const save = async (config: Partial<SupervisorDefaultConfig> | null | undefined): Promise<SupervisorDefaultConfig> => {
    const normalized = normalizeSupervisorDefaultConfig(config);
    await pref.save(normalized);
    return normalized;
  };

  const saveState = async (
    config: Partial<SupervisorDefaultConfig> | null | undefined,
  ): Promise<SessionSupervisorDefaultsState> => {
    const saved = await save(config);
    return {
      defaults: saved,
      accountDefaults: saved,
      deviceDefaults: null,
      deviceOverrideEnabled: false,
      effectiveScope: 'account',
      canEditAccountDefaults: true,
    };
  };

  return {
    ...pref,
    accountDefaults: pref.value,
    deviceDefaults: null,
    deviceOverrideEnabled: false,
    effectiveScope: pref.value ? 'account' : 'none',
    canEditAccountDefaults: true,
    executionPoolSessions: [],
    set,
    save,
    saveState,
    reloadState: async () => {
      const next = await pref.reload();
      return {
        defaults: next,
        accountDefaults: next,
        deviceDefaults: null,
        deviceOverrideEnabled: false,
        effectiveScope: next ? 'account' : 'none',
        canEditAccountDefaults: true,
      };
    },
  };
}
