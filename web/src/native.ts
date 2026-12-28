/**
 * Native platform detection and persistent config.
 * Web mode: always returns window.location.origin, set/clear are no-ops.
 * Native mode: reads/writes @capacitor/preferences, defaults to app.im.codes.
 */

import { resolveLocaleDefaultServers, type LocaleDefaultServerRule } from '@shared/locale-default-servers.js';
import { isUiLocale } from '@shared/ui-locale.js';
import { loadCapacitorPreferences } from './biometric-auth-storage.js';
import { detectUiLanguage } from './i18n/detect-language.js';
import { raceWithTimeout } from './util/async-timeout.js';
import { isValidServerUrl, normalizeServerUrl } from './util/server-url.js';

export { isValidServerUrl, normalizeServerUrl };

const NATIVE_PREFS_TIMEOUT_MS = 2_500;

export const DEFAULT_SERVER_URL = 'https://app.im.codes';
const PREFS_SERVER_URL_KEY = 'deck_server_url';
const PREFS_SERVER_LIST_KEY = 'deck_server_list';

function readCompiledLocaleDefaultServers(): readonly LocaleDefaultServerRule[] {
  return typeof __LOCALE_DEFAULT_SERVERS__ !== 'undefined' && Array.isArray(__LOCALE_DEFAULT_SERVERS__)
    ? __LOCALE_DEFAULT_SERVERS__
    : [];
}

function resolveActiveDefaultServerLocale(explicitLocale?: string): string {
  const trimmedExplicit = explicitLocale?.trim();
  if (trimmedExplicit) return trimmedExplicit;
  const savedLang = readLocalStorageValue('imcodes_lang')?.trim();
  if (savedLang && isUiLocale(savedLang)) return savedLang;
  try {
    const docLang = typeof document !== 'undefined' ? document.documentElement?.lang?.trim() : '';
    if (docLang) return docLang;
  } catch { /* ignore */ }
  return detectUiLanguage();
}

export function getLocaleDefaultServers(
  locale?: string,
  rulesOverride?: readonly LocaleDefaultServerRule[],
): LocaleDefaultServerRule[] {
  const rules = rulesOverride ?? readCompiledLocaleDefaultServers();
  return resolveLocaleDefaultServers(rules, resolveActiveDefaultServerLocale(locale));
}

export function getDefaultServerUrls(
  locale?: string,
  rulesOverride?: readonly LocaleDefaultServerRule[],
): string[] {
  return mergeServerUrlList([
    DEFAULT_SERVER_URL,
    ...getLocaleDefaultServers(locale, rulesOverride).map((rule) => rule.url),
  ]);
}

export function getAllCompiledDefaultServerUrls(
  rulesOverride?: readonly LocaleDefaultServerRule[],
): string[] {
  const rules = rulesOverride ?? readCompiledLocaleDefaultServers();
  return mergeServerUrlList([
    DEFAULT_SERVER_URL,
    ...rules.map((rule) => rule.url),
  ]);
}

export function isDefaultServerUrl(
  url: string,
  locale?: string,
  rulesOverride?: readonly LocaleDefaultServerRule[],
): boolean {
  const normalized = normalizeServerUrl(url);
  if (!normalized) return false;
  return getDefaultServerUrls(locale, rulesOverride).includes(normalized);
}

