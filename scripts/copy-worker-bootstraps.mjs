#!/usr/bin/env node
/**
 * Copy plain-JS worker bootstrap files from src/ into dist/src/.
 *
 * `tsc` only processes .ts files (and .js when allowJs is on). Our worker
 * bootstraps are intentionally .mjs so they can be loaded by worker threads or
 * forked processes without any TS loader — but that means tsc ignores them, and the built
 * `dist/` tree would be missing the entry point the pool tries to spawn.
 *
 * This script copies every `src/**\/*.mjs` into the matching path under
 * `dist/src/`, preserving directory structure.
 */

import { cpSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..');
const srcRoot = join(repoRoot, 'src');
const distSrcRoot = join(repoRoot, 'dist', 'src');

if (!existsSync(srcRoot)) {
  console.warn(`copy-worker-bootstraps: missing src/ at ${srcRoot}, skipping`);
  process.exit(0);
}
if (!existsSync(distSrcRoot)) {
  console.warn(`copy-worker-bootstraps: missing dist/src/ at ${distSrcRoot}, skipping (run tsc first)`);
  process.exit(0);
}

let copied = 0;

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      walk(full);
      continue;
    }
    if (!entry.endsWith('.mjs')) continue;
    const rel = full.slice(srcRoot.length + 1);
    const target = join(distSrcRoot, rel);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(full, target);
    copied++;
  }
}

walk(srcRoot);

const pySdkSrcDir = join(srcRoot, 'sdk', 'python');
const pySdkDistDir = join(repoRoot, 'dist', 'sdk', 'python');
let pyCopied = 0;
if (existsSync(pySdkSrcDir)) {
  mkdirSync(pySdkDistDir, { recursive: true });
  for (const name of ['imcodes.py', 'py.typed']) {
    const srcFile = join(pySdkSrcDir, name);
    if (existsSync(srcFile)) {
      cpSync(srcFile, join(pySdkDistDir, name));
      pyCopied++;
    }
  }
}

const builtinSkillManifestDir = join(repoRoot, 'dist', 'builtin-skills');
mkdirSync(builtinSkillManifestDir, { recursive: true });
writeFileSync(
  join(builtinSkillManifestDir, 'manifest.json'),
  `${JSON.stringify({ version: 1, skills: [] }, null, 2)}\n`,
  'utf8',
);

console.log(`copy-worker-bootstraps: copied ${copied} .mjs file(s) to dist/src/, ${pyCopied} Python SDK file(s) to dist/sdk/python/, and wrote dist/builtin-skills/manifest.json`);
