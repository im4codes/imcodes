import { describe, expect, it } from 'vitest';
import {
  COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH,
  COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
  CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY,
  DEFAULT_UI_TREE_BLOCKLIST_APPS,
  UI_TREE_APP_BLOCKED_ERROR_PREFIX,
  UI_TREE_BLOCKLIST_ACTIONS,
  UI_TREE_BLOCKLIST_MAX_APP_LENGTH,
  UI_TREE_BLOCKLIST_MAX_APPS,
  UI_TREE_BLOCKLIST_MCP_TOOLS,
  applyUiTreeBlocklistMutation,
  computerUseDocs,
  formatUiTreeAppBlockedError,
  formatUiTreeAppBlockedMessage,
  isHardNonRetryableBatchError,
  matchBlockedUiTreeApp,
  normalizeUiTreeAppIdentifier,
  normalizeUiTreeBlocklistApps,
  parseStoredUiTreeBlocklistPref,
  serializeUiTreeBlocklistPref,
  validateComputerUseFrame,
} from '../../shared/computer-use.js';
import {
  CONTROLLED_NODE_CAPABILITIES,
  validateControlledNodeCapabilities,
} from '../../shared/controlled-node-capabilities.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { matchDaemonTokenRoute } from '../../shared/daemon-token-routes.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';

