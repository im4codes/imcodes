/**
 * @vitest-environment node
 */
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { globalFontPostCssPlugin } from '../vite.config.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('globalFontPostCssPlugin', () => {
  it('scales font-size declarations inside @imported src CSS files while skipping node_modules and inherit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-font-postcss-'));
    tempDirs.push(dir);

    const srcDir = join(dir, 'src');
    mkdirSync(join(srcDir, 'styles'), { recursive: true });
    mkdirSync(join(dir, 'node_modules/vendor-pkg'), { recursive: true });

    writeFileSync(
      join(dir, 'node_modules/vendor-pkg/lib.css'),
      '.vendor-rule { font-size: 14px; }\n',
    );
    writeFileSync(
      join(srcDir, 'styles/part.css'),
      '.part-px { font-size: 12px; }\n.part-rem { font-size: 0.75rem; }\n.part-inherit { font-size: inherit; }\n',
    );
    writeFileSync(
      join(srcDir, 'entry.css'),
      '@import "./styles/part.css";\n.entry-px { font-size: 16px; }\n',
    );
    writeFileSync(
      join(srcDir, 'main.js'),
      "import '../node_modules/vendor-pkg/lib.css';\nimport './entry.css';\n",
    );
    writeFileSync(
      join(dir, 'index.html'),
      '<!doctype html><html><head><script type="module" src="./src/main.js"></script></head><body></body></html>\n',
    );

    const outDir = join(dir, 'dist');
    await build({
      root: dir,
      logLevel: 'silent',
      css: {
        postcss: {
          plugins: [globalFontPostCssPlugin(srcDir)],
        },
      },
      build: {
        outDir,
        minify: false,
      },
    });

    const assetsDir = join(outDir, 'assets');
    const cssFiles = readdirSync(assetsDir).filter((f) => f.endsWith('.css'));
    expect(cssFiles.length).toBeGreaterThan(0);
    const bundled = cssFiles.map((f: string) => readFileSync(join(assetsDir, f), 'utf8')).join('\n');

    expect(bundled).not.toContain('@import');
    expect(bundled).toContain('.part-px');
    expect(bundled).toMatch(/\.part-px\s*\{\s*font-size:\s*max\(8px,\s*calc\(12px \+ var\(--imcodes-global-font-delta,\s*0px\)\)\)/);
    expect(bundled).toMatch(/\.part-rem\s*\{\s*font-size:\s*max\(8px,\s*calc\(0\.75rem \+ var\(--imcodes-global-font-delta,\s*0px\)\)\)/);
    expect(bundled).toMatch(/\.entry-px\s*\{\s*font-size:\s*max\(8px,\s*calc\(16px \+ var\(--imcodes-global-font-delta,\s*0px\)\)\)/);
    expect(bundled).toMatch(/\.part-inherit\s*\{\s*font-size:\s*inherit/);
    expect(bundled).toMatch(/\.vendor-rule\s*\{\s*font-size:\s*14px/);
  });
});