export function isBuiltInDefaultServerUrl(
  url: string,
  rulesOverride?: readonly LocaleDefaultServerRule[],
): boolean {
  const normalized = normalizeServerUrl(url);
  if (!normalized) return false;
  return getAllCompiledDefaultServerUrls(rulesOverride).includes(normalized);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const isNative = (): boolean =>
  typeof (globalThis as any).Capacitor?.isNativePlatform === 'function' &&
  (globalThis as any).Capacitor.isNativePlatform();

const PREFS_URL_TIMEOUT_SENTINEL = Symbol('prefs_url_timeout');

/** Read saved server URL while distinguishing bridge timeouts (`unavailable`) from genuinely unset `null`. */
export async function getServerUrlWithStatus(
  timeoutMs = NATIVE_PREFS_TIMEOUT_MS,
): Promise<{ status: 'ok'; url: string | null } | { status: 'unavailable' }> {
  if (!isNative()) return { status: 'ok', url: getCurrentOrigin() };
  try {
    const { Preferences } = await loadCapacitorPreferences();
    const res = await raceWithTimeout<{ value: string | null } | typeof PREFS_URL_TIMEOUT_SENTINEL>(
      Preferences.get({ key: PREFS_SERVER_URL_KEY }),
      timeoutMs,
      () => PREFS_URL_TIMEOUT_SENTINEL,
    );
    if (res === PREFS_URL_TIMEOUT_SENTINEL) {
      const localFallback = normalizeServerUrl(readLocalStorageValue(PREFS_SERVER_URL_KEY));
      return localFallback ? { status: 'ok', url: localFallback } : { status: 'unavailable' };
    }
    return {
      status: 'ok',
      url: normalizeServerUrl(res.value ?? readLocalStorageValue(PREFS_SERVER_URL_KEY)),
    };
  } catch {
    const localFallback = normalizeServerUrl(readLocalStorageValue(PREFS_SERVER_URL_KEY));
    return localFallback ? { status: 'ok', url: localFallback } : { status: 'unavailable' };
  }
}

/** Synchronous mirror for the first UI frame; never supplies credentials. */
export function getCachedServerUrlSync(): string | null {
  return normalizeServerUrl(readLocalStorageValue(PREFS_SERVER_URL_KEY));
}

/** Returns null on native when no URL has been saved yet (first launch). */
export async function getServerUrl(): Promise<string | null> {
  const res = await getServerUrlWithStatus();
  return res.status === 'ok' ? res.url : null;
}

async function readPersistedServerList(): Promise<string[]> {
  const localList = readLocalStorageValue(PREFS_SERVER_LIST_KEY);
  const localCurrent = readLocalStorageValue(PREFS_SERVER_URL_KEY);
  if (!isNative()) {
    return mergeServerUrlList([DEFAULT_SERVER_URL, getCurrentOrigin(), ...parseServerListValue(localList), localCurrent]);
  }

  let persistedList: string | null = null;
  let persistedCurrent: string | null = null;
  try {
    const { Preferences } = await loadCapacitorPreferences();
    persistedList = (await raceWithTimeout(
      Preferences.get({ key: PREFS_SERVER_LIST_KEY }),
      NATIVE_PREFS_TIMEOUT_MS,
      () => ({ value: null }),
    )).value;
    persistedCurrent = (await raceWithTimeout(
      Preferences.get({ key: PREFS_SERVER_URL_KEY }),
      NATIVE_PREFS_TIMEOUT_MS,
      () => ({ value: null }),
    )).value;
  } catch {
    // Keep going with the localStorage mirror below. The server picker should
    // never become empty just because the native Preferences bridge is late.
  }

  return mergeServerUrlList([
    DEFAULT_SERVER_URL,
    persistedCurrent,
    ...parseServerListValue(persistedList),
    localCurrent,
    ...parseServerListValue(localList),
  ]);
}

/** Returns the saved list of server URLs plus active locale defaults without persisting unvisited locale defaults. */
export async function getServerList(locale?: string): Promise<string[]> {
  const persisted = await readPersistedServerList();
  if (isNative()) {
    persistServerListMirror(persisted);
  }
  return mergeServerUrlList([...getDefaultServerUrls(locale), ...persisted]);
}

/** Add a URL to the saved server list (no-op if already present). */
export async function addServerToList(url: string): Promise<void> {
  const normalized = normalizeServerUrl(url);
  if (!normalized) return;
  const list = mergeServerUrlList([...(await readPersistedServerList()), normalized]);
  persistServerListMirror(list);
  if (!isNative()) return;
  const { Preferences } = await loadCapacitorPreferences();
  await raceWithTimeout(
    Preferences.set({ key: PREFS_SERVER_LIST_KEY, value: JSON.stringify(list) }).then(() => undefined),
    NATIVE_PREFS_TIMEOUT_MS,
    () => undefined,
  );
}

/** Remove a URL from the saved server list. Cannot remove any active default server. */
export async function removeServerFromList(url: string, locale?: string): Promise<void> {
  const normalized = normalizeServerUrl(url);
  if (!normalized || isDefaultServerUrl(normalized, locale)) return;
  const updated = (await readPersistedServerList()).filter((u) => u !== normalized);
  persistServerListMirror(updated);
  if (!isNative()) return;
  const { Preferences } = await loadCapacitorPreferences();
  await raceWithTimeout(
    Preferences.set({ key: PREFS_SERVER_LIST_KEY, value: JSON.stringify(updated) }).then(() => undefined),
    NATIVE_PREFS_TIMEOUT_MS,
    () => undefined,
  );
}

/** Stores the selected native server URL and mirrors it locally for recovery. */
export async function setServerUrl(url: string): Promise<void> {
  const normalized = normalizeServerUrl(url);
  if (!normalized) return;
  writeLocalStorageValue(PREFS_SERVER_URL_KEY, normalized);
  await addServerToList(normalized);
  if (!isNative()) return;
  const { Preferences } = await loadCapacitorPreferences();
  await raceWithTimeout(
    Preferences.set({ key: PREFS_SERVER_URL_KEY, value: normalized }).then(() => undefined),
    NATIVE_PREFS_TIMEOUT_MS,
    () => undefined,
  );
}

export async function clearServerUrl(): Promise<void> {
  removeLocalStorageValue(PREFS_SERVER_URL_KEY);
  if (!isNative()) return;
  const { Preferences } = await loadCapacitorPreferences();
  await raceWithTimeout(
    Preferences.remove({ key: PREFS_SERVER_URL_KEY }).then(() => undefined),
    NATIVE_PREFS_TIMEOUT_MS,
    () => undefined,
  );
}

function getCurrentOrigin(): string {
  try {
    return globalThis.location?.origin ?? '';
  } catch {
    return '';
  }
}

function parseServerListValue(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.flatMap((item) => typeof item === 'string' ? [item] : []);
    }
    if (parsed && typeof parsed === 'object') {
      const record = parsed as { servers?: unknown; urls?: unknown };
      const list = Array.isArray(record.servers) ? record.servers : record.urls;
      if (Array.isArray(list)) {
        return list.flatMap((item) => typeof item === 'string' ? [item] : []);
      }
    }
  } catch {
    return value.split(/[\n,]/g);
  }
  return [];
}

function mergeServerUrlList(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const normalized = normalizeServerUrl(value);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function readLocalStorageValue(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocalStorageValue(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch { /* ignore restricted storage */ }
}

function removeLocalStorageValue(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch { /* ignore restricted storage */ }
}

function persistServerListMirror(list: string[]): void {
  writeLocalStorageValue(PREFS_SERVER_LIST_KEY, JSON.stringify(mergeServerUrlList([DEFAULT_SERVER_URL, ...list])));
}
