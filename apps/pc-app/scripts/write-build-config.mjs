#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  LOCALE_DEFAULT_SERVERS_ENV_VAR,
  PRIMARY_DEFAULT_SERVER_ORIGIN,
  parseLocaleDefaultServers,
  resolveLocaleDefaultServers,
} from '../../../shared/locale-default-servers.ts';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const PC_APP_DIR = resolve(SCRIPT_DIR, '..');
export const DEFAULT_PC_APP_BUILD_CONFIG_PATH = join(PC_APP_DIR, 'dist', 'build-config.json');
const SAFE_INI_KEY_RE = /^[a-z0-9-]+$/u;
const STANDARD_LOCALE_PROBES = Object.freeze([
  'zh',
  'zh-cn',
  'zh-sg',
  'zh-hans',
  'zh-hans-cn',
  'zh-tw',
  'zh-hk',
  'zh-mo',
  'zh-hant',
  'zh-hant-tw',
  'zh-hant-hk',
]);

export function parseLocaleDefaultServersFromEnv(
  env = process.env,
  onWarning = (msg) => console.warn(`[pc-app build] ${msg}`),
) {
  const raw = env[LOCALE_DEFAULT_SERVERS_ENV_VAR] ?? env.VITE_LOCALE_DEFAULT_SERVERS;
  return parseLocaleDefaultServers(raw, { onWarning });
}

export function renderLocaleServersIni(localeDefaultServers) {
  const entries = new Map();
  entries.set('default', PRIMARY_DEFAULT_SERVER_ORIGIN);

  for (const rule of Array.isArray(localeDefaultServers) ? localeDefaultServers : []) {
    if (!rule || typeof rule.url !== 'string' || !Array.isArray(rule.locales)) continue;
    for (const rawLoc of rule.locales) {
      const key = String(rawLoc).trim().toLowerCase().replace(/_/gu, '-');
      if (!SAFE_INI_KEY_RE.test(key) || key === 'default' || entries.has(key)) continue;
      entries.set(key, rule.url);
    }
  }

  for (const probe of STANDARD_LOCALE_PROBES) {
    if (entries.has(probe)) continue;
    const matched = resolveLocaleDefaultServers(localeDefaultServers, probe);
    if (matched.length > 0) {
      entries.set(probe, matched[0].url);
    }
  }

  const lines = ['[servers]'];
  for (const [key, url] of entries) {
    lines.push(`${key}=${url}`);
  }
  return `${lines.join('\n')}\n`;
}

export function writeLocaleServersIni({
  env = process.env,
  localeDefaultServers,
  outFile,
  onWarning = (msg) => console.warn(`[pc-app build] ${msg}`),
}) {
  if (!outFile) {
    throw new Error('writeLocaleServersIni requires outFile');
  }
  const rules = Array.isArray(localeDefaultServers)
    ? localeDefaultServers
    : parseLocaleDefaultServersFromEnv(env, onWarning);
  const content = renderLocaleServersIni(rules);
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, content, 'utf8');
  return content;
}

export function writePcAppBuildConfig({
  env = process.env,
  outFile = DEFAULT_PC_APP_BUILD_CONFIG_PATH,
  onWarning = (msg) => console.warn(`[pc-app build] ${msg}`),
} = {}) {
  const localeDefaultServers = parseLocaleDefaultServersFromEnv(env, onWarning);
  const payload = { localeDefaultServers };
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return payload;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writePcAppBuildConfig();
}
