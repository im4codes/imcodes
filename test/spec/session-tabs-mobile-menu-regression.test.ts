import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSource } from '../helpers/read-source.js';
import { readStylesheetWithImports } from '../../web/test/helpers/read-css.js';

const ROOT = resolve(__dirname, '..', '..');

function read(rel: string): string {
  return readSource(resolve(ROOT, rel));
}

describe('SessionTabs mobile context menu regression', () => {
  it('keeps desktop right-click and adds touch long-press access to the tab menu', () => {
    const source = read('web/src/components/SessionTabs.tsx');

    expect(source).toContain('TAB_LONG_PRESS_MS');
    expect(source).toContain('TAB_LONG_PRESS_MOVE_CANCEL_PX');
    expect(source).toContain('sharedSuppressClick');
    expect(source).toContain('setSharedSuppressClick');
    expect(source).toContain('shouldSuppressCompatMouseEvent');
    expect(source).toContain('suppressNextSyntheticClick');
    expect(source).toContain('openCtxAt');
    expect(source).toContain('onTabPointerDown');
    expect(source).toContain('onPointerDown={(e) => onTabPointerDown(e as PointerEvent, item)}');
    expect(source).toContain('onPointerMove={(e) => onTabPointerMove(e as PointerEvent)}');
    expect(source).toContain('onPointerCancel={(e) => onTabPointerCancel(e as PointerEvent)}');
    expect(source).toContain('onPointerLeave={(e) => onTabPointerLeave(e as PointerEvent)}');
    expect(source).toMatch(
      /const onTabPointerLeave\s*=\s*useCallback\([\s\S]*?if\s*\(pointerDragRef\.current\?\.pointerId\s*===\s*e\.pointerId\)\s*return;[\s\S]*?onTabPointerCancel\(e\)/,
    );
    expect(source).toContain('onContextMenu={(e) => openCtx(e, item)}');
    expect(source).toContain('togglePin(ctxSession.name)');
  });

  it('prevents the mobile long-press menu from being swallowed by native callouts', () => {
    const css = readStylesheetWithImports(resolve(ROOT, 'web/src/styles.css'));

    expect(css).toMatch(/@media \(pointer: coarse\)\s*\{\s*\.tab\s*\{[^}]*-webkit-touch-callout:\s*none/);
    expect(css).toMatch(/@media \(pointer: coarse\)\s*\{\s*\.tab\s*\{[^}]*touch-action:\s*pan-x/);
  });
});
