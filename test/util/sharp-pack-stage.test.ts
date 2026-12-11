import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stageSharpForPack, restoreSharpAfterPack } from '../../scripts/sharp-pack-stage.mjs';

describe('reversible sharp pack staging', () => {
  it('excludes both hoisted and nested native deps from the pack, then restores them without npm', () => {
    const root = mkdtempSync(join(tmpdir(), 'imc-sharp-pack-'));
    try {
      const paths = ['node_modules/sharp/package.json', 'node_modules/@img/sharp-linux-x64/package.json',
        'node_modules/@huggingface/transformers/node_modules/sharp/package.json',
        'node_modules/@huggingface/transformers/node_modules/@img/colour/package.json'];
      for (const path of paths) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), path);
      }
      stageSharpForPack(root);
      for (const path of paths) expect(existsSync(join(root, path))).toBe(false);
      restoreSharpAfterPack(root);
      for (const path of paths) expect(readFileSync(join(root, path), 'utf8')).toBe(path);
      expect(existsSync(join(root, '.imcodes-sharp-pack-backup'))).toBe(false);
      // Retrying pack after an interrupted prior staging remains recoverable.
      stageSharpForPack(root);
      stageSharpForPack(root);
      restoreSharpAfterPack(root);
      for (const path of paths) expect(readFileSync(join(root, path), 'utf8')).toBe(path);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
