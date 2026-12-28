/**
 * @vitest-environment node
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readStylesheetWithImports } from './helpers/read-css.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'imcodes-read-css-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('readStylesheetWithImports', () => {
  it('recursively inlines nested relative @import statements in exact cascade order', () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, 'styles/sub'), { recursive: true });
    writeFileSync(join(dir, 'styles/tokens.css'), ':root { --a: 1; }\n');
    writeFileSync(join(dir, 'styles/sub/leaf.css'), '.leaf { color: red; }\n');
    writeFileSync(
      join(dir, 'styles/mid.css'),
      '@import "./sub/leaf.css";\n.mid { color: blue; }\n',
    );
    writeFileSync(
      join(dir, 'styles/url-form.css'),
      '.url-form { display: block; }\n',
    );
    writeFileSync(
      join(dir, 'entry.css'),
      [
        '@import "./styles/tokens.css";',
        '@import "./styles/mid.css";',
        '@import url("./styles/url-form.css");',
        '.after { opacity: 1; }',
      ].join('\n') + '\n',
    );

    const resolved = readStylesheetWithImports(join(dir, 'entry.css'));
    expect(resolved).toBe(
      [
        ':root { --a: 1; }',
        '.leaf { color: red; }',
        '.mid { color: blue; }',
        '.url-form { display: block; }',
        '.after { opacity: 1; }',
      ].join('\n') + '\n',
    );
  });

  it('strips UTF-8 BOM and deduplicates nested @charset while preserving root @charset', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'child.css'), '\uFEFF@charset "UTF-8";\n.child { margin: 0; }\n');
    writeFileSync(join(dir, 'root.css'), '\uFEFF@charset "UTF-8";\n@import "./child.css";\n');

    const resolved = readStylesheetWithImports(join(dir, 'root.css'));
    expect(resolved.startsWith('@charset "UTF-8";')).toBe(true);
    expect(resolved.match(/@charset/g)).toHaveLength(1);
    expect(resolved).toContain('.child { margin: 0; }');
  });

  it('preserves comments and does not expand @import directives inside comments or strings', () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, 'entry.css'),
      [
        '/* @import "./does-not-exist.css"; */',
        '.demo::after { content: "@import \'./also-missing.css\';"; }',
        '/* keep me */',
      ].join('\n') + '\n',
    );

    const resolved = readStylesheetWithImports(join(dir, 'entry.css'));
    expect(resolved).toContain('/* @import "./does-not-exist.css"; */');
    expect(resolved).toContain('.demo::after { content: "@import \'./also-missing.css\';"; }');
    expect(resolved).toContain('/* keep me */');
  });

  it('throws on missing imported stylesheets', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'entry.css'), '@import "./missing.css";\n');

    expect(() => readStylesheetWithImports(join(dir, 'entry.css'))).toThrow(/missing\.css/);
  });

  it('throws on circular @import chains', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'a.css'), '@import "./b.css";\n');
    writeFileSync(join(dir, 'b.css'), '@import "./a.css";\n');

    expect(() => readStylesheetWithImports(join(dir, 'a.css'))).toThrow(/Circular CSS @import/);
  });

  it('throws on unsupported conditional @import statements instead of dropping conditions', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'print.css'), '.x { display: none; }\n');
    writeFileSync(join(dir, 'entry.css'), '@import "./print.css" print;\n');

    expect(() => readStylesheetWithImports(join(dir, 'entry.css'))).toThrow(/Unsupported conditional @import/);
  });

  it('leaves absolute URL @import statements untouched', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'entry.css'), '@import "https://example.com/font.css";\n.a { color: red; }\n');

    const resolved = readStylesheetWithImports(join(dir, 'entry.css'));
    expect(resolved).toContain('@import "https://example.com/font.css";');
    expect(resolved).toContain('.a { color: red; }');
  });

  it('expands same-line @import statements after comments, @charset, or prior @import directives', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'a.css'), '.a { color: red; }\n');
    writeFileSync(join(dir, 'b.css'), '.b { color: blue; }\n');

    writeFileSync(join(dir, 'comment-entry.css'), '/* theme */ @import "./a.css";\n');
    const afterComment = readStylesheetWithImports(join(dir, 'comment-entry.css'));
    expect(afterComment).toContain('/* theme */');
    expect(afterComment).toContain('.a { color: red; }');
    expect(afterComment).not.toContain('@import');

    writeFileSync(join(dir, 'charset-entry.css'), '@charset "UTF-8"; @import "./a.css"; @import "./b.css";\n');
    const afterCharset = readStylesheetWithImports(join(dir, 'charset-entry.css'));
    expect(afterCharset).toContain('.a { color: red; }');
    expect(afterCharset).toContain('.b { color: blue; }');
    expect(afterCharset.indexOf('.a { color: red; }')).toBeLessThan(afterCharset.indexOf('.b { color: blue; }'));
    expect(afterCharset).not.toContain('@import');

    writeFileSync(join(dir, 'nested-charset.css'), '@charset "UTF-8"; @import "./a.css";\n');
    writeFileSync(join(dir, 'root-charset.css'), '@charset "UTF-8";\n@import "./nested-charset.css";\n');
    const rootCharset = readStylesheetWithImports(join(dir, 'root-charset.css'));
    expect(rootCharset.startsWith('@charset "UTF-8";')).toBe(true);
    expect(rootCharset.match(/@charset/g)).toHaveLength(1);
    expect(rootCharset).toContain('.a { color: red; }');
    expect(rootCharset).not.toContain('@import');
  });

  it('throws on same-line missing or circular @import after comments or @charset', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'missing-comment.css'), '/* note */ @import "./nope.css";\n');
    expect(() => readStylesheetWithImports(join(dir, 'missing-comment.css'))).toThrow(/nope\.css/);

    writeFileSync(join(dir, 'missing-charset.css'), '@charset "UTF-8"; @import "./nope2.css";\n');
    expect(() => readStylesheetWithImports(join(dir, 'missing-charset.css'))).toThrow(/nope2\.css/);

    writeFileSync(join(dir, 'circ-a.css'), '/* loop */ @import "./circ-b.css";\n');
    writeFileSync(join(dir, 'circ-b.css'), '@charset "UTF-8"; @import "./circ-a.css";\n');
    expect(() => readStylesheetWithImports(join(dir, 'circ-a.css'))).toThrow(/Circular CSS @import/);
  });

  it('does not expand @import text inside rule bodies', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, 'rule.css'), '.x { --fake: "@import \'./nope.css\';"; }\n');
    const resolved = readStylesheetWithImports(join(dir, 'rule.css'));
    expect(resolved).toContain('--fake: "@import \'./nope.css\';";');
  });
});
