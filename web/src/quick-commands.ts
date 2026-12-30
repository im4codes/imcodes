import {
  SESSION_CLEAR_COMMAND,
  SESSION_COMPACT_COMMAND,
  SESSION_HANDOFF_COMMAND,
  SESSION_MODEL_COMMAND,
  SESSION_STOP_COMMAND,
} from '@shared/session-control-commands.js';
import {
  CODEX_FAST_OFF_COMMAND,
  CODEX_FAST_ON_COMMAND,
  CODEX_FAST_STATUS_COMMAND,
} from '@shared/codex-service-tier.js';
import { CODEBUDDY_PROVIDER_IDS } from '@shared/codebuddy.js';
import { DOUBAO_CLI_PROVIDER_ID } from '@shared/doubao-cli.js';
import { HERMES_AGENT_PROVIDER_ID } from '@shared/hermes-agent.js';
import { TRAE_CLI_PROVIDER_ID } from '@shared/trae-cli.js';
import { AGY_SDK_PROVIDER_ID } from '@shared/agy-agent.js';
import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE } from '@shared/agent-types.js';

const DEFAULT_QUICK_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  'claude-code': [SESSION_COMPACT_COMMAND, SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, '/usage', '/cost', '/status', '/help'],
  'claude-code-sdk': [SESSION_COMPACT_COMMAND, SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, SESSION_MODEL_COMMAND, '/thinking'],
  [CLAUDE_CODE_CLI_SDK_AGENT_TYPE]: [SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, SESSION_MODEL_COMMAND],
  'copilot-sdk': [SESSION_COMPACT_COMMAND, SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, SESSION_MODEL_COMMAND, '/thinking'],
  codex: [SESSION_COMPACT_COMMAND, '/help', SESSION_MODEL_COMMAND, '/approval', SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND],
  'codex-sdk': [
    SESSION_COMPACT_COMMAND,
    SESSION_CLEAR_COMMAND,
    SESSION_HANDOFF_COMMAND,
    SESSION_MODEL_COMMAND,
    '/thinking',
    CODEX_FAST_ON_COMMAND,
    CODEX_FAST_OFF_COMMAND,
    CODEX_FAST_STATUS_COMMAND,
  ],
  'cursor-headless': [SESSION_COMPACT_COMMAND, SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, SESSION_MODEL_COMMAND],
  'opencode-sdk': [SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, SESSION_MODEL_COMMAND],
  opencode: [SESSION_COMPACT_COMMAND, SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, SESSION_MODEL_COMMAND, '/help'],
  qwen: [SESSION_COMPACT_COMMAND, SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, SESSION_MODEL_COMMAND, '/thinking'],
  'grok-sdk': [SESSION_COMPACT_COMMAND, SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, SESSION_MODEL_COMMAND],
  'kimi-sdk': [SESSION_COMPACT_COMMAND, SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, SESSION_MODEL_COMMAND],
  [HERMES_AGENT_PROVIDER_ID]: [SESSION_COMPACT_COMMAND, SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, SESSION_MODEL_COMMAND, '/steer', '/queue', '/tools', '/context'],
  [AGY_SDK_PROVIDER_ID]: [SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, SESSION_MODEL_COMMAND],
  'deepseek-harness': [SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, SESSION_MODEL_COMMAND],
  pi: [SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, SESSION_MODEL_COMMAND, '/thinking'],
  [CODEBUDDY_PROVIDER_IDS.CHINA]: [SESSION_COMPACT_COMMAND, SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, SESSION_MODEL_COMMAND],
  [CODEBUDDY_PROVIDER_IDS.INTERNATIONAL]: [SESSION_COMPACT_COMMAND, SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, SESSION_MODEL_COMMAND],
  [TRAE_CLI_PROVIDER_ID]: [SESSION_COMPACT_COMMAND, SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, SESSION_MODEL_COMMAND],
  [DOUBAO_CLI_PROVIDER_ID]: [SESSION_COMPACT_COMMAND, SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, SESSION_MODEL_COMMAND],
  openclaw: [SESSION_COMPACT_COMMAND, SESSION_CLEAR_COMMAND, SESSION_HANDOFF_COMMAND, '/thinking'],
};

