// Keep platform-specific sharp trees outside the npm pack file allowlist.
// All operations are renames on the same filesystem, preserving inode contents.
import { existsSync, mkdirSync, renameSync, rmdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const trees = [
  'node_modules/sharp',
  'node_modules/@img',
  'node_modules/@huggingface/transformers/node_modules/sharp',
  'node_modules/@huggingface/transformers/node_modules/@img',
];
const backupName = '.imcodes-sharp-pack-backup';

export function restoreSharpAfterPack(root) {
  const backup = join(root, backupName);
  for (const tree of trees) {
    const saved = join(backup, tree);
    if (!existsSync(saved)) continue;
    const target = join(root, tree);
    // An interrupted pack may be followed by a manual npm install. Never
    // replace the newly installed tree with the older backup.
    if (existsSync(target)) {
      console.warn(`[sharp-pack] kept backup at ${saved}; destination already exists`);
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    renameSync(saved, target);
  }
  // Remove only empty staging directories, never a conflicting backup.
  const parents = new Set(trees.flatMap(tree => {
    const result = [];
    let dir = dirname(join(backup, tree));
    while (dir.startsWith(backup)) {
      result.push(dir);
      if (dir === backup) break;
      dir = dirname(dir);
    }
    return result;
  }));
  for (const dir of [...parents].sort((a, b) => b.length - a.length)) {
    try { rmdirSync(dir); } catch { /* absent or still holding backup */ }
  }
}

export function stageSharpForPack(root) {
  restoreSharpAfterPack(root);
  const backup = join(root, backupName);
  if (existsSync(backup)) {
    throw new Error(`[sharp-pack] unresolved backup at ${backup}; reconcile before packing`);
  }
  try {
    for (const tree of trees) {
      const source = join(root, tree);
      if (!existsSync(source)) continue;
      const target = join(backup, tree);
      mkdirSync(dirname(target), { recursive: true });
      renameSync(source, target);
    }
  } catch (err) {
    restoreSharpAfterPack(root);
    throw err;
  }
}
