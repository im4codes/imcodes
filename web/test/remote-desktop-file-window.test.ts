import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readStylesheetWithImports } from './helpers/read-css.js';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import en from '../src/i18n/locales/en.json';
import es from '../src/i18n/locales/es.json';
import ja from '../src/i18n/locales/ja.json';
import ko from '../src/i18n/locales/ko.json';
import ru from '../src/i18n/locales/ru.json';
import zhCN from '../src/i18n/locales/zh-CN.json';
import zhTW from '../src/i18n/locales/zh-TW.json';
import {
  FILE_TRANSFER_DIRECTORY_PATH,
  isFileTransferWellKnownDirectoryPath,
} from '../../shared/transport/file-transfer.js';
import {
  isPointOverRemoteDesktopOverlay,
  REMOTE_DESKTOP_MENUBAR_RESTORE_CLASS,
  REMOTE_DESKTOP_OVERLAY_CLASS,
  REMOTE_DESKTOP_POINTER_OVERLAY_CLASS,
} from '../src/remote-desktop-pointer-overlay.js';

const read = (relative: string) => readFileSync(
  fileURLToPath(new URL(relative, import.meta.url)),
  'utf8',
);

const styles = readStylesheetWithImports(resolve(import.meta.dirname, '../src/styles.css'));
const fileBrowser = read('../src/components/FileBrowser.tsx');
const remoteDesktop = read('../src/components/RemoteDesktopPanel.tsx');

/** The body of the first rule with this exact selector, at line start. */
function ruleBody(selector: string): string {
  const index = styles.indexOf(`\n${selector} {`);
  expect(index, `no rule for ${selector}`).toBeGreaterThan(-1);
  const start = styles.indexOf('{', index);
  const end = styles.indexOf('}', start);
  return styles.slice(start + 1, end);
}

