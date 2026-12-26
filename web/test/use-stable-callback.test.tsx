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
  });
});
