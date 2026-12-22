import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  BUILTIN_QUICK_COMMAND_DESCRIPTION_KEYS,
  getAllBuiltinQuickCommands,
  getDefaultQuickCommands,
  getModelCommandSuggestions,
  getQuickCommandDescriptionKey,
  getQuickPhraseSuggestions,
  getSlashCommandSuggestions,
  matchModelCommandTrigger,
  matchQuickPhraseTrigger,
  matchSlashCommandTrigger,
} from '../src/quick-commands.js';
import { HERMES_AGENT_PROVIDER_ID } from '../../shared/hermes-agent.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';

describe('slash command suggestions', () => {
  it('opens only for an argument-free slash command at the start of the composer (including fullwidth ／)', () => {
    expect(matchSlashCommandTrigger('/')).toBe('');
    expect(matchSlashCommandTrigger('/co')).toBe('co');
    expect(matchSlashCommandTrigger('／')).toBe('');
    expect(matchSlashCommandTrigger('／co')).toBe('co');
    expect(matchSlashCommandTrigger('/fast ')).toBeNull();
    expect(matchSlashCommandTrigger('／fast ')).toBeNull();
    expect(matchSlashCommandTrigger('please /co')).toBeNull();
    expect(matchSlashCommandTrigger('please ／co')).toBeNull();
    expect(matchSlashCommandTrigger('／／')).toBeNull();
  });

  it('combines provider defaults and custom commands with prefix filtering and deduplication', () => {
    expect(getSlashCommandSuggestions('codex-sdk', ['/code-review', '/COMPACT', 'not-a-command'], 'co'))
      .toEqual(['/compact', '/code-review']);
  });

  it('offers common controls and the complete Codex Fast commands', () => {
    expect(getDefaultQuickCommands('codex-sdk')).toEqual(expect.arrayContaining([
      '/stop',
      '/compact',
      '/fast on',
      '/fast off',
      '/fast status',
    ]));
  });

  it('offers CodeBuddy, TRAE CLI, and Doubao CLI model, compact, and fresh-conversation controls', () => {
    for (const agentType of ['codebuddy-cn', 'codebuddy-international', 'trae-cli', 'doubao-cli']) {
      expect(getDefaultQuickCommands(agentType)).toEqual(expect.arrayContaining([
        '/stop',
        '/compact',
        '/clear',
        '/model',
      ]));
    }
  });

  it('offers Hermes native steering and queue controls', () => {
    expect(getDefaultQuickCommands(HERMES_AGENT_PROVIDER_ID)).toEqual(expect.arrayContaining([
      '/stop',
      '/compact',
      '/clear',
      '/model',
      '/steer',
      '/queue',
      '/tools',
      '/context',
    ]));
  });

  it('offers Antigravity clear, handoff and model controls without compact', () => {
    expect(getDefaultQuickCommands(AGY_SDK_PROVIDER_ID)).toEqual([
      '/stop',
      '/clear',
      '/handoff',
      '/model',
    ]);
  });

  it('offers /handoff for every provider that supports /clear', () => {
    for (const provider of [
      'claude-code',
      'claude-code-sdk',
      'codex',
      'codex-sdk',
      'copilot-sdk',
      'cursor-headless',
      'opencode',
      'opencode-sdk',
      'qwen',
      'grok-sdk',
      'kimi-sdk',
      HERMES_AGENT_PROVIDER_ID,
      AGY_SDK_PROVIDER_ID,
      'deepseek-harness',
      'pi',
      'openclaw',
    ]) {
      expect(getDefaultQuickCommands(provider)).toContain('/handoff');
    }
  });

  it('maps every built-in quick command to a valid i18n description key in all 7 locales', () => {
    const allBuiltins = getAllBuiltinQuickCommands();
    expect(allBuiltins.length).toBe(18);
    expect(Object.keys(BUILTIN_QUICK_COMMAND_DESCRIPTION_KEYS).sort()).toEqual([...allBuiltins].sort());

    for (const cmd of allBuiltins) {
      const key = getQuickCommandDescriptionKey(cmd);
      expect(key).toBeTruthy();
      expect(getQuickCommandDescriptionKey(`  ${cmd.toUpperCase()}  `)).toBe(key);
    }
    expect(getQuickCommandDescriptionKey('/my-custom')).toBeNull();
    expect(getQuickCommandDescriptionKey('')).toBeNull();
    expect(getQuickCommandDescriptionKey('   ')).toBeNull();

    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    for (const locale of locales) {
      const raw = readFileSync(resolve(__dirname, `../src/i18n/locales/${locale}.json`), 'utf8');
      const parsed = JSON.parse(raw) as { quick_input?: { command_desc?: Record<string, string> } };
      const descMap = parsed.quick_input?.command_desc;
      expect(descMap, `${locale} missing quick_input.command_desc`).toBeTruthy();
      for (const key of Object.values(BUILTIN_QUICK_COMMAND_DESCRIPTION_KEYS)) {
        const leaf = key.split('.').at(-1)!;
        expect(typeof descMap?.[leaf], `${locale} missing ${key}`).toBe('string');
        expect(descMap![leaf]!.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0);
      }
    }
  });
});

