import { readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import logger from '../util/logger.js';
import type { ServerChannelPlugin } from './types.js';
import { isValidChannelPluginManifest } from './security.js';
import { getBuiltinChannelPluginIds, registerChannelPlugin } from './registry.js';

export interface ExternalPluginLoadReport {
  dir: string;
  loaded: string[];
  skipped: Array<{ file: string; reason: string }>;
}

/**
 * Dynamically load external ServerChannelPlugin modules (`*.mjs` / `*.js`) from a local
 * directory (typically `IMCODES_CHANNEL_PLUGINS_DIR`). Strictly fail-closed per plugin:
 * syntax errors, invalid manifests, missing `sendOutbound`, or attempts to shadow a
 * builtin ID are logged and skipped without blocking server startup.
 */
export async function loadExternalChannelPlugins(dir?: string): Promise<ExternalPluginLoadReport> {
  const targetDir = (dir ?? process.env.IMCODES_CHANNEL_PLUGINS_DIR ?? '').trim();
  const report: ExternalPluginLoadReport = { dir: targetDir, loaded: [], skipped: [] };
  if (!targetDir) return report;

  const absDir = resolve(targetDir);
  let entries: string[];
  try {
    if (!statSync(absDir).isDirectory()) return report;
    entries = readdirSync(absDir).filter((f) => /\.(mjs|js)$/.test(f)).sort();
  } catch (err) {
    logger.warn({ dir: absDir, err }, 'Channel plugins directory unreadable — skipping external plugins');
    return report;
  }

  const builtinIds = getBuiltinChannelPluginIds();
  for (const file of entries) {
    const fullPath = join(absDir, file);
    try {
      const mod = await import(pathToFileURL(fullPath).href) as {
        default?: unknown;
        plugin?: unknown;
      };
      const candidate = (mod.default ?? mod.plugin) as Partial<ServerChannelPlugin> | undefined;
      if (!candidate || typeof candidate !== 'object') {
        report.skipped.push({ file, reason: 'missing_export' });
        logger.warn({ file }, 'External channel plugin missing default/plugin export — skipped');
        continue;
      }
      if (!isValidChannelPluginManifest(candidate.manifest)) {
        report.skipped.push({ file, reason: 'invalid_manifest' });
        logger.warn({ file }, 'External channel plugin has invalid manifest — skipped');
        continue;
      }
      if (typeof candidate.sendOutbound !== 'function') {
        report.skipped.push({ file, reason: 'missing_sendOutbound' });
        logger.warn({ file, pluginId: candidate.manifest.id }, 'External channel plugin missing sendOutbound — skipped');
        continue;
      }
      if (builtinIds.has(candidate.manifest.id.toLowerCase())) {
        report.skipped.push({ file, reason: 'cannot_override_builtin_plugin' });
        logger.warn({ file, pluginId: candidate.manifest.id }, 'External channel plugin tried to override builtin ID — skipped');
        continue;
      }
      const normalizedPlugin: ServerChannelPlugin = {
        ...candidate,
        manifest: {
          ...candidate.manifest,
          id: candidate.manifest.id.toLowerCase(),
          builtin: false,
        },
        sendOutbound: candidate.sendOutbound.bind(candidate),
      };
      const res = registerChannelPlugin(normalizedPlugin);
      if (!res.ok) {
        report.skipped.push({ file, reason: res.reason });
        logger.warn({ file, pluginId: normalizedPlugin.manifest.id, reason: res.reason }, 'External channel plugin rejected');
        continue;
      }
      report.loaded.push(normalizedPlugin.manifest.id);
      logger.info({ file, pluginId: normalizedPlugin.manifest.id }, 'Loaded external server channel plugin');
    } catch (err) {
      report.skipped.push({ file, reason: err instanceof Error ? err.message : 'import_error' });
      logger.warn({ file, err }, 'External channel plugin failed to load — isolated and skipped');
    }
  }

  return report;
}
