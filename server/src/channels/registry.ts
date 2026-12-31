import type { ChannelPluginManifest } from '../../../shared/channel-plugins.js';
import type { ServerChannelPlugin } from './types.js';
import { genericWebhookPlugin } from './plugins/generic-webhook.js';
import { customBridgePlugin } from './plugins/custom-bridge.js';
import { telegramChannelPlugin } from './plugins/telegram.js';
import { discordChannelPlugin } from './plugins/discord.js';
import { feishuChannelPlugin } from './plugins/feishu.js';
import { dingtalkChannelPlugin } from './plugins/dingtalk.js';
import { wecomChannelPlugin } from './plugins/wecom.js';
import { slackChannelPlugin } from './plugins/slack.js';
import { emailChannelPlugin } from './plugins/email.js';
import { teamsChannelPlugin } from './plugins/teams.js';
import { mattermostChannelPlugin } from './plugins/mattermost.js';
import { matrixChannelPlugin } from './plugins/matrix.js';

const builtins: readonly ServerChannelPlugin[] = [
  telegramChannelPlugin,
  discordChannelPlugin,
  feishuChannelPlugin,
  dingtalkChannelPlugin,
  wecomChannelPlugin,
  slackChannelPlugin,
  emailChannelPlugin,
  teamsChannelPlugin,
  mattermostChannelPlugin,
  matrixChannelPlugin,
  customBridgePlugin,
  genericWebhookPlugin,
];

const BUILTIN_IDS = new Set<string>(builtins.map((p) => p.manifest.id));
const plugins = new Map<string, ServerChannelPlugin>();

function ensureBuiltins(): void {
  if (plugins.size > 0) return;
  for (const p of builtins) {
    plugins.set(p.manifest.id, p);
  }
}

ensureBuiltins();

export function getBuiltinChannelPluginIds(): ReadonlySet<string> {
  return BUILTIN_IDS;
}

export function registerChannelPlugin(
  plugin: ServerChannelPlugin,
  opts?: { allowOverrideExternal?: boolean },
): { ok: true } | { ok: false; reason: string } {
  ensureBuiltins();
  const id = plugin.manifest.id.toLowerCase();
  if (BUILTIN_IDS.has(id)) {
    return { ok: false, reason: 'cannot_override_builtin_plugin' };
  }
  if (plugins.has(id) && !opts?.allowOverrideExternal) {
    return { ok: false, reason: 'plugin_already_registered' };
  }
  plugins.set(id, plugin);
  return { ok: true };
}

export function getChannelPlugin(pluginId: string): ServerChannelPlugin | undefined {
  ensureBuiltins();
  return plugins.get(pluginId.toLowerCase());
}

export function listChannelPlugins(): ServerChannelPlugin[] {
  ensureBuiltins();
  return [...plugins.values()];
}

export function listChannelManifests(): ChannelPluginManifest[] {
  ensureBuiltins();
  return [...plugins.values()].map((p) => p.manifest);
}

/** Test helper: remove externally loaded plugins while keeping builtins intact. */
export function resetExternalChannelPlugins(): void {
  plugins.clear();
  for (const p of builtins) {
    plugins.set(p.manifest.id, p);
  }
}