describe('remote desktop control notices stay non-blocking', () => {
  it('keeps the notice in an auto row and the stage as the only 1fr row', () => {
    const panel = ruleBody('.remote-desktop-panel');
    expect(panel).toMatch(/grid-template-rows:\s*auto\s+auto\s+minmax\(0,\s*1fr\)\s+auto\s+auto/);
    expect(panel).not.toMatch(/grid-template-rows:\s*auto\s+minmax\(0,\s*1fr\)/);
    expect(ruleBody('.remote-desktop-control-notice')).toMatch(/grid-row:\s*2/);
    expect(ruleBody('.remote-desktop-stage')).toMatch(/grid-row:\s*3/);
    expect(ruleBody('.remote-desktop-mobile-keyboard')).toMatch(/grid-row:\s*4/);
    expect(styles).toContain('.remote-desktop-footer {\n  grid-row: 5;');
    expect(remoteDesktop).toContain('class="remote-desktop-control-notice"');
    expect(remoteDesktop).toContain('class={`remote-desktop-stage is-${viewScale}');
  });

  it('suppresses quality_unavailable banner while keeping other control rejection notices and auto-dismiss', () => {
    expect(remoteDesktop).toContain('REMOTE_DESKTOP_CONTROL_REJECTION.QUALITY_UNAVAILABLE');
    expect(remoteDesktop).toContain("remote_desktop.control_rejected.${rejection.reason}");
    expect(remoteDesktop).toMatch(/setTimeout\(\(\) => \{[\s\S]*?setControlNotice\(\(current\)/);
  });
});

describe('the file drawer scrolls instead of clipping', () => {
  /**
   * The reported bug: the directory tree would not scroll, and once it grew
   * tall the transfer list vanished. Both came from ONE cause -- the drawer's
   * grid rows were implicitly `auto`, so nothing bounded the explorer, and
   * `overflow-y: auto` deeper down had no bounded ancestor to scroll against.
   *
   * jsdom has no layout engine, so this pins the CSS contract that makes the
   * scroll possible rather than the pixels. Every assertion below is a link in
   * the chain from the drawer down to `.fb-tree`; break any one and the tree
   * grows unbounded again.
   */
  it('bounds the explorer row so inner overflow can scroll', () => {
    const drawer = ruleBody('.remote-desktop-file-drawer');
    expect(drawer).toMatch(/grid-template-rows:\s*auto\s+minmax\(0,\s*1fr\)\s+auto/);
  });

  it('lets every ancestor of the tree shrink below its content', () => {
    // `min-height: 0` is the part everyone forgets: a grid/flex item defaults
    // to `min-height: auto`, which refuses to shrink and silently defeats the
    // 1fr above it.
    expect(ruleBody('.remote-desktop-file-drawer')).toMatch(/min-height:\s*0/);
    expect(ruleBody('.remote-desktop-file-explorer')).toMatch(/min-height:\s*0/);
    expect(ruleBody('.remote-desktop-file-pane')).toMatch(/min-height:\s*0/);
    expect(ruleBody('.remote-desktop-remote-browser')).toMatch(/min-height:\s*0/);
  });

  it('does not reintroduce a fixed floor on the explorer', () => {
    // A `min-height: 360px` here is equivalent to an auto row: the row can no
    // longer shrink, so the 1fr stops meaning anything.
    expect(ruleBody('.remote-desktop-file-explorer')).not.toMatch(/min-height:\s*\d+px/);
    expect(ruleBody('.remote-desktop-file-pane')).not.toMatch(/min-height:\s*\d+px/);
  });

  it('keeps exactly one rule for the transfer list', () => {
    // There used to be two identical selectors with different max-heights;
    // whichever came last silently won.
    const occurrences = styles.split('.remote-desktop-file-drawer .remote-desktop-transfer-list {').length - 1;
    expect(occurrences).toBe(1);
  });
});

describe('the file drawer covers the whole remote desktop panel', () => {
  /**
   * It was briefly a draggable, resizable FloatingPanel. That fought the
   * desktop for pointer input along its edges -- hovering them lit the desktop
   * window's own resize handles and drove the remote cursor -- and it could not
   * be moved anyway once it was large enough to be useful, because the clamp
   * confines a window to `workspace - size`. Covering everything removes the
   * edges, the geometry and the contest in one move.
   */
  it('is positioned over the panel rather than owning a window geometry', () => {
    const drawer = ruleBody('.remote-desktop-file-drawer');
    expect(drawer).toMatch(/position:\s*absolute/);
    expect(drawer).toMatch(/inset:\s*0/);
  });

  it('carries the overlay class the pointer guard hit-tests for', () => {
    // The guard matches `.closest('.<class>')`, so the class must be on the
    // covering element itself now that no panel wrapper supplies it.
    expect(remoteDesktop).toContain('remote-desktop-file-drawer ${REMOTE_DESKTOP_OVERLAY_CLASS}');
  });

  it('no longer wraps the drawer in a floating window', () => {
    // A leftover wrapper would reintroduce both the edges and the clamp.
    expect(remoteDesktop).not.toContain('remote-desktop-file-window');
    expect(remoteDesktop).not.toMatch(/dragHandleSelector=("|\{')\.remote-desktop-file-drawer-head/);
    expect(styles).not.toContain('.remote-desktop-file-window');
  });

  it('stays inside the remote desktop panel so fullscreen still paints it', () => {
    // `.remote-desktop-panel:fullscreen` exists; only the fullscreen element's
    // subtree is rendered, so a portal to <body> would make it vanish exactly
    // when the user most wants it.
    expect(styles).toContain('.remote-desktop-panel:fullscreen');
    const drawerAt = remoteDesktop.indexOf('REMOTE_DESKTOP_OVERLAY_CLASS}`}');
    const bodyReturn = remoteDesktop.indexOf('if (embedded) return panelBody;');
    expect(drawerAt).toBeGreaterThan(-1);
    expect(drawerAt, 'must be rendered within panelBody').toBeLessThan(bodyReturn);
  });
});

describe('quick access targets the daemon-resolved sentinels', () => {
  it('navigates to sentinels, never to a guessed path', () => {
    // Only the daemon can know where these are; a literal '~/Downloads' here
    // would be wrong on a relocated Windows folder and on a localized Linux
    // desktop alike.
    for (const sentinel of ['HOME', 'DESKTOP', 'DOWNLOADS', 'DOCUMENTS'] as const) {
      expect(fileBrowser).toContain(`FILE_TRANSFER_DIRECTORY_PATH.${sentinel}`);
    }
    expect(fileBrowser).not.toMatch(/'~\/(Desktop|Downloads|Documents)'/);
  });

  it('is opt-in, so browsers pointed at anything else are unchanged', () => {
    expect(fileBrowser).toMatch(/quickAccess = false/);
    expect(fileBrowser).toMatch(/\{quickAccess && \(/);
  });

  it('is enabled for the remote machine browser', () => {
    expect(remoteDesktop).toMatch(/\n\s+quickAccess\n/);
  });

  it('imports the drives sentinel instead of redeclaring it', () => {
    // This literal used to be defined twice, in shared and again here.
    expect(fileBrowser).toContain('FILE_TRANSFER_DIRECTORY_PATH.WINDOWS_DRIVES');
    expect(fileBrowser).not.toMatch(/=\s*':drives:'/);
  });

  it('exposes distinct sentinel values', () => {
    const values = [
      FILE_TRANSFER_DIRECTORY_PATH.HOME,
      FILE_TRANSFER_DIRECTORY_PATH.DESKTOP,
      FILE_TRANSFER_DIRECTORY_PATH.DOWNLOADS,
      FILE_TRANSFER_DIRECTORY_PATH.DOCUMENTS,
      FILE_TRANSFER_DIRECTORY_PATH.WINDOWS_DRIVES,
    ];
    expect(new Set(values).size).toBe(values.length);
  });
});

describe('a sentinel is never accepted as a send destination', () => {
  it('treats every unresolved sentinel as "no destination yet"', () => {
    // navigateTo() publishes the sentinel immediately and only the daemon's
    // resolvedPath replaces it, so there is a window where ':downloads:' is
    // the "current path". Sending into that would target a literal directory
    // named ':downloads:'.
    const handler = remoteDesktop.slice(
      remoteDesktop.indexOf('const handleRemotePathChange'),
      remoteDesktop.indexOf('const handleRemoteSelectionChange'),
    );
    expect(handler).toContain('isFileTransferWellKnownDirectoryPath(path)');
    expect(handler).toMatch(/setDestinationDirectory\(isUnresolved \? '' : path\)/);
  });

  it('guards every sentinel, not just the drives one', () => {
    // The guard must be the shared predicate rather than a hand-written list
    // that a future sentinel would silently fall through.
    expect(remoteDesktop).toContain('isFileTransferWellKnownDirectoryPath');
    for (const sentinel of ['HOME', 'DESKTOP', 'DOWNLOADS', 'DOCUMENTS'] as const) {
      expect(
        isFileTransferWellKnownDirectoryPath(FILE_TRANSFER_DIRECTORY_PATH[sentinel]),
        `${sentinel} must be covered by the shared guard`,
      ).toBe(true);
    }
    // Real paths must obviously not be swallowed by it.
    expect(isFileTransferWellKnownDirectoryPath('C:\\Users\\dev\\Downloads')).toBe(false);
    expect(isFileTransferWellKnownDirectoryPath('/home/ai/Downloads')).toBe(false);
  });
});

describe('the file window does not leak pointer input into the desktop', () => {
  /**
   * Reported: dragging or resizing the file window made the remote screen
   * flicker and the drag "kept breaking". The desktop forwards pointer moves
   * from a WINDOW-level capture listener, deciding purely by coordinates --
   * see the comment at that listener, which deliberately ignores
   * `event.target` because pointer capture retargets it. Once the file window
   * became draggable, every drag was also driving the remote cursor.
   */
  it('treats a point over the file window or menubar restore button as not on the desktop', () => {
    const overlay = { closest: (sel: string) => (sel === `.${REMOTE_DESKTOP_OVERLAY_CLASS}` ? {} : null) };
    expect(isPointOverRemoteDesktopOverlay(10, 10, () => overlay as unknown as Element)).toBe(true);
    const restoreBtn = { closest: (sel: string) => (sel === `.${REMOTE_DESKTOP_MENUBAR_RESTORE_CLASS}` ? {} : null) };
    expect(isPointOverRemoteDesktopOverlay(10, 10, () => restoreBtn as unknown as Element)).toBe(true);
  });

  it('lets a point on the bare desktop through', () => {
    const stage = { closest: () => null };
    expect(isPointOverRemoteDesktopOverlay(10, 10, () => stage as unknown as Element)).toBe(false);
    expect(isPointOverRemoteDesktopOverlay(10, 10, () => null)).toBe(false);
    expect(isPointOverRemoteDesktopOverlay(10, 10, () => ({} as unknown as Element))).toBe(false);
  });

  it('returns false safely when document.elementFromPoint is unavailable', () => {
    const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document');
    const prevDocDesc = hadDocument ? Object.getOwnPropertyDescriptor(globalThis, 'document') : undefined;
    if (!hadDocument) {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        writable: true,
        value: { elementFromPoint: undefined },
      });
    }
    const prevFnDesc = Object.getOwnPropertyDescriptor(globalThis.document, 'elementFromPoint');
    Object.defineProperty(globalThis.document, 'elementFromPoint', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    try {
      expect(() => isPointOverRemoteDesktopOverlay(10, 10)).not.toThrow();
      expect(isPointOverRemoteDesktopOverlay(10, 10)).toBe(false);
    } finally {
      if (!hadDocument) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        if (prevDocDesc) Object.defineProperty(globalThis, 'document', prevDocDesc);
        if (prevFnDesc) {
          Object.defineProperty(globalThis.document, 'elementFromPoint', prevFnDesc);
        } else {
          delete (globalThis.document as unknown as Record<string, unknown>).elementFromPoint;
        }
      }
    }
  });

  it('guards the forwarder before it reaches the remote client', () => {
    const forwarder = remoteDesktop.slice(
      remoteDesktop.indexOf('const sendDesktopPointerMove'),
      remoteDesktop.indexOf('const onStagePointerMove'),
    );
    expect(forwarder).toContain('isPointOverRemoteDesktopOverlay(clientX, clientY)');
    // The guard must precede the actual send, not merely exist.
    expect(forwarder.indexOf('isPointOverRemoteDesktopOverlay'))
      .toBeLessThan(forwarder.indexOf('clientRef.current?.pointerMove'));
  });

  it('guards every pointer move over any overlay regardless of file drawer open/minimized state', () => {
    // Hit-testing via document.elementFromPoint naturally returns false when the
    // file drawer is closed or minimized (`filePanelOpen && !fileDrawerMinimized`
    // is already what mounts the drawer), while protecting other floating overlays
    // such as the workspace mini-chat even when the file drawer is closed.
    const forwarder = remoteDesktop.slice(
      remoteDesktop.indexOf('const sendDesktopPointerMove'),
      remoteDesktop.indexOf('const onStagePointerMove'),
    );
    expect(forwarder).not.toContain('filePanelOpen && !fileDrawerMinimized');
    expect(forwarder).toMatch(/\}, \[normalizedClientPoint\]\)/);
    expect(remoteDesktop).toContain('{filePanelOpen && !fileDrawerMinimized && (');
  });

  it('derives the overlay selector from one constant', () => {
    // The class is both applied to the covering element and matched by the hit
    // test; two literals would drift apart silently and the guard would stop
    // firing without any test noticing.
    expect(remoteDesktop).toContain('${REMOTE_DESKTOP_OVERLAY_CLASS}');
    expect(remoteDesktop).not.toContain('"remote-desktop-file-window"');
  });

  it('skips document.elementFromPoint hit-testing when no overlay elements are mounted in the DOM', () => {
    const elementFromPoint = vi.fn(() => null);
    const prevFn = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      writable: true,
      value: elementFromPoint,
    });
    try {
      expect(isPointOverRemoteDesktopOverlay(50, 50)).toBe(false);
      expect(elementFromPoint).not.toHaveBeenCalled();

      const overlay = document.createElement('div');
      overlay.className = REMOTE_DESKTOP_OVERLAY_CLASS;
      document.body.appendChild(overlay);
      elementFromPoint.mockReturnValue(overlay);
      try {
        expect(isPointOverRemoteDesktopOverlay(50, 50)).toBe(true);
        expect(elementFromPoint).toHaveBeenCalledTimes(1);
      } finally {
        overlay.remove();
      }

      // Unified interactive overlay marker covers portal dialogs, menus, and child elements cleanly
      const menuOverlay = document.createElement('div');
      menuOverlay.className = `remote-desktop-resolution-menu ${REMOTE_DESKTOP_POINTER_OVERLAY_CLASS}`;
      const menuItem = document.createElement('button');
      menuOverlay.appendChild(menuItem);
      document.body.appendChild(menuOverlay);
      elementFromPoint.mockClear();
      elementFromPoint.mockReturnValue(menuItem);
      try {
        expect(isPointOverRemoteDesktopOverlay(50, 50)).toBe(true);
        expect(elementFromPoint).toHaveBeenCalledTimes(1);
        elementFromPoint.mockReturnValue(document.body);
        expect(isPointOverRemoteDesktopOverlay(5, 5)).toBe(false);
      } finally {
        menuOverlay.remove();
      }

      // Once removed, zero elementFromPoint calls occur again
      elementFromPoint.mockClear();
      expect(isPointOverRemoteDesktopOverlay(50, 50)).toBe(false);
      expect(elementFromPoint).not.toHaveBeenCalled();
    } finally {
      if (prevFn) Object.defineProperty(document, 'elementFromPoint', prevFn);
      else delete (document as unknown as Record<string, unknown>).elementFromPoint;
    }
  });
});

describe('quick access is translated everywhere', () => {
  const locales = { en, es, ja, ko, ru, 'zh-CN': zhCN, 'zh-TW': zhTW };
  const required = ['quick_access', 'desktop', 'downloads', 'documents', 'home', 'this_pc'] as const;

  for (const [name, bundle] of Object.entries(locales)) {
    it(`${name} has every quick-access label`, () => {
      const fb = (bundle as Record<string, Record<string, string>>).file_browser;
      for (const key of required) {
        expect(fb?.[key], `${name}.file_browser.${key}`).toBeTruthy();
      }
    });
  }

  it('does not leave any locale on the English string', () => {
    // A copy-pasted bundle is worse than a missing key: it looks translated.
    for (const [name, bundle] of Object.entries(locales)) {
      if (name === 'en') continue;
      const fb = (bundle as Record<string, Record<string, string>>).file_browser;
      expect(fb.downloads, `${name} still shows the English label`).not.toBe(en.file_browser.downloads);
    }
  });
});

describe('menu bar hide/show contracts and locales', () => {
  const locales = { en, es, ja, ko, ru, 'zh-CN': zhCN, 'zh-TW': zhTW };

  it('collapses row 1 to 0px when hidden so the stage gets 100% freed vertical height', () => {
    expect(ruleBody('.remote-desktop-panel.is-menubar-hidden')).toMatch(/grid-template-rows:\s*0px\s+auto\s+minmax\(0,\s*1fr\)\s+auto\s+auto/);
    expect(ruleBody('.remote-desktop-toolbar-shell[hidden]')).toMatch(/display:\s*none/);
  });

  it('provides hide_menubar and show_menubar translations across all 7 locales', () => {
    for (const [name, bundle] of Object.entries(locales)) {
      const rd = (bundle as Record<string, Record<string, string>>).remote_desktop;
      expect(rd?.hide_menubar, `${name}.remote_desktop.hide_menubar`).toBeTruthy();
      expect(rd?.show_menubar, `${name}.remote_desktop.show_menubar`).toBeTruthy();
      if (name !== 'en') {
        expect(rd.hide_menubar, `${name}.remote_desktop.hide_menubar`).not.toBe(en.remote_desktop.hide_menubar);
        expect(rd.show_menubar, `${name}.remote_desktop.show_menubar`).not.toBe(en.remote_desktop.show_menubar);
      }
    }
  });
});

describe('mobile file drawer contracts and 7-locale i18n', () => {
  const locales = { en, es, ja, ko, ru, 'zh-CN': zhCN, 'zh-TW': zhTW };
  const requiredMobileKeys = [
    'mobile_choose_upload',
    'mobile_send_count',
    'mobile_download_selected',
    'mobile_transfers_pill',
    'mobile_add_more_files',
    'mobile_close_queue',
  ] as const;

  it('bounds the mobile drawer to a grid with the remote browser filling minmax(0, 1fr) and spares FileBrowser buttons only on mobile', () => {
    const mobileDrawer = ruleBody('.remote-desktop-file-drawer.is-mobile');
    expect(mobileDrawer).toMatch(/display:\s*grid/);
    expect(mobileDrawer).toMatch(/grid-template-rows:\s*auto\s+minmax\(0,\s*1fr\)\s+auto/);
    expect(mobileDrawer).toMatch(/overflow:\s*hidden/);
    expect(ruleBody('.remote-desktop-mobile-explorer')).toMatch(/min-height:\s*0/);

    // Desktop file drawer button rule must remain unscoped to :not([class*="fb-"]) so desktop keeps exact styling;
    // only .is-mobile excludes FileBrowser's fb-* buttons.
    expect(styles).toContain('.remote-desktop-file-drawer:where(:not(.is-mobile)) button,');
    expect(styles).toContain('.remote-desktop-file-drawer:where(.is-mobile) button:where(:not([class*="fb-"]))');
    expect(styles).toContain('.remote-desktop-file-drawer:where(:not(.is-mobile)) button:disabled,');
    expect(styles).toContain('.remote-desktop-file-drawer:where(.is-mobile) button:where(:not([class*="fb-"])):disabled');
    expect(styles).not.toMatch(/\.remote-desktop-file-drawer\s+button:not\(\[class\*="fb-"\]\)/);

    const desktopDrawer = document.createElement('aside');
    desktopDrawer.className = 'remote-desktop-file-drawer';
    const desktopFbBtn = document.createElement('button');
    desktopFbBtn.className = 'fb-nav-btn';
    desktopDrawer.appendChild(desktopFbBtn);

    const mobileDrawerEl = document.createElement('aside');
    mobileDrawerEl.className = 'is-mobile remote-desktop-file-drawer';
    const mobileFbBtn = document.createElement('button');
    mobileFbBtn.className = 'fb-nav-btn';
    const mobileActionBtn = document.createElement('button');
    mobileActionBtn.className = 'remote-desktop-mobile-action-btn';
    mobileDrawerEl.append(mobileFbBtn, mobileActionBtn);

    document.body.append(desktopDrawer, mobileDrawerEl);
    try {
      const selector = '.remote-desktop-file-drawer:where(:not(.is-mobile)) button, .remote-desktop-file-drawer:where(.is-mobile) button:where(:not([class*="fb-"]))';
      expect(desktopFbBtn.matches(selector)).toBe(true);
      expect(mobileFbBtn.matches(selector)).toBe(false);
      expect(mobileActionBtn.matches(selector)).toBe(true);
    } finally {
      desktopDrawer.remove();
      mobileDrawerEl.remove();
    }
  });

  it('provides translated mobile file transfer labels in all 7 locales', () => {
    for (const [name, bundle] of Object.entries(locales)) {
      const rd = (bundle as Record<string, Record<string, string>>).remote_desktop;
      for (const key of requiredMobileKeys) {
        expect(rd?.[key], `${name}.remote_desktop.${key}`).toBeTruthy();
        if (name !== 'en') {
          expect(rd[key], `${name}.remote_desktop.${key}`).not.toBe(en.remote_desktop[key]);
        }
      }
    }
  });
});
