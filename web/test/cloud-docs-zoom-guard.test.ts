import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  installCloudDocsZoomGuard,
  installIframeZoomGuard,
  isBrowserZoomKeyEvent,
} from '../src/cloud-docs-zoom-guard.js';

describe('cloud-docs-zoom-guard', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  describe('isBrowserZoomKeyEvent', () => {
    it('matches browser zoom key combinations with ctrlKey or metaKey (without altKey)', () => {
      const positives: Array<Partial<KeyboardEventInit>> = [
        { key: '+', ctrlKey: true },
        { key: '=', ctrlKey: true },
        { key: '-', ctrlKey: true },
        { key: '_', ctrlKey: true },
        { key: '0', ctrlKey: true },
        { key: '+', metaKey: true },
        { key: '-', metaKey: true },
        { key: '0', metaKey: true },
        { key: 'Add', code: 'NumpadAdd', ctrlKey: true },
        { key: 'Subtract', code: 'NumpadSubtract', metaKey: true },
        { key: '0', code: 'Numpad0', ctrlKey: true },
        { key: 'Unidentified', code: 'Equal', ctrlKey: true },
        { key: 'Unidentified', code: 'Minus', metaKey: true },
        { key: 'Unidentified', code: 'Digit0', ctrlKey: true },
      ];
      for (const init of positives) {
        expect(isBrowserZoomKeyEvent(new KeyboardEvent('keydown', init))).toBe(true);
      }

      const negatives: Array<Partial<KeyboardEventInit>> = [
        { key: '+', ctrlKey: false, metaKey: false },
        { key: '=', ctrlKey: true, altKey: true },
        { key: '-', metaKey: true, altKey: true },
        { key: 's', ctrlKey: true },
        { key: 'c', metaKey: true },
        { key: 'a', code: 'KeyA', ctrlKey: true },
        { key: '0' },
      ];
      for (const init of negatives) {
        expect(isBrowserZoomKeyEvent(new KeyboardEvent('keydown', init))).toBe(false);
      }
    });
  });

  describe('installCloudDocsZoomGuard', () => {
    it('prevents default and stops propagation for zoom gestures and shortcuts while letting normal scroll and shortcuts pass', () => {
      const outer = document.createElement('div');
      const panel = document.createElement('div');
      const inner = document.createElement('div');
      panel.appendChild(inner);
      outer.appendChild(panel);
      document.body.appendChild(outer);

      const outerWheel = vi.fn();
      const outerLegacyScroll = vi.fn();
      const outerGesture = vi.fn();
      const outerKeyDown = vi.fn();
      outer.addEventListener('wheel', outerWheel);
      outer.addEventListener('DOMMouseScroll', outerLegacyScroll);
      outer.addEventListener('MozMousePixelScroll', outerLegacyScroll);
      outer.addEventListener('gesturestart', outerGesture);
      outer.addEventListener('gesturechange', outerGesture);
      outer.addEventListener('keydown', outerKeyDown);

      const cleanup = installCloudDocsZoomGuard(panel);

      // Ctrl+wheel & Meta+wheel (including pinch-to-zoom)
      for (const mods of [{ ctrlKey: true }, { metaKey: true }]) {
        const wheelEv = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120, ...mods });
        inner.dispatchEvent(wheelEv);
        expect(wheelEv.defaultPrevented).toBe(true);
      }
      expect(outerWheel).not.toHaveBeenCalled();

      // Firefox legacy scroll events with ctrlKey/metaKey
      for (const type of ['DOMMouseScroll', 'MozMousePixelScroll']) {
        const legacyEv = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(legacyEv, 'ctrlKey', { value: true });
        inner.dispatchEvent(legacyEv);
        expect(legacyEv.defaultPrevented).toBe(true);
      }
      expect(outerLegacyScroll).not.toHaveBeenCalled();

      // Safari gesture events
      for (const type of ['gesturestart', 'gesturechange']) {
        const gEv = new Event(type, { bubbles: true, cancelable: true });
        inner.dispatchEvent(gEv);
        expect(gEv.defaultPrevented).toBe(true);
      }
      expect(outerGesture).not.toHaveBeenCalled();

      // Zoom keyboard shortcuts
      const zoomKeyEv = new KeyboardEvent('keydown', { key: '=', code: 'Equal', ctrlKey: true, bubbles: true, cancelable: true });
      inner.dispatchEvent(zoomKeyEv);
      expect(zoomKeyEv.defaultPrevented).toBe(true);
      expect(outerKeyDown).not.toHaveBeenCalled();

      // Normal plain wheel scroll passes through untouched
      const normalWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 });
      inner.dispatchEvent(normalWheel);
      expect(normalWheel.defaultPrevented).toBe(false);
      expect(outerWheel).toHaveBeenCalledTimes(1);

      // Normal shortcut (Ctrl+S) and plain keys pass through untouched
      const saveKey = new KeyboardEvent('keydown', { key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true });
      inner.dispatchEvent(saveKey);
      expect(saveKey.defaultPrevented).toBe(false);
      expect(outerKeyDown).toHaveBeenCalledTimes(1);

      // Cleanup removes guard
      cleanup();
      const postCleanupWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -50 });
      inner.dispatchEvent(postCleanupWheel);
      expect(postCleanupWheel.defaultPrevented).toBe(false);
      expect(outerWheel).toHaveBeenCalledTimes(2);
    });

    it('is safe when given null', () => {
      const cleanup = installCloudDocsZoomGuard(null);
      expect(() => cleanup()).not.toThrow();
    });
  });

  describe('installIframeZoomGuard', () => {
    function createSameOriginIframeWithContent(parent: HTMLElement): {
      iframe: HTMLIFrameElement;
      doc: Document;
      win: Window;
    } {
      const iframe = document.createElement('iframe');
      parent.appendChild(iframe);
      const doc = iframe.contentDocument!;
      const win = iframe.contentWindow!;
      doc.open();
      doc.write('<!doctype html><html><body><canvas id="oo-canvas"></canvas></body></html>');
      doc.close();
      return { iframe, doc, win };
    }

    it('attaches bubble-phase zoom guards inside same-origin dynamic and nested iframes without preempting inner handlers', async () => {
      const host = document.createElement('div');
      document.body.appendChild(host);

      const cleanup = installIframeZoomGuard(host);

      // Dynamically append same-origin iframe after guard is installed
      const { iframe, doc } = createSameOriginIframeWithContent(host);
      // Allow MutationObserver microtask to process
      await new Promise((r) => setTimeout(r, 0));

      const canvas = doc.getElementById('oo-canvas') as HTMLElement;
      let seenDefaultPreventedInsideCanvas: boolean | null = null;
      canvas.addEventListener('wheel', (e) => {
        seenDefaultPreventedInsideCanvas = e.defaultPrevented;
      });

      const zoomWheel = new doc.defaultView!.WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -120,
      });
      canvas.dispatchEvent(zoomWheel);

      // Inner ONLYOFFICE canvas listener MUST see defaultPrevented === false first,
      // while the guard's bubble-phase window listener still cancels browser-level zoom!
      expect(seenDefaultPreventedInsideCanvas).toBe(false);
      expect(zoomWheel.defaultPrevented).toBe(true);

      // Plain wheel inside iframe is NOT prevented
      const plainWheel = new doc.defaultView!.WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        deltaY: 80,
      });
      canvas.dispatchEvent(plainWheel);
      expect(plainWheel.defaultPrevented).toBe(false);

      // Zoom keydown inside iframe IS prevented after bubbling
      const zoomKey = new doc.defaultView!.KeyboardEvent('keydown', {
        key: '-',
        code: 'Minus',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      canvas.dispatchEvent(zoomKey);
      expect(zoomKey.defaultPrevented).toBe(true);

      // Nested child iframe inside outer iframe document is also guarded
      const nestedIframe = doc.createElement('iframe');
      doc.body.appendChild(nestedIframe);
      const nestedDoc = nestedIframe.contentDocument!;
      nestedDoc.open();
      nestedDoc.write('<!doctype html><html><body><div id="nested-stage"></div></body></html>');
      nestedDoc.close();
      await new Promise((r) => setTimeout(r, 0));

      const nestedStage = nestedDoc.getElementById('nested-stage')!;
      const nestedWheel = new nestedDoc.defaultView!.WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -100,
      });
      nestedStage.dispatchEvent(nestedWheel);
      expect(nestedWheel.defaultPrevented).toBe(true);

      // Reloading the iframe re-binds listeners cleanly
      doc.open();
      doc.write('<!doctype html><html><body><div id="reloaded"></div></body></html>');
      doc.close();
      iframe.dispatchEvent(new Event('load'));

      const reloadedEl = iframe.contentDocument!.getElementById('reloaded')!;
      const reloadedLegacy = new Event('DOMMouseScroll', { bubbles: true, cancelable: true });
      Object.defineProperty(reloadedLegacy, 'ctrlKey', { value: true });
      reloadedEl.dispatchEvent(reloadedLegacy);
      expect(reloadedLegacy.defaultPrevented).toBe(true);

      cleanup();
      const postCleanup = new iframe.contentWindow!.WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -50,
      });
      reloadedEl.dispatchEvent(postCleanup);
      expect(postCleanup.defaultPrevented).toBe(false);
    });

    it('fails soft on cross-origin iframes without throwing or breaking same-origin siblings', async () => {
      const host = document.createElement('div');
      document.body.appendChild(host);

      const xOriginIframe = document.createElement('iframe');
      Object.defineProperty(xOriginIframe, 'contentDocument', {
        configurable: true,
        get() {
          throw new DOMException('Blocked a frame with origin', 'SecurityError');
        },
      });
      Object.defineProperty(xOriginIframe, 'contentWindow', {
        configurable: true,
        get() {
          throw new DOMException('Blocked a frame with origin', 'SecurityError');
        },
      });
      host.appendChild(xOriginIframe);

      const sameOrigin = createSameOriginIframeWithContent(host);

      let cleanup: (() => void) | null = null;
      expect(() => {
        cleanup = installIframeZoomGuard(host);
      }).not.toThrow();

      await new Promise((r) => setTimeout(r, 0));
      const ev = new sameOrigin.win.WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -120,
      });
      sameOrigin.doc.body.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);

      cleanup?.();
    });

    it('survives same-origin -> cross-origin -> same-origin load transitions without throwing SecurityError during cleanup and isolates single-frame cleanup failures', async () => {
      const host = document.createElement('div');
      document.body.appendChild(host);

      const sibling = createSameOriginIframeWithContent(host);
      const navIframe = document.createElement('iframe');
      host.appendChild(navIframe);

      const initialDoc = navIframe.contentDocument!;
      initialDoc.open();
      initialDoc.write('<!doctype html><html><body><canvas id="c1"></canvas></body></html>');
      initialDoc.close();

      // Poison sibling's removeEventListener during cleanup to prove single-frame cleanup errors
      // are isolated and never prevent other iframes from cleaning up cleanly.
      const origSiblingRemove = sibling.doc.removeEventListener.bind(sibling.doc);
      let poisonSibling = false;
      vi.spyOn(sibling.doc, 'removeEventListener').mockImplementation((...args) => {
        if (poisonSibling) {
          throw new DOMException('Blocked a frame with origin', 'SecurityError');
        }
        return origSiblingRemove(...args);
      });

      const cleanup = installIframeZoomGuard(host);

      // Same-origin initial document intercepts Ctrl+wheel
      const ev1 = new initialDoc.defaultView!.WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -120,
      });
      initialDoc.getElementById('c1')!.dispatchEvent(ev1);
      expect(ev1.defaultPrevented).toBe(true);

      // Transition 1: iframe navigates to cross-origin (contentDocument throws SecurityError)
      let crossOrigin = true;
      const origDocDescriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentDocument')!;
      Object.defineProperty(navIframe, 'contentDocument', {
        configurable: true,
        get() {
          if (crossOrigin) {
            throw new DOMException('Blocked a frame with origin', 'SecurityError');
          }
          return origDocDescriptor.get!.call(this);
        },
      });

      expect(() => {
        navIframe.dispatchEvent(new Event('load'));
      }).not.toThrow();

      // Sibling same-origin frame must remain guarded despite navIframe transition
      const siblingEv = new sibling.win.WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -120,
      });
      sibling.doc.body.dispatchEvent(siblingEv);
      expect(siblingEv.defaultPrevented).toBe(true);

      // Transition 2: iframe navigates back to same-origin and loads a new Document
      crossOrigin = false;
      const doc2 = navIframe.contentDocument!;
      doc2.open();
      doc2.write('<!doctype html><html><body><canvas id="c2"></canvas></body></html>');
      doc2.close();
      expect(() => {
        navIframe.dispatchEvent(new Event('load'));
      }).not.toThrow();

      const ev2 = new doc2.defaultView!.WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -120,
      });
      doc2.getElementById('c2')!.dispatchEvent(ev2);
      expect(ev2.defaultPrevented).toBe(true);

      // Unmount cleanup also does not throw even when sibling cleanup fails with SecurityError,
      // and navIframe's listeners are still cleanly removed.
      poisonSibling = true;
      expect(() => cleanup()).not.toThrow();
      const postCleanup = new doc2.defaultView!.WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -120,
      });
      doc2.getElementById('c2')!.dispatchEvent(postCleanup);
      expect(postCleanup.defaultPrevented).toBe(false);
    });
  });
});
