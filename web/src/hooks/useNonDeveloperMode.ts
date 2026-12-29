import { useCallback, useMemo } from 'preact/hooks';
import {
  PREF_KEY_NON_DEV_SUPERVISION_DISABLED,
  PREF_KEY_NON_DEVELOPER_MODE,
} from '../constants/prefs.js';
import { usePref } from './usePref.js';

import {
  NON_DEVELOPER_MODE_PREF_VALUES,
  type NonDeveloperModePrefValue,
  parseNonDeveloperModePref,
} from '@shared/non-developer-mode.js';

export { NON_DEVELOPER_MODE_PREF_VALUES, type NonDeveloperModePrefValue };

function parseSessionNameListPref(raw: unknown): string[] {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    try {
      candidate = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(candidate)) return [];
  const unique = new Set<string>();
  for (const item of candidate) {
    if (typeof item === 'string' && item.trim()) unique.add(item.trim());
  }
  return [...unique];
}

export function useNonDeveloperMode() {
  const pref = usePref<NonDeveloperModePrefValue>(PREF_KEY_NON_DEVELOPER_MODE, {
    parse: parseNonDeveloperModePref,
  });
  // Require the explicit sentinel string `'non_developer'` rather than raw boolean `true`,
  // while still accepting boolean `true` in `parse` above for real stored values:
  // unit tests that mock `usePref()` unconditionally with `{ value: true }` (without running `parse`)
  // keep running in Developer Mode instead of inadvertently enabling Non-Developer Mode.
  const enabled = pref.value === NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER;
  const setEnabled = useCallback((next: boolean): Promise<void> => {
    return Promise.resolve(
      pref.save(
        next ? NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER : NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER,
        { rollbackOnError: true },
      ),
    );
  }, [pref]);
  const toggle = useCallback(() => {
    void pref.save(
      enabled ? NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER : NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER,
    );
  }, [enabled, pref]);
  return {
    enabled,
    loaded: pref.loaded,
    setEnabled,
    toggle,
  };
}

export function buildNonDevSupervisionSessionKey(serverId: string, sessionName: string): string | null {
  const sId = serverId.trim();
  const sName = sessionName.trim();
  if (!sId || !sName) return null;
  return `${encodeURIComponent(sId)}::${sName}`;
}

export function useNonDevSupervisionDisabledSessions() {
  const pref = usePref<string[]>(PREF_KEY_NON_DEV_SUPERVISION_DISABLED, {
    parse: parseSessionNameListPref,
  });
  const list = useMemo(() => (Array.isArray(pref.value) ? pref.value : []), [pref.value]);
  const disabledSet = useMemo(() => new Set(list), [list]);

  const setSessionDisabled = useCallback((serverId: string, sessionName: string, disabled: boolean) => {
    const key = buildNonDevSupervisionSessionKey(serverId, sessionName);
    if (!key) return;
    const current = new Set(list);
    if (disabled) {
      if (current.has(key)) return;
      current.add(key);
    } else {
      if (!current.has(key)) return;
      current.delete(key);
    }
    void pref.save([...current].slice(-200));
  }, [list, pref]);

  return {
    loaded: pref.loaded,
    isManuallyDisabled: useCallback((serverId: string, sessionName: string) => {
      const key = buildNonDevSupervisionSessionKey(serverId, sessionName);
      return key ? disabledSet.has(key) : false;
    }, [disabledSet]),
    setSessionDisabled,
  };
}
