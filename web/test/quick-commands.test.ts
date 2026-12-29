import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  BUILTIN_QUICK_COMMAND_DESCRIPTION_KEYS,
  BUILTIN_QUICK_COMMAND_LABEL_KEYS,
  BUILTIN_QUICK_PHRASE_KEYS,
  DEFAULT_QUICK_PHRASES,
  getAllBuiltinQuickCommands,
  getBuiltinQuickPhraseKey,
  getDefaultQuickCommands,
  getLocalizedBuiltinQuickPhrases,
  getModelCommandSuggestions,
  getQuickCommandDescriptionKey,
  getQuickCommandLabelKey,
  getQuickCommandShortLabel,
  getQuickPhraseSuggestions,
  getSlashCommandSuggestions,
  matchModelCommandTrigger,
  matchQuickPhraseTrigger,
  matchSlashCommandTrigger,
} from '../src/quick-commands.js';
import { HERMES_AGENT_PROVIDER_ID } from '../../shared/hermes-agent.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';

function makeLocaleTranslator(locale: string): (key: string) => string {
  const raw = readFileSync(resolve(__dirname, `../src/i18n/locales/${locale}.json`), 'utf8');
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  return (key: string) => {
    const resolved = key.split('.').reduce<unknown>(
      (node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined),
      parsed,
    );
    return typeof resolved === 'string' ? resolved : key;
  };
}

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

  it('keeps DEFAULT_QUICK_PHRASES pruned and ordered with yes in position 2', () => {
    expect(DEFAULT_QUICK_PHRASES).toEqual([
      'continue',
      'yes',
      'fix',
      'pull',
      'commit&push',
      'CI failed, fix',
    ]);
    expect(DEFAULT_QUICK_PHRASES).not.toContain('write tests');
    expect(DEFAULT_QUICK_PHRASES).not.toContain('explain');
    expect(DEFAULT_QUICK_PHRASES).not.toContain('refactor this');
    expect(DEFAULT_QUICK_PHRASES).not.toContain('check errors');
    expect(DEFAULT_QUICK_PHRASES).not.toContain('test & push');
    expect(DEFAULT_QUICK_PHRASES[1]).toBe('yes');
  });

  it('maps all 18 command labels and 6 phrase items across all 7 locales and suppresses redundant English labels', () => {
    const allBuiltins = getAllBuiltinQuickCommands();
    expect(Object.keys(BUILTIN_QUICK_COMMAND_LABEL_KEYS).sort()).toEqual([...allBuiltins].sort());
    expect(Object.keys(BUILTIN_QUICK_PHRASE_KEYS)).toEqual([...DEFAULT_QUICK_PHRASES]);

    for (const cmd of allBuiltins) {
      expect(getQuickCommandLabelKey(cmd)).toBe(BUILTIN_QUICK_COMMAND_LABEL_KEYS[cmd]);
      expect(getQuickCommandLabelKey(`  ${cmd.toUpperCase()}  `)).toBe(BUILTIN_QUICK_COMMAND_LABEL_KEYS[cmd]);
    }
    expect(getQuickCommandLabelKey('/my-custom')).toBeNull();
    expect(getBuiltinQuickPhraseKey('commit&push')).toBe('quick_input.phrase_item.commit_push');
    expect(getBuiltinQuickPhraseKey('custom phrase')).toBeNull();

    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    for (const locale of locales) {
      const raw = readFileSync(resolve(__dirname, `../src/i18n/locales/${locale}.json`), 'utf8');
      const parsed = JSON.parse(raw) as {
        quick_input?: { command_label?: Record<string, string>; phrase_item?: Record<string, string> };
      };
      const labelMap = parsed.quick_input?.command_label;
      const phraseMap = parsed.quick_input?.phrase_item;
      expect(labelMap, `${locale} missing quick_input.command_label`).toBeTruthy();
      expect(phraseMap, `${locale} missing quick_input.phrase_item`).toBeTruthy();
      for (const key of Object.values(BUILTIN_QUICK_COMMAND_LABEL_KEYS)) {
        const leaf = key.split('.').at(-1)!;
        expect(typeof labelMap?.[leaf], `${locale} missing ${key}`).toBe('string');
        expect(labelMap![leaf]!.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0);
      }
      expect(Object.keys(phraseMap!).sort(), `${locale} quick_input.phrase_item exact keys`).toEqual(
        Object.values(BUILTIN_QUICK_PHRASE_KEYS).map((k) => k.split('.').at(-1)!).sort(),
      );
      expect(phraseMap?.test_push, `${locale} must not contain removed test_push`).toBeUndefined();
      for (const key of Object.values(BUILTIN_QUICK_PHRASE_KEYS)) {
        const leaf = key.split('.').at(-1)!;
        expect(typeof phraseMap?.[leaf], `${locale} missing ${key}`).toBe('string');
        expect(phraseMap![leaf]!.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0);
      }
    }

    const tEn = makeLocaleTranslator('en');
    expect(getLocalizedBuiltinQuickPhrases(tEn)).toEqual([...DEFAULT_QUICK_PHRASES]);
    for (const cmd of allBuiltins) {
      expect(getQuickCommandShortLabel(cmd, tEn), `en should suppress redundant label for ${cmd}`).toBe('');
    }
  });

  it('supports Chinese slash command label/description search while returning canonical commands', () => {
    const tZh = makeLocaleTranslator('zh-CN');
    expect(getQuickCommandShortLabel('/stop', tZh)).toBe('停止');
    expect(getQuickCommandShortLabel('/clear', tZh)).toBe('清空');
    expect(getQuickCommandShortLabel('/handoff', tZh)).toBe('交接');
    expect(getQuickCommandShortLabel('/model', tZh)).toBe('模型');
    expect(getSlashCommandSuggestions('codex-sdk', [], '模型', tZh)).toEqual(['/model']);
    expect(getSlashCommandSuggestions('codex-sdk', [], '清空', tZh)).toEqual(['/clear']);
    expect(getSlashCommandSuggestions('codex-sdk', [], '停止', tZh)).toEqual(['/stop']);
    expect(getSlashCommandSuggestions('codex-sdk', [], '释放', tZh)).toEqual(['/compact']);
  });

  it('keeps canonical prefix matches ahead of localized label or description matches', () => {
    const tEn = makeLocaleTranslator('en');
    const mSuggestions = getSlashCommandSuggestions('codex-sdk', [], 'm', tEn);
    expect(mSuggestions[0]).toBe('/model');
    expect(mSuggestions).toContain('/stop');
    expect(mSuggestions).toContain('/compact');

    const tSuggestions = getSlashCommandSuggestions('codex-sdk', [], 't', tEn);
    expect(tSuggestions[0]).toBe('/thinking');
    expect(tSuggestions).toContain('/stop');
  });

  it('keeps multi-word localized command labels open across spaces without matching arbitrary arguments', () => {
    const tEn = makeLocaleTranslator('en');
    const tEs = makeLocaleTranslator('es');
    const tKo = makeLocaleTranslator('ko');
    const tRu = makeLocaleTranslator('ru');

    expect(matchSlashCommandTrigger('/Rápido ', tEs, 'codex-sdk')).toBe('Rápido ');
    expect(matchSlashCommandTrigger('/Rápido s', tEs, 'codex-sdk')).toBe('Rápido s');
    expect(matchSlashCommandTrigger('/Rápido sí', tEs, 'codex-sdk')).toBe('Rápido sí');
    expect(matchSlashCommandTrigger('／Rápido sí', tEs, 'codex-sdk')).toBe('Rápido sí');
    expect(getSlashCommandSuggestions('codex-sdk', [], 'Rápido sí', tEs)).toEqual(['/fast on']);
    expect(matchSlashCommandTrigger('/Estado rápido', tEs, 'codex-sdk')).toBe('Estado rápido');
    expect(getSlashCommandSuggestions('codex-sdk', [], 'Estado rápido', tEs)).toEqual(['/fast status']);

    expect(matchSlashCommandTrigger('/빠름 ', tKo, 'codex-sdk')).toBe('빠름 ');
    expect(matchSlashCommandTrigger('/빠름 켜기', tKo, 'codex-sdk')).toBe('빠름 켜기');
    expect(getSlashCommandSuggestions('codex-sdk', [], '빠름 켜기', tKo)).toEqual(['/fast on']);

    expect(matchSlashCommandTrigger('/Быстр. вкл', tRu, 'codex-sdk')).toBe('Быстр. вкл');
    expect(getSlashCommandSuggestions('codex-sdk', [], 'Быстр. вкл', tRu)).toEqual(['/fast on']);

    // Arbitrary arguments, trailing space after complete label, non-supporting providers, and English /fast  remain closed.
    expect(matchSlashCommandTrigger('/fast ', tEn, 'codex-sdk')).toBeNull();
    expect(matchSlashCommandTrigger('/fast on', tEn, 'codex-sdk')).toBeNull();
    expect(matchSlashCommandTrigger('/stop now', tEs, 'codex-sdk')).toBeNull();
    expect(matchSlashCommandTrigger('/Rápido sí ', tEs, 'codex-sdk')).toBeNull();
    expect(matchSlashCommandTrigger('/Rápido sí extra', tEs, 'codex-sdk')).toBeNull();
    expect(matchSlashCommandTrigger('/ ', tEs, 'codex-sdk')).toBeNull();
    expect(matchSlashCommandTrigger('//Rápido sí', tEs, 'codex-sdk')).toBeNull();
    expect(matchSlashCommandTrigger('/Rápido sí', tEs, 'claude-code')).toBeNull();
  });

  it('supports bilingual localized phrase filtering and case-insensitive deduplication', () => {
    const tZh = makeLocaleTranslator('zh-CN');
    expect(getLocalizedBuiltinQuickPhrases(tZh)).toEqual([
      '继续',
      '好的',
      '修复',
      '拉取代码',
      '提交并推送',
      'CI 失败，修复一下',
    ]);
    expect(getQuickPhraseSuggestions([], 'ci', tZh)).toEqual(['CI 失败，修复一下']);
    expect(getQuickPhraseSuggestions([], 'pull', tZh)).toEqual(['拉取代码']);
    expect(getQuickPhraseSuggestions([], 'push', tZh)).toEqual(['提交并推送']);
    expect(getQuickPhraseSuggestions([], 'yes', tZh)).toEqual(['好的']);
    expect(getQuickPhraseSuggestions([], '提交', tZh)).toEqual(['提交并推送']);
    expect(getQuickPhraseSuggestions([], '继续', tZh)).toEqual(['继续']);
    expect(getQuickPhraseSuggestions(['继续', '自定义'], '', tZh)).toEqual([
      '继续',
      '好的',
      '修复',
      '拉取代码',
      '提交并推送',
      'CI 失败，修复一下',
      '自定义',
    ]);
  });

  it('falls back safely when t() returns raw keys or underscore leaf names', () => {
    const rawKeyT = (key: string) => key;
    const leafT = (key: string) => key.split('.').at(-1) ?? key;

    expect(getQuickCommandShortLabel('/stop', rawKeyT)).toBe('');
    expect(getQuickCommandShortLabel('/fast on', rawKeyT)).toBe('');
    expect(getQuickCommandShortLabel('/stop', leafT)).toBe('');
    expect(getQuickCommandShortLabel('/fast on', leafT)).toBe('');
    expect(getLocalizedBuiltinQuickPhrases(rawKeyT)).toEqual([...DEFAULT_QUICK_PHRASES]);
    expect(getLocalizedBuiltinQuickPhrases(leafT)).toEqual([...DEFAULT_QUICK_PHRASES]);
    expect(getSlashCommandSuggestions('codex-sdk', [], 'command_label', rawKeyT)).toEqual([]);
    expect(getSlashCommandSuggestions('codex-sdk', [], 'fast_on', leafT)).toEqual([]);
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
