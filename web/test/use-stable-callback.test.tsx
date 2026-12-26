/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { render } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { useStableCallback } from '../src/hooks/useStableCallback.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(TEST_DIR, '..');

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

    // No non-empty useCallback may remain in app.tsx (prevents alternating Env_k -> Env_{k-1} chains).
    const remainingNonEmpty: string[] = [];
    const cbRe = /const\s+(\w+)\s*=\s*useCallback\(/g;
    let match: RegExpExecArray | null;
    while ((match = cbRe.exec(appSrc)) !== null) {
      const open = match.index + match[0].length - 1;
      let d = 0;
      let end = open;
      let quote: string | null = null;
      for (let k = open; k < appSrc.length; k += 1) {
        const ch = appSrc[k]!;
        if (quote) {
          if (ch === '\\') { k += 1; continue; }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
        if (ch === '/' && appSrc[k + 1] === '/') { while (k < appSrc.length && appSrc[k] !== '\n') k += 1; continue; }
        if (ch === '/' && appSrc[k + 1] === '*') { const e = appSrc.indexOf('*/', k + 2); k = e === -1 ? appSrc.length : e + 1; continue; }
        if (ch === '(') d += 1;
        else if (ch === ')') { d -= 1; if (d === 0) { end = k; break; } }
      }
      const chunk = appSrc.slice(open, end + 1);
      // Extract the actual last top-level argument (the dependency array).
      let cd = 0;
      let bd = 0;
      let sd = 0;
      let cQuote: string | null = null;
      const commas: number[] = [];
      for (let k = 1; k < chunk.length - 1; k += 1) {
        const ch = chunk[k]!;
        if (cQuote) {
          if (ch === '\\') { k += 1; continue; }
          if (ch === cQuote) cQuote = null;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') { cQuote = ch; continue; }
        if (ch === '/' && chunk[k + 1] === '/') { while (k < chunk.length && chunk[k] !== '\n') k += 1; continue; }
        if (ch === '/' && chunk[k + 1] === '*') { const e = chunk.indexOf('*/', k + 2); k = e === -1 ? chunk.length : e + 1; continue; }
        if (ch === '(') cd += 1;
        else if (ch === ')') cd -= 1;
        else if (ch === '{') bd += 1;
        else if (ch === '}') bd -= 1;
        else if (ch === '[') sd += 1;
        else if (ch === ']') sd -= 1;
        else if (ch === ',' && cd === 0 && bd === 0 && sd === 0) commas.push(k);
      }
      if (commas.length > 0) {
        const rawDeps = chunk.slice(commas[commas.length - 1]! + 1, -1).trim();
        if (rawDeps.startsWith('[') && rawDeps.endsWith(']') && rawDeps.slice(1, -1).replace(/\s+/g, '').length > 0) {
          remainingNonEmpty.push(match[1]!);
        }
      }
    }
    expect(remainingNonEmpty).toEqual([]);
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
