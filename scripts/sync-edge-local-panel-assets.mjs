#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, '..');
export const EDGE_LOCAL_PANEL_TEMPLATE_PATH = resolve(
  REPO_ROOT,
  'crates/imcodes-edge/src/local_panel_template.html',
);

export const EDGE_LOCAL_PANEL_PLACEHOLDERS = Object.freeze({
  publicNodeId: '__EDGE_PUBLIC_NODE_ID__',
  manageUrl: '__EDGE_MANAGE_URL__',
  shareUrl: '__EDGE_SHARE_URL__',
  csrf: '__EDGE_CSRF__',
});

export async function renderEdgeLocalPanelTemplate() {
  const result = await build({
    entryPoints: [resolve(REPO_ROOT, 'src/node/local-panel-page.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    logLevel: 'silent',
    loader: { '.json': 'json' },
  });
  const code = result.outputFiles[0]?.text ?? '';
  const exported = { exports: {} };
  const require = createRequire(import.meta.url);
  runInNewContext(code, { module: exported, exports: exported.exports, require, process, console }, { timeout: 5_000 });
  const renderLocalPanelPage = exported.exports.renderLocalPanelPage;
  if (typeof renderLocalPanelPage !== 'function') {
    throw new Error('Failed to load renderLocalPanelPage from src/node/local-panel-page.ts');
  }
  const html = renderLocalPanelPage(EDGE_LOCAL_PANEL_PLACEHOLDERS);
  for (const [key, token] of Object.entries(EDGE_LOCAL_PANEL_PLACEHOLDERS)) {
    const first = html.indexOf(token);
    const last = html.lastIndexOf(token);
    if (first === -1 || first !== last) {
      throw new Error(
        `Edge local panel placeholder ${key} (${token}) must appear exactly once (first=${first}, last=${last})`,
      );
    }
  }
  return html;
}

async function main() {
  const checkOnly = process.argv.includes('--check');
  const rendered = await renderEdgeLocalPanelTemplate();
  if (checkOnly) {
    let existing = '';
    try {
      existing = readFileSync(EDGE_LOCAL_PANEL_TEMPLATE_PATH, 'utf8');
    } catch (err) {
      console.error(`Missing edge local panel template at ${EDGE_LOCAL_PANEL_TEMPLATE_PATH}:`, err);
      process.exit(1);
    }
    if (existing !== rendered) {
      console.error(
        'Edge local panel template is out of sync with src/node/local-panel-page.ts.\n'
        + 'Run: node scripts/sync-edge-local-panel-assets.mjs',
      );
      process.exit(1);
    }
    console.log(`edge local panel template up to date (${rendered.length} bytes)`);
    return;
  }

  mkdirSync(dirname(EDGE_LOCAL_PANEL_TEMPLATE_PATH), { recursive: true });
  writeFileSync(EDGE_LOCAL_PANEL_TEMPLATE_PATH, rendered, 'utf8');
  console.log(`Generated ${EDGE_LOCAL_PANEL_TEMPLATE_PATH} (${rendered.length} bytes)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
