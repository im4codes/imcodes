/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { render } from '@testing-library/preact';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { useStableCallback } from '../src/hooks/useStableCallback.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(TEST_DIR, '..');

function findNonEmptyUseCallbacks(sourceText: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const isUseCallback =
        (ts.isIdentifier(expr) && expr.text === 'useCallback') ||
        (ts.isPropertyAccessExpression(expr) && expr.name.text === 'useCallback');
      if (isUseCallback) {
        const deps = node.arguments[1];
        const isEmptyArray = Boolean(deps && ts.isArrayLiteralExpression(deps) && deps.elements.length === 0);
        if (!isEmptyArray) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          const label = ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)
            ? node.parent.name.text
            : `<line:${line}>`;
          found.push(label);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe('useStableCallback closure-chain leak guard', () => {
  it('keeps callback identity strictly constant across renders while dispatching to the latest closure and handling undefined', () => {
    const captured: Array<(x: number) => number | undefined> = [];
    const optionalCaptured: Array<(x: number) => number | undefined> = [];

    function Harness({ factor, optional }: { factor: number; optional: boolean }) {
      const fn = useStableCallback((x: number) => x * factor);
      const opt = useStableCallback(optional ? (x: number) => x + factor : undefined);
      captured.push(fn);
      optionalCaptured.push(opt);
      return null;
    }

    const { rerender } = render(<Harness factor={2} optional={false} />);
    expect(captured[0]!(5)).toBe(10);
    expect(optionalCaptured[0]!(5)).toBeUndefined();

    for (let i = 3; i <= 50; i += 1) {
      rerender(<Harness factor={i} optional={i % 2 === 0} />);
      const idx = captured.length - 1;
      expect(captured[idx]).toBe(captured[0]);
      expect(optionalCaptured[idx]).toBe(optionalCaptured[0]);
      expect(captured[0]!(5)).toBe(5 * i);
      expect(optionalCaptured[0]!(5)).toBe(i % 2 === 0 ? 5 + i : undefined);
    }
  });

  it('creates wrapper at module scope and avoids inline closure chains in App PC voice resolvers', () => {
    const hookSrc = readFileSync(resolve(WEB_DIR, 'src/hooks/useStableCallback.ts'), 'utf8');
    expect(hookSrc).toMatch(/function\s+makeStableInvoker\b/);
    const exportIdx = hookSrc.indexOf('export function useStableCallback');
    const implIdx = hookSrc.lastIndexOf('export function useStableCallback');
    const hookBody = hookSrc.slice(implIdx >= 0 ? implIdx : exportIdx);
    const bodyStart = hookBody.indexOf('{');
    expect(bodyStart).toBeGreaterThan(-1);
    const implBody = hookBody.slice(bodyStart);
    expect(implBody).not.toMatch(/\buseCallback\s*\(/);
    expect(implBody).not.toMatch(/=>/);

    const appSrc = readFileSync(resolve(WEB_DIR, 'src/app.tsx'), 'utf8');
    expect(appSrc).toMatch(/function\s+makePcVoiceTargetResolver\b/);
    expect(appSrc).toMatch(/function\s+makePcStatusPayloadResolver\b/);
    expect(appSrc).not.toContain('pcVoiceResolveRef.current = () => resolveGlobalVoiceActiveTarget(sharedPcVoiceTargetParams)');
    expect(appSrc).not.toContain('const sharedPcVoiceTargetParams =');

    // No non-empty useCallback (including generic/property-access/inline forms) may remain in app.tsx.
    expect(findNonEmptyUseCallbacks(
      `const openLocalWebPreviewFromChat = useCallback<ChatLocalWebPreviewOpenHandler>(() => {}, [selectedServerId]);`,
      'counterexample.tsx',
    )).toEqual(['openLocalWebPreviewFromChat']);
    expect(findNonEmptyUseCallbacks(
      `const ok = React.useCallback<() => void>(() => {}, []);`,
      'empty.tsx',
    )).toEqual([]);
    expect(findNonEmptyUseCallbacks(
      `const missingDeps = React.useCallback<() => void>(() => {});`,
      'missing-deps.tsx',
    )).toEqual(['missingDeps']);
    expect(findNonEmptyUseCallbacks(appSrc, 'app.tsx')).toEqual([]);
  });

  it('breaks alternating two-dependency callback chains (pinPanel / selectAggregateTab analogue) while keeping latest values', () => {
    let latestServer = '';
    let latestLang = '';
    const savedA: Array<() => string> = [];
    const savedB: Array<() => string> = [];

    function AlternatingHarness({ serverId, lang, tick }: { serverId: string; lang: string; tick: number }) {
      const payload = new Array<number>(1024).fill(tick);
      const pinLike = useStableCallback(() => `${serverId}:${payload[0]}`);
      const aggLike = useStableCallback(() => `${lang}:${payload[0]}`);
      // Both callbacks share the same render scope; persisting references across alternating renders must stay flat.
      savedA.push(pinLike);
      savedB.push(aggLike);
      latestServer = pinLike();
      latestLang = aggLike();
      return null;
    }

    const { rerender } = render(<AlternatingHarness serverId="srv-0" lang="en" tick={0} />);
    for (let i = 1; i <= 20; i += 1) {
      const serverId = `srv-${Math.floor(i / 2)}`;
      const lang = i % 2 === 0 ? 'en' : 'zh-CN';
      rerender(<AlternatingHarness serverId={serverId} lang={lang} tick={i} />);
      expect(savedA[i]).toBe(savedA[0]);
      expect(savedB[i]).toBe(savedB[0]);
      expect(latestServer).toBe(`${serverId}:${i}`);
      expect(latestLang).toBe(`${lang}:${i}`);
      expect(savedA[0]!()).toBe(`${serverId}:${i}`);
      expect(savedB[0]!()).toBe(`${lang}:${i}`);
    }
  });
});