export type QuickTranslateFn = (key: string, options?: Record<string, unknown>) => string;

export const DEFAULT_QUICK_PHRASES = [
  'continue',
  'yes',
  'fix',
  'pull',
  'commit&push',
  'CI failed, fix',
] as const;

export type BuiltinQuickPhrase = typeof DEFAULT_QUICK_PHRASES[number];

function uniqueCommands(commands: readonly string[]): string[] {
  const seen = new Set<string>();
  return commands.filter((command) => {
    const key = command.toLocaleLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export const BUILTIN_QUICK_COMMAND_DESCRIPTION_KEYS: Readonly<Record<string, string>> = {
  [SESSION_STOP_COMMAND]: 'quick_input.command_desc.stop',
  [SESSION_COMPACT_COMMAND]: 'quick_input.command_desc.compact',
  [SESSION_CLEAR_COMMAND]: 'quick_input.command_desc.clear',
  [SESSION_HANDOFF_COMMAND]: 'quick_input.command_desc.handoff',
  [SESSION_MODEL_COMMAND]: 'quick_input.command_desc.model',
  '/thinking': 'quick_input.command_desc.thinking',
  [CODEX_FAST_ON_COMMAND]: 'quick_input.command_desc.fast_on',
  [CODEX_FAST_OFF_COMMAND]: 'quick_input.command_desc.fast_off',
  [CODEX_FAST_STATUS_COMMAND]: 'quick_input.command_desc.fast_status',
  '/usage': 'quick_input.command_desc.usage',
  '/cost': 'quick_input.command_desc.cost',
  '/status': 'quick_input.command_desc.status',
  '/help': 'quick_input.command_desc.help',
  '/approval': 'quick_input.command_desc.approval',
  '/steer': 'quick_input.command_desc.steer',
  '/queue': 'quick_input.command_desc.queue',
  '/tools': 'quick_input.command_desc.tools',
  '/context': 'quick_input.command_desc.context',
};

export const BUILTIN_QUICK_COMMAND_LABEL_KEYS: Readonly<Record<string, string>> = {
  [SESSION_STOP_COMMAND]: 'quick_input.command_label.stop',
  [SESSION_COMPACT_COMMAND]: 'quick_input.command_label.compact',
  [SESSION_CLEAR_COMMAND]: 'quick_input.command_label.clear',
  [SESSION_HANDOFF_COMMAND]: 'quick_input.command_label.handoff',
  [SESSION_MODEL_COMMAND]: 'quick_input.command_label.model',
  '/thinking': 'quick_input.command_label.thinking',
  [CODEX_FAST_ON_COMMAND]: 'quick_input.command_label.fast_on',
  [CODEX_FAST_OFF_COMMAND]: 'quick_input.command_label.fast_off',
  [CODEX_FAST_STATUS_COMMAND]: 'quick_input.command_label.fast_status',
  '/usage': 'quick_input.command_label.usage',
  '/cost': 'quick_input.command_label.cost',
  '/status': 'quick_input.command_label.status',
  '/help': 'quick_input.command_label.help',
  '/approval': 'quick_input.command_label.approval',
  '/steer': 'quick_input.command_label.steer',
  '/queue': 'quick_input.command_label.queue',
  '/tools': 'quick_input.command_label.tools',
  '/context': 'quick_input.command_label.context',
};

export const BUILTIN_QUICK_PHRASE_KEYS: Readonly<Record<BuiltinQuickPhrase, string>> = {
  continue: 'quick_input.phrase_item.continue',
  yes: 'quick_input.phrase_item.yes',
  fix: 'quick_input.phrase_item.fix',
  pull: 'quick_input.phrase_item.pull',
  'commit&push': 'quick_input.phrase_item.commit_push',
  'CI failed, fix': 'quick_input.phrase_item.ci_failed_fix',
};

function resolveQuickTranslation(
  t: QuickTranslateFn | undefined,
  key: string,
  fallback: string,
): string {
  if (!t) return fallback;
  const translated = t(key);
  if (typeof translated !== 'string') return fallback;
  const trimmed = translated.trim();
  if (!trimmed || trimmed === key) return fallback;
  const parts = key.split('.');
  const leaf = parts[parts.length - 1];
  if (leaf && trimmed === leaf && leaf.includes('_')) return fallback;
  return trimmed;
}

export function getAllBuiltinQuickCommands(): string[] {
  return uniqueCommands([
    SESSION_STOP_COMMAND,
    ...Object.values(DEFAULT_QUICK_COMMANDS).flat(),
  ]);
}

export function getQuickCommandDescriptionKey(command: string): string | null {
  const normalized = command.trim().toLocaleLowerCase();
  if (!normalized) return null;
  return Object.prototype.hasOwnProperty.call(BUILTIN_QUICK_COMMAND_DESCRIPTION_KEYS, normalized)
    ? BUILTIN_QUICK_COMMAND_DESCRIPTION_KEYS[normalized]
    : null;
}

export function getQuickCommandLabelKey(command: string): string | null {
  const normalized = command.trim().toLocaleLowerCase();
  if (!normalized) return null;
  return Object.prototype.hasOwnProperty.call(BUILTIN_QUICK_COMMAND_LABEL_KEYS, normalized)
    ? BUILTIN_QUICK_COMMAND_LABEL_KEYS[normalized]
    : null;
}

export function getQuickCommandShortLabel(command: string, t: QuickTranslateFn): string {
  const key = getQuickCommandLabelKey(command);
  if (!key) return '';
  const label = resolveQuickTranslation(t, key, '');
  if (!label) return '';
  const body = command.trim().replace(/^[/\uFF0F]+/u, '').replace(/\s+/gu, ' ').toLocaleLowerCase();
  if (label.replace(/\s+/gu, ' ').toLocaleLowerCase() === body) return '';
  return label;
}

export function getBuiltinQuickPhraseKey(phrase: string): string | null {
  const trimmed = phrase.trim();
  if (!trimmed) return null;
  return Object.prototype.hasOwnProperty.call(BUILTIN_QUICK_PHRASE_KEYS, trimmed)
    ? BUILTIN_QUICK_PHRASE_KEYS[trimmed as BuiltinQuickPhrase]
    : null;
}

export function getLocalizedBuiltinQuickPhrases(t: QuickTranslateFn): string[] {
  return DEFAULT_QUICK_PHRASES.map((phrase) => (
    resolveQuickTranslation(t, BUILTIN_QUICK_PHRASE_KEYS[phrase], phrase)
  ));
}

export function getDefaultQuickCommands(agentType: string): string[] {
  const providerCommands = DEFAULT_QUICK_COMMANDS[agentType] ?? DEFAULT_QUICK_COMMANDS['claude-code'] ?? [];
  return uniqueCommands([SESSION_STOP_COMMAND, ...providerCommands]);
}

/**
 * Match a slash command (`/` or fullwidth `／` `\uFF0F`) being typed as the entire
 * composer value. Arguments close the picker; commands that include arguments
 * (for example `/fast on`) are selected from the candidate list as one complete value.
 * When `t` is provided, multi-word localized command labels (for example Spanish
 * `/Rápido sí` or Korean `/빠름 켜기`) stay open through their label spaces without
 * opening on arbitrary command arguments.
 */
export function matchSlashCommandTrigger(
  text: string,
  t?: QuickTranslateFn,
  agentType?: string,
): string | null {
  const match = /^[/\uFF0F]([^\s/\uFF0F]*)$/u.exec(text);
  if (match) return match[1];
  if (!t) return null;
  const multiWordMatch = /^[/\uFF0F]([^\r\n]+)$/u.exec(text);
  if (!multiWordMatch) return null;
  const rawQuery = multiWordMatch[1];
  if (!rawQuery.trim() || /^[/\uFF0F]/u.test(rawQuery)) return null;
  const normalizedRaw = rawQuery.toLocaleLowerCase();
  const candidates = agentType ? getDefaultQuickCommands(agentType) : getAllBuiltinQuickCommands();
  const matchesMultiWordLabel = candidates.some((command) => {
    const label = getQuickCommandShortLabel(command, t);
    if (!label || !/\s/u.test(label)) return false;
    return label.toLocaleLowerCase().startsWith(normalizedRaw);
  });
  return matchesMultiWordLabel ? rawQuery : null;
}

/** Match a quick phrase query only when `#` or fullwidth `＃` (`\uFF03`) is the first composer character. */
export function matchQuickPhraseTrigger(text: string): string | null {
  const match = /^[#\uFF03]([^\r\n]*)$/u.exec(text);
  if (!match) return null;
  const query = match[1];
  // Composer attachments use `#<sequence>:(<path>)`. A colon-bearing partial
  // or complete attachment reference is data, not a quick-phrase trigger.
  if (/^\d+:/u.test(query)) return null;
  return query;
}

/** Match the second level of `/model` or `／model`, including its initial trailing space. */
export function matchModelCommandTrigger(text: string): string | null {
  const match = /^[/\uFF0F]model\s+([^\r\n]*)$/iu.exec(text);
  return match ? match[1] : null;
}

export function getSlashCommandSuggestions(
  agentType: string,
  customCommands: readonly string[],
  query: string,
  t?: QuickTranslateFn,
): string[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const prefix = `/${query}`.toLocaleLowerCase();
  const candidates = uniqueCommands([...getDefaultQuickCommands(agentType), ...customCommands])
    .filter((command) => command.startsWith('/') && !/[\r\n]/u.test(command));
  const prefixMatches: string[] = [];
  const secondaryMatches: string[] = [];
  for (const command of candidates) {
    if (command.toLocaleLowerCase().startsWith(prefix)) {
      prefixMatches.push(command);
      continue;
    }
    if (!t || !normalizedQuery) continue;
    const label = getQuickCommandShortLabel(command, t);
    if (label && label.toLocaleLowerCase().includes(normalizedQuery)) {
      secondaryMatches.push(command);
      continue;
    }
    const descKey = getQuickCommandDescriptionKey(command);
    if (descKey) {
      const desc = resolveQuickTranslation(t, descKey, '');
      if (desc && desc.toLocaleLowerCase().includes(normalizedQuery)) {
        secondaryMatches.push(command);
      }
    }
  }
  return [...prefixMatches, ...secondaryMatches];
}

export function getQuickPhraseSuggestions(
  customPhrases: readonly string[],
  query: string,
  t?: QuickTranslateFn,
): string[] {
  const normalizedQuery = query.toLocaleLowerCase();
  const entries: Array<{ text: string; aliases: readonly string[] }> = t
    ? [
      ...DEFAULT_QUICK_PHRASES.map((canonical) => {
        const localized = resolveQuickTranslation(t, BUILTIN_QUICK_PHRASE_KEYS[canonical], canonical);
        return { text: localized, aliases: localized === canonical ? [canonical] : [localized, canonical] };
      }),
      ...customPhrases.map((phrase) => ({ text: phrase, aliases: [phrase] })),
    ]
    : [...DEFAULT_QUICK_PHRASES, ...customPhrases].map((phrase) => ({ text: phrase, aliases: [phrase] }));

  const seen = new Set<string>();
  const results: string[] = [];
  for (const entry of entries) {
    if (entry.text.length === 0 || /[\r\n]/u.test(entry.text)) continue;
    const dedupKey = entry.text.toLocaleLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    if (entry.aliases.some((alias) => alias.toLocaleLowerCase().includes(normalizedQuery))) {
      results.push(entry.text);
    }
  }
  return results;
}

export function getModelCommandSuggestions(models: readonly string[], query: string): string[] {
  const normalizedQuery = query.toLocaleLowerCase();
  return uniqueCommands(models)
    .filter((model) => model.length > 0 && !/[\r\n]/u.test(model))
    .filter((model) => model.toLocaleLowerCase().includes(normalizedQuery));
}