describe('shared UI-tree app blocklist contract', () => {
  it('defaults unset/malformed prefs to empty array and keeps explicit lists intact', () => {
    expect(COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY).toBe('computer_use_ui_tree_blocklist');
    expect(DEFAULT_UI_TREE_BLOCKLIST_APPS).toEqual([]);
    expect(parseStoredUiTreeBlocklistPref(null)).toEqual([]);
    expect(parseStoredUiTreeBlocklistPref(undefined)).toEqual([]);
    expect(parseStoredUiTreeBlocklistPref('null')).toEqual([]);
    expect(parseStoredUiTreeBlocklistPref('{not-json')).toEqual([]);
    expect(parseStoredUiTreeBlocklistPref({ unexpected: true })).toEqual([]);
    expect(parseStoredUiTreeBlocklistPref({ version: 1, apps: ['WeChat'] })).toEqual(['WeChat']);

    expect(parseStoredUiTreeBlocklistPref([])).toEqual([]);
    expect(parseStoredUiTreeBlocklistPref({ version: 1, apps: [] })).toEqual([]);
    expect(parseStoredUiTreeBlocklistPref(JSON.stringify({ version: 1, apps: [] }))).toEqual([]);
    expect(serializeUiTreeBlocklistPref([])).toEqual({ version: 1, apps: [] });
  });

  it('normalizes, trims, bounds, and deduplicates blocklist entries preserving first casing', () => {
    expect(normalizeUiTreeAppIdentifier('  WeChat.EXE  ')).toBe('wechat');
    expect(normalizeUiTreeAppIdentifier('Telegram.app')).toBe('telegram');

    const overLen = 'a'.repeat(UI_TREE_BLOCKLIST_MAX_APP_LENGTH + 1);
    const cleaned = normalizeUiTreeBlocklistApps([
      '',
      '   ',
      'WeChat',
      'wechat.exe',
      'WECHAT.APP',
      'Slack',
      'slack',
      overLen,
      42,
      null,
    ]);
    expect(cleaned).toEqual(['WeChat', 'Slack']);

    const many = Array.from({ length: UI_TREE_BLOCKLIST_MAX_APPS + 10 }, (_, i) => `App${i}`);
    expect(normalizeUiTreeBlocklistApps(many)).toHaveLength(UI_TREE_BLOCKLIST_MAX_APPS);
  });

  it('matches all built-in WeChat aliases and custom entries case/suffix-insensitively', () => {
    const wechatBlock = ['WeChat'];
    for (const candidate of [
      'WeChat',
      'WeChat.exe',
      'wechat.EXE',
      'WeChat.app',
      'Weixin',
      'Weixin.exe',
      '微信',
      'com.tencent.xinwechat',
      'COM.TENCENT.XINWECHAT',
    ]) {
      expect(matchBlockedUiTreeApp(candidate, wechatBlock)).toBe('WeChat');
    }
    expect(matchBlockedUiTreeApp('Safari', wechatBlock)).toBeNull();
    expect(matchBlockedUiTreeApp(['Finder', 'com.tencent.xinwechat'], wechatBlock)).toBe('WeChat');

    // Adding any alias activates the full WeChat alias group
    expect(matchBlockedUiTreeApp('WeChat.exe', ['Weixin'])).toBe('Weixin');
    expect(matchBlockedUiTreeApp('微信', ['com.tencent.xinwechat'])).toBe('com.tencent.xinwechat');

    // Custom entries match case-insensitively ignoring .exe/.app
    expect(matchBlockedUiTreeApp('Telegram.exe', ['telegram'])).toBe('telegram');
    expect(matchBlockedUiTreeApp('DingTalk.app', ['DingTalk'])).toBe('DingTalk');
    expect(matchBlockedUiTreeApp('Signal', ['Telegram'])).toBeNull();
    expect(matchBlockedUiTreeApp('WeChat', [])).toBeNull();
  });

  it('formats blocked errors/messages and marks them non-retryable for action_batch', () => {
    expect(formatUiTreeAppBlockedError('WeChat')).toBe(`${UI_TREE_APP_BLOCKED_ERROR_PREFIX}:WeChat`);
    expect(formatUiTreeAppBlockedMessage('WeChat')).toContain('screenshot');
    expect(formatUiTreeAppBlockedMessage('WeChat')).toContain('AIKVMbox');
    expect(isHardNonRetryableBatchError('ui_tree_app_blocked:WeChat')).toBe(true);
    expect(computerUseDocs('safety')).toContain(UI_TREE_APP_BLOCKED_ERROR_PREFIX);
  });

  it('validates optional uiTreeBlocklist on ComputerUseFrame and registers capability & route', () => {
    const base = {
      type: DAEMON_COMMAND_TYPES.COMPUTER_USE,
      correlationId: 'corr-12345678',
      tool: 'get_app_state',
      arguments: { app: 'Safari' },
    };
    const withoutField = validateComputerUseFrame(base);
    expect(withoutField.ok).toBe(true);
    if (withoutField.ok) expect('uiTreeBlocklist' in withoutField.value).toBe(false);

    const withEmpty = validateComputerUseFrame({ ...base, uiTreeBlocklist: [] });
    expect(withEmpty.ok).toBe(true);
    if (withEmpty.ok) expect(withEmpty.value.uiTreeBlocklist).toEqual([]);

    const withApps = validateComputerUseFrame({ ...base, uiTreeBlocklist: ['WeChat', 'wechat.exe', 'Slack'] });
    expect(withApps.ok).toBe(true);
    if (withApps.ok) expect(withApps.value.uiTreeBlocklist).toEqual(['WeChat', 'Slack']);

    expect(validateComputerUseFrame({ ...base, uiTreeBlocklist: 'WeChat' }).ok).toBe(false);
    expect(validateComputerUseFrame({ ...base, uiTreeBlocklist: [''] }).ok).toBe(false);
    expect(validateComputerUseFrame({ ...base, uiTreeBlocklist: ['x'.repeat(UI_TREE_BLOCKLIST_MAX_APP_LENGTH + 1)] }).ok).toBe(false);
    expect(validateComputerUseFrame({
      ...base,
      uiTreeBlocklist: Array.from({ length: UI_TREE_BLOCKLIST_MAX_APPS + 1 }, (_, i) => `A${i}`),
    }).ok).toBe(false);

    expect(CONTROLLED_NODE_CAPABILITIES).toContain(CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY);
    expect(validateControlledNodeCapabilities([CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY])).toEqual({
      ok: true,
      value: [CONTROLLED_NODE_UI_TREE_BLOCKLIST_CAPABILITY],
    });
    expect(matchDaemonTokenRoute('GET', COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH, NODE_ROLE.FULL)).toBeTruthy();
    expect(matchDaemonTokenRoute('PUT', COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH, NODE_ROLE.FULL)).toBeTruthy();
    expect(matchDaemonTokenRoute('GET', COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH, NODE_ROLE.CONTROLLED)).toBeUndefined();
    expect(matchDaemonTokenRoute('PUT', COMPUTER_USE_UI_TREE_BLOCKLIST_API_PATH, NODE_ROLE.CONTROLLED)).toBeUndefined();
    expect(formatUiTreeAppBlockedMessage('WeChat')).toContain(UI_TREE_BLOCKLIST_MCP_TOOLS.GET);
    expect(formatUiTreeAppBlockedMessage('WeChat')).toContain(UI_TREE_BLOCKLIST_MCP_TOOLS.SET);
    expect(computerUseDocs('safety')).toContain(UI_TREE_BLOCKLIST_MCP_TOOLS.SET);
  });

  it('applies add/remove/replace/reset mutations with dedup, WeChat alias removal, and validation', () => {
    // add: dedupes case/.exe/.app and preserves existing order
    expect(applyUiTreeBlocklistMutation(['WeChat'], {
      action: UI_TREE_BLOCKLIST_ACTIONS.ADD,
      apps: ['wechat.exe', 'Slack', 'SLACK.app', 'Telegram'],
    })).toEqual({
      ok: true,
      apps: ['WeChat', 'Slack', 'Telegram'],
      added: ['Slack', 'Telegram'],
      removed: [],
    });

    // remove: any WeChat alias removes WeChat and allows empty []
    for (const alias of ['WeChat.exe', '微信', 'Weixin', 'com.tencent.xinwechat']) {
      expect(applyUiTreeBlocklistMutation(['WeChat'], {
        action: UI_TREE_BLOCKLIST_ACTIONS.REMOVE,
        apps: [alias],
      })).toEqual({
        ok: true,
        apps: [],
        added: [],
        removed: ['WeChat'],
      });
    }

    // replace: allows empty [] to clear all, or replaces with deduped list
    expect(applyUiTreeBlocklistMutation(['WeChat', 'Slack'], {
      action: UI_TREE_BLOCKLIST_ACTIONS.REPLACE,
      apps: [],
    })).toEqual({
      ok: true,
      apps: [],
      added: [],
      removed: ['WeChat', 'Slack'],
    });
    expect(applyUiTreeBlocklistMutation(['WeChat', 'Slack'], {
      action: UI_TREE_BLOCKLIST_ACTIONS.REPLACE,
      apps: ['Discord', 'discord.exe'],
    })).toEqual({
      ok: true,
      apps: ['Discord'],
      added: ['Discord'],
      removed: ['WeChat', 'Slack'],
    });

    // reset: clears to default []
    expect(applyUiTreeBlocklistMutation(['Slack', 'Discord'], {
      action: UI_TREE_BLOCKLIST_ACTIONS.RESET,
    })).toEqual({
      ok: true,
      apps: [],
      added: [],
      removed: ['Slack', 'Discord'],
    });

    // validation errors
    expect(applyUiTreeBlocklistMutation(['WeChat'], { action: 'add' }).ok).toBe(false);
    expect(applyUiTreeBlocklistMutation(['WeChat'], { action: 'add', apps: [] }).ok).toBe(false);
    expect(applyUiTreeBlocklistMutation(['WeChat'], { action: 'add', apps: ['   '] }).ok).toBe(false);
    expect(applyUiTreeBlocklistMutation(['WeChat'], { action: 'add', apps: ['.exe'] }).ok).toBe(false);
    expect(applyUiTreeBlocklistMutation(['WeChat'], { action: 'remove' }).ok).toBe(false);
    expect(applyUiTreeBlocklistMutation(['WeChat'], { action: 'remove', apps: [] }).ok).toBe(false);
    expect(applyUiTreeBlocklistMutation(['WeChat'], { action: 'replace' }).ok).toBe(false);
    expect(applyUiTreeBlocklistMutation(['WeChat'], { action: 'add', apps: ['a'.repeat(UI_TREE_BLOCKLIST_MAX_APP_LENGTH + 1)] }).ok).toBe(false);
    const full = Array.from({ length: UI_TREE_BLOCKLIST_MAX_APPS }, (_, i) => `App${i}`);
    expect(applyUiTreeBlocklistMutation(full, { action: 'add', apps: ['OneMore'] }).ok).toBe(false);
    const dup65 = Array.from({ length: UI_TREE_BLOCKLIST_MAX_APPS + 1 }, () => 'Slack');
    expect(applyUiTreeBlocklistMutation(['WeChat'], { action: 'add', apps: dup65 }).ok).toBe(false);
    expect(applyUiTreeBlocklistMutation(['WeChat'], { action: 'remove', apps: dup65 }).ok).toBe(false);
    expect(applyUiTreeBlocklistMutation(['WeChat'], { action: 'replace', apps: dup65 }).ok).toBe(false);
    expect(applyUiTreeBlocklistMutation(['WeChat'], { action: 'reset', apps: dup65 }).ok).toBe(false);
    expect(applyUiTreeBlocklistMutation(['Slack'], {
      action: 'reset',
      apps: ['x'.repeat(UI_TREE_BLOCKLIST_MAX_APP_LENGTH + 1)],
    }).ok).toBe(false);
    expect(applyUiTreeBlocklistMutation(['Slack'], {
      action: 'reset',
      apps: ['Telegram'],
    })).toEqual({
      ok: true,
      apps: [],
      added: [],
      removed: ['Slack'],
    });
    expect(applyUiTreeBlocklistMutation([], {
      action: 'replace',
      apps: Array.from({ length: UI_TREE_BLOCKLIST_MAX_APPS + 1 }, (_, i) => `App${i}`),
    }).ok).toBe(false);
    expect(applyUiTreeBlocklistMutation(['WeChat'], { action: 'bogus' as never }).ok).toBe(false);
  });
});