describe('quick phrase suggestions', () => {
  it('opens only when a hash (or fullwidth ＃) is the first composer character', () => {
    expect(matchQuickPhraseTrigger('#')).toBe('');
    expect(matchQuickPhraseTrigger('#err')).toBe('err');
    expect(matchQuickPhraseTrigger('＃')).toBe('');
    expect(matchQuickPhraseTrigger('＃err')).toBe('err');
    expect(matchQuickPhraseTrigger('#1')).toBe('1');
    expect(matchQuickPhraseTrigger('＃1')).toBe('1');
    expect(matchQuickPhraseTrigger('#1:')).toBeNull();
    expect(matchQuickPhraseTrigger('＃1:')).toBeNull();
    expect(matchQuickPhraseTrigger('#1:(/tmp/upload.png)')).toBeNull();
    expect(matchQuickPhraseTrigger('＃1:(/tmp/upload.png)')).toBeNull();
    expect(matchQuickPhraseTrigger('#12:(C:\\Users\\me\\upload.png)')).toBeNull();
    expect(matchQuickPhraseTrigger('please #err')).toBeNull();
    expect(matchQuickPhraseTrigger('please ＃err')).toBeNull();
    expect(matchQuickPhraseTrigger(' #err')).toBeNull();
    expect(matchQuickPhraseTrigger(' ＃err')).toBeNull();
    expect(matchQuickPhraseTrigger('#err\nnext')).toBeNull();
    expect(matchQuickPhraseTrigger('＃err\nnext')).toBeNull();
    expect(matchQuickPhraseTrigger('!err')).toBeNull();
  });

  it('combines built-in and custom phrases with case-insensitive filtering and deduplication', () => {
    expect(getQuickPhraseSuggestions(['check errors', 'inspect errors', 'CHECK ERRORS', ''], 'ERR'))
      .toEqual(['check errors', 'inspect errors']);
  });
});

describe('model command suggestions', () => {
  it('opens the second level only for a leading /model or ／model command with a space', () => {
    expect(matchModelCommandTrigger('/model ')).toBe('');
    expect(matchModelCommandTrigger('/MODEL gpt')).toBe('gpt');
    expect(matchModelCommandTrigger('／model ')).toBe('');
    expect(matchModelCommandTrigger('／MODEL gpt')).toBe('gpt');
    expect(matchModelCommandTrigger('text /model ')).toBeNull();
    expect(matchModelCommandTrigger('text ／model ')).toBeNull();
    expect(matchModelCommandTrigger('/model')).toBeNull();
    expect(matchModelCommandTrigger('／model')).toBeNull();
  });

  it('filters the current supported model list without duplicates', () => {
    expect(getModelCommandSuggestions(['gpt-5.4', 'GPT-5.4', 'gpt-5.4-mini'], 'mini'))
      .toEqual(['gpt-5.4-mini']);
  });
});
