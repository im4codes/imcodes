import { readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { imcodesStateDir } from '../../util/imcodes-state-dir.js';
import { CHANNEL_BUILTIN_IDS, isValidChannelPluginId } from '../../../shared/channel-plugins.js';
import type { DaemonChannelPlugin } from './types.js';
import { telegramLongConnPlugin } from './plugins/telegram-long-conn.js';
import { discordLongConnPlugin } from './plugins/discord-long-conn.js';
import { feishuLongConnPlugin } from './plugins/feishu.js';
import { dingtalkLongConnPlugin } from './plugins/dingtalk.js';
import { slackLongConnPlugin } from './plugins/slack.js';
import { emailLongConnPlugin } from './plugins/email.js';
import { mattermostLongConnPlugin } from './plugins/mattermost.js';
import { matrixLongConnPlugin } from './plugins/matrix.js';
import logger from '../../util/logger.js';

const builtins: readonly DaemonChannelPlugin[] = [
  telegramLongConnPlugin,
  discordLongConnPlugin,
  feishuLongConnPlugin,
  dingtalkLongConnPlugin,
  slackLongConnPlugin,
  emailLongConnPlugin,
  mattermostLongConnPlugin,
  matrixLongConnPlugin,
];

const BUILTIN_IDS = new Set<string>([
  ...builtins.map((p) => p.id),
  ...Object.values(CHANNEL_BUILTIN_IDS),
]);

const registry = new Map<string, DaemonChannelPlugin>();

function ensureBuiltins(): void {
  if (registry.size > 0) return;
  for (const p of builtins) {
    registry.set(p.id, p);
  }
}

ensureBuiltins();

export function getDaemonChannelPlugin(pluginId: string): DaemonChannelPlugin | undefined {
  ensureBuiltins();
  return registry.get(pluginId.toLowerCase());
}

export function registerDaemonChannelPlugin(
  plugin: DaemonChannelPlugin,
): { ok: true } | { ok: false; reason: string } {
  ensureBuiltins();
  const id = plugin.id?.toLowerCase?.() ?? '';
  if (!isValidChannelPluginId(id)) return { ok: false, reason: 'invalid_plugin_id' };
  if (BUILTIN_IDS.has(id)) return { ok: false, reason: 'cannot_override_builtin_plugin' };
  registry.set(id, plugin);
  return { ok: true };
}

export function resetExternalDaemonChannelPlugins(): void {
  registry.clear();
  for (const p of builtins) {
    registry.set(p.id, p);
  }
}

export async function loadExternalDaemonChannelPlugins(customDir?: string): Promise<{ loaded: string[]; skipped: string[] }> {
  ensureBuiltins();
  const dir = customDir ?? process.env.IMCODES_CHANNEL_PLUGINS_DIR ?? join(imcodesStateDir(), 'plugins', 'channels');
  const loaded: string[] = [];
  const skipped: string[] = [];
  if (!dir || !existsSync(dir)) return { loaded, skipped };

  let entries: string[];
  try {
    entries = readdirSync(dir)
      .filter((f) => f.endsWith('.mjs') || f.endsWith('.js'))
      .sort();
  } catch (err) {
    logger.warn({ dir, err: err instanceof Error ? err.message : String(err) }, 'Failed to read daemon channel plugins dir');
    return { loaded, skipped };
  }

  for (const file of entries) {
    const fullPath = resolve(dir, file);
    try {
      const mod = await import(pathToFileURL(fullPath).href) as { default?: unknown; plugin?: unknown };
      const candidate = (mod.default ?? mod.plugin) as Partial<DaemonChannelPlugin> | undefined;
      if (!candidate || typeof candidate.id !== 'string' || typeof candidate.start !== 'function') {
        skipped.push(file);
        continue;
      }
      const normalized: DaemonChannelPlugin = {
        id: candidate.id.toLowerCase(),
        maxMessageLength: typeof candidate.maxMessageLength === 'number' && candidate.maxMessageLength >= 64
          ? candidate.maxMessageLength
          : 4000,
        supportsApprovalCards: candidate.supportsApprovalCards,
        start: candidate.start,
      };
      const res = registerDaemonChannelPlugin(normalized);
      if (!res.ok) {
        logger.warn({ file, pluginId: normalized.id, reason: res.reason }, 'Skipped daemon channel plugin');
        skipped.push(file);
        continue;
      }
      loaded.push(normalized.id);
    } catch (err) {
      logger.warn({ file, err: err instanceof Error ? err.message : String(err) }, 'Failed to load daemon channel plugin');
      skipped.push(file);
    }
  }
  return { loaded, skipped };
}
