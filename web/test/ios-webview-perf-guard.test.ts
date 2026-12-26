import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(TEST_DIR, '..');

const STYLES_CSS = readFileSync(resolve(WEB_DIR, 'src/styles.css'), 'utf8');
const APP_TSX = readFileSync(resolve(WEB_DIR, 'src/app.tsx'), 'utf8');
const SERVER_ONLINE_TS = readFileSync(resolve(WEB_DIR, 'src/server-online-state.ts'), 'utf8');
const WATCH_PROJECTION_TS = readFileSync(resolve(WEB_DIR, 'src/watch-projection.ts'), 'utf8');
const PASTE_OVERLAY_TS = readFileSync(resolve(WEB_DIR, 'src/hooks/useIosNativePasteOverlay.ts'), 'utf8');

interface CssBlock {
  selector: string;
  body: string;
  mediaQuery: string | null;
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * Lightweight brace-balanced CSS block extractor that preserves enclosing
 * `@media` query headers without relying on line numbers or formatting.
 */
function parseCssBlocks(rawCss: string): CssBlock[] {
  const css = stripCssComments(rawCss);
  const blocks: CssBlock[] = [];

  function walk(input: string, startIdx: number, endIdx: number, mediaQuery: string | null): void {
    let i = startIdx;
    while (i < endIdx) {
      while (i < endIdx && /\s/.test(input[i]!)) i += 1;
      if (i >= endIdx) break;

      const openBrace = input.indexOf('{', i);
      if (openBrace === -1 || openBrace >= endIdx) break;

      const header = input.slice(i, openBrace).trim().replace(/\s+/g, ' ');
      let depth = 1;
      let cursor = openBrace + 1;
      while (cursor < endIdx && depth > 0) {
        const ch = input[cursor];
        if (ch === '{') depth += 1;
        else if (ch === '}') depth -= 1;
        cursor += 1;
      }
      const closeBrace = cursor - 1;
      if (depth !== 0) break;

      if (header.startsWith('@media')) {
        walk(input, openBrace + 1, closeBrace, header);
      } else if (header.startsWith('@')) {
        // Ignore @keyframes / @supports / @font-face bodies for selector matching.
      } else {
        blocks.push({
          selector: header,
          body: input.slice(openBrace + 1, closeBrace),
          mediaQuery,
        });
      }
      i = cursor;
    }
  }

  walk(css, 0, css.length, null);
  return blocks;
}

function isReducedMotionMedia(mediaQuery: string | null): boolean {
  return Boolean(mediaQuery && /prefers-reduced-motion\s*:\s*reduce/i.test(mediaQuery));
}

function matchesSelector(blockSelector: string, targetSelector: string): boolean {
  return blockSelector
    .split(',')
    .map((part) => part.trim().replace(/\s+/g, ' '))
    .includes(targetSelector);
}

function findRuleBodies(
  blocks: CssBlock[],
  targetSelector: string,
  options: { mediaPattern?: RegExp | null; includeReducedMotion?: boolean } = {},
): string[] {
  const { mediaPattern = null, includeReducedMotion = false } = options;
  return blocks
    .filter((block) => {
      if (!includeReducedMotion && isReducedMotionMedia(block.mediaQuery)) return false;
      if (mediaPattern === null) {
        if (block.mediaQuery !== null) return false;
      } else if (!block.mediaQuery || !mediaPattern.test(block.mediaQuery)) {
        return false;
      }
      return matchesSelector(block.selector, targetSelector);
    })
    .map((block) => block.body);
}

function getDeclarationValues(bodies: string[], property: string): string[] {
  const re = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;}]+)`, 'gi');
  const values: string[] = [];
  for (const body of bodies) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(body)) !== null) {
      values.push(match[1]!.trim());
    }
  }
  return values;
}

function parseLengthInEm(value: string): number | null {
  const match = value.trim().match(/^(-?\d+(?:\.\d+)?)(em|ch)$/i);
  if (!match) return null;
  return Number(match[1]);
}

function parsePixelValue(value: string): number | null {
  const match = value.trim().match(/^(-?\d+(?:\.\d+)?)px$/i);
  if (!match) return null;
  return Number(match[1]);
}

function hasLargeNegativeInset(body: string): boolean {
  const insetValues = getDeclarationValues([body], 'inset');
  for (const val of insetValues) {
    for (const token of val.split(/\s+/)) {
      const px = parsePixelValue(token);
      if (px !== null && px <= -15) return true;
    }
  }
  for (const side of ['top', 'right', 'bottom', 'left']) {
    for (const val of getDeclarationValues([body], side)) {
      const px = parsePixelValue(val);
      if (px !== null && px <= -15) return true;
    }
  }
  return false;
}

function validateClockAndStatsCss(rawCss: string): string[] {
  const violations: string[] = [];
  const blocks = parseCssBlocks(rawCss);

  // 1. .daemon-local-clock strict containment & adaptive dimensions
  const clockBodies = findRuleBodies(blocks, '.daemon-local-clock');
  if (clockBodies.length === 0) {
    violations.push('Missing base .daemon-local-clock CSS rule');
  } else {
    const contains = getDeclarationValues(clockBodies, 'contain');
    if (!contains.some((v) => /\bstrict\b/i.test(v))) {
      violations.push('.daemon-local-clock must declare contain: strict');
    }
    const tabNums = getDeclarationValues(clockBodies, 'font-variant-numeric');
    if (!tabNums.some((v) => /\btabular-nums\b/i.test(v))) {
      violations.push('.daemon-local-clock must declare font-variant-numeric: tabular-nums');
    }
    const transforms = getDeclarationValues(clockBodies, 'transform');
    if (!transforms.some((v) => /translateZ\s*\(\s*0(?:px)?\s*\)|translate3d\s*\(/i.test(v))) {
      violations.push('.daemon-local-clock must promote a compositor layer via transform: translateZ(0)');
    }
    const widths = getDeclarationValues(clockBodies, 'width').filter((v) => !/^auto$/i.test(v));
    const heights = getDeclarationValues(clockBodies, 'height').filter((v) => !/^auto$/i.test(v));
    if (widths.length === 0 || heights.length === 0) {
      violations.push('.daemon-local-clock must declare explicit width and height for contain: strict');
    }

    const baseWidthEm = widths.map(parseLengthInEm).find((n) => n !== null) ?? null;
    if (baseWidthEm === null || baseWidthEm < 11.5) {
      violations.push('.daemon-local-clock width must use a font-relative em/ch size large enough for YYYY-MM-DD HH:MM:SS (>= 11.5em)');
    }

    // <=430px inline mobile clock narrows to HH:MM:SS width while hiding date/space
    const mobile430ClockBodies = findRuleBodies(
      blocks,
      '.subcard-mobile-footer-status-inline .subcard-mobile-footer-clock',
      { mediaPattern: /max-width\s*:\s*430px/i },
    );
    const mobile430Widths = getDeclarationValues(mobile430ClockBodies, 'width');
    const mobile430WidthEm = mobile430Widths.map(parseLengthInEm).find((n) => n !== null) ?? null;
    if (
      mobile430WidthEm === null
      || mobile430WidthEm < 5
      || (baseWidthEm !== null && mobile430WidthEm >= baseWidthEm)
    ) {
      violations.push('@media (max-width: 430px) inline .subcard-mobile-footer-clock must narrow width for HH:MM:SS (>= 5em and < full width)');
    }
    const mobile430HiddenDate = findRuleBodies(
      blocks,
      '.subcard-mobile-footer-status-inline .subcard-mobile-footer-clock .daemon-local-clock-date',
      { mediaPattern: /max-width\s*:\s*430px/i },
    );
    if (!getDeclarationValues(mobile430HiddenDate, 'display').some((v) => /^none$/i.test(v))) {
      violations.push('@media (max-width: 430px) inline .subcard-mobile-footer-clock must hide .daemon-local-clock-date');
    }
  }

  // Ensure <=640px compact mobile rule does not clip clock with an undersized pixel max-width
  const mobile640ClockBodies = findRuleBodies(
    blocks,
    '.daemon-stats-mobile .daemon-local-clock',
    { mediaPattern: /max-width\s*:\s*640px/i },
  );
  for (const maxW of getDeclarationValues(mobile640ClockBodies, 'max-width')) {
    const px = parsePixelValue(maxW);
    if (px !== null && px < 56) {
      violations.push(`.daemon-stats-mobile .daemon-local-clock has undersized max-width: ${maxW}`);
    }
  }

  // 2. .daemon-stats-inline containment, layer promotion & tabular numerals
  const statsBodies = findRuleBodies(blocks, '.daemon-stats-inline');
  if (statsBodies.length === 0) {
    violations.push('Missing base .daemon-stats-inline CSS rule');
  } else {
    const contains = getDeclarationValues(statsBodies, 'contain');
    if (!contains.some((v) => /\bstrict\b|\blayout\b.*\bstyle\b.*\bpaint\b/i.test(v))) {
      violations.push('.daemon-stats-inline must declare contain: layout style paint or strict');
    }
    const transforms = getDeclarationValues(statsBodies, 'transform');
    if (!transforms.some((v) => /translateZ\s*\(\s*0(?:px)?\s*\)|translate3d\s*\(/i.test(v))) {
      violations.push('.daemon-stats-inline must declare transform: translateZ(0)');
    }
    const tabNums = getDeclarationValues(statsBodies, 'font-variant-numeric');
    if (!tabNums.some((v) => /\btabular-nums\b/i.test(v))) {
      violations.push('.daemon-stats-inline must declare font-variant-numeric: tabular-nums');
    }
  }

  return violations;
}

function validateAnimationAndOverlayIsolationCss(rawCss: string): string[] {
  const violations: string[] = [];
  const blocks = parseCssBlocks(rawCss);

  // .controls-wrapper-sweep isolation
  const sweepBodies = findRuleBodies(blocks, '.controls-wrapper-sweep');
  if (!getDeclarationValues(sweepBodies, 'overflow').some((v) => /\bhidden\b/i.test(v))) {
    violations.push('.controls-wrapper-sweep must declare overflow: hidden');
  }
  if (!getDeclarationValues(sweepBodies, 'contain').some((v) => /\bstrict\b/i.test(v))) {
    violations.push('.controls-wrapper-sweep must declare contain: strict');
  }

  // .mobile-sidebar-overlay closed state visibility
  const drawerOverlayBodies = findRuleBodies(blocks, '.mobile-sidebar-overlay');
  if (!getDeclarationValues(drawerOverlayBodies, 'visibility').some((v) => /^hidden$/i.test(v))) {
    violations.push('.mobile-sidebar-overlay closed state must declare visibility: hidden');
  }

  // .shortcut-btn-auto-active::before must not regress to huge negative inset
  const orbitBodies = findRuleBodies(blocks, '.shortcut-btn-auto-active::before');
  if (orbitBodies.length === 0) {
    violations.push('Missing .shortcut-btn-auto-active::before rule');
  } else if (orbitBodies.some(hasLargeNegativeInset)) {
    violations.push('.shortcut-btn-auto-active::before must not use an oversized negative inset (<= -15px)');
  }

  // Core visible animations must stay enabled outside prefers-reduced-motion
  const requiredAnimatedSelectors = [
    '.shortcut-btn-auto-active::before',
    '.controls-wrapper-running .controls-wrapper-sweep::before',
    '.chat-tool-activity.is-running::before',
    '.daemon-local-clock-digit',
  ];
  for (const selector of requiredAnimatedSelectors) {
    const bodies = findRuleBodies(blocks, selector);
    const animations = getDeclarationValues(bodies, 'animation');
    if (animations.length === 0) {
      violations.push(`${selector} must preserve an active animation outside prefers-reduced-motion`);
      continue;
    }
    if (animations.some((v) => /^none\b/i.test(v) || /\bsteps\s*\(/i.test(v))) {
      violations.push(`${selector} must not disable or steps()-throttle animation in normal mode`);
    }
    const playStates = getDeclarationValues(bodies, 'animation-play-state');
    if (playStates.some((v) => /\bpaused\b/i.test(v))) {
      violations.push(`${selector} must not pause visible animation in normal mode`);
    }
  }

  return violations;
}

function validateHotPathSourceGuards(sources: {
  appTsx: string;
  serverOnlineTs: string;
  watchProjectionTs: string;
  pasteOverlayTs: string;
}): string[] {
  const violations: string[] = [];

  // App() must decouple high-frequency daemonStats via daemon-stats-store
  if (!/from\s+['"]\.\/daemon-stats-store(?:\.js)?['"]/.test(sources.appTsx)) {
    violations.push('web/src/app.tsx must import from daemon-stats-store');
  }
  if (/const\s*\[\s*daemonStats\s*,[^\]]*\]\s*=\s*useState\b/.test(sources.appTsx)) {
    violations.push('web/src/app.tsx must not store high-frequency daemonStats in root useState');
  }
  if (!/sameDaemonStatsMeta\s*\(/.test(sources.appTsx)) {
    violations.push('web/src/app.tsx must gate daemonStatsMeta updates with sameDaemonStatsMeta');
  }

  // server-online-state heartbeat throttling
  const intervalMatch = sources.serverOnlineTs.match(/export\s+const\s+SERVER_HEARTBEAT_TOUCH_MIN_INTERVAL_MS\s*=\s*([\d_]+)/);
  const intervalValue = intervalMatch ? Number(intervalMatch[1]!.replace(/_/g, '')) : 0;
  if (!(intervalValue > 0)) {
    violations.push('web/src/server-online-state.ts must export positive SERVER_HEARTBEAT_TOUCH_MIN_INTERVAL_MS');
  }
  if (!/function\s+markServerLive[\s\S]*?minIntervalMs\s*>/.test(sources.serverOnlineTs)) {
    violations.push('markServerLive must enforce minIntervalMs throttling');
  }
  if (!/function\s+touchServerHeartbeat[\s\S]*?minIntervalMs\s*>/.test(sources.serverOnlineTs)) {
    violations.push('touchServerHeartbeat must enforce minIntervalMs throttling');
  }

  // watch-projection debounce & dedupe guards against serialization storms
  if (!/\bdebounceMs\b/.test(sources.watchProjectionTs)) {
    violations.push('web/src/watch-projection.ts must debounce snapshot pushes via debounceMs');
  }
  if (!/\blastComparableSnapshot\b/.test(sources.watchProjectionTs)) {
    violations.push('web/src/watch-projection.ts must deduplicate snapshots via lastComparableSnapshot');
  }
  if (!/\blastSessionSummaryFingerprint\b/.test(sources.watchProjectionTs)) {
    violations.push('web/src/watch-projection.ts must deduplicate session summaries via lastSessionSummaryFingerprint');
  }
  if (!/\bliveActivityLastStreamingNotifyAtBySession\b/.test(sources.watchProjectionTs)) {
    violations.push('web/src/watch-projection.ts must throttle streaming Live Activity notifications');
  }

  // useIosNativePasteOverlay guards against ambient mutation / elementFromPoint storms
  if (!/MUTATION_REFRESH_THROTTLE_MS\s*=\s*\d+/.test(sources.pasteOverlayTs)) {
    violations.push('useIosNativePasteOverlay.ts must define MUTATION_REFRESH_THROTTLE_MS');
  }
  if (!/NON_OVERLAY_SUBTREE_SELECTOR[\s\S]*?\.daemon-local-clock/.test(sources.pasteOverlayTs)) {
    violations.push('useIosNativePasteOverlay.ts must exclude .daemon-local-clock in NON_OVERLAY_SUBTREE_SELECTOR');
  }
  if (!/\bisInsideNonOverlaySubtree\s*\(/.test(sources.pasteOverlayTs)) {
    violations.push('useIosNativePasteOverlay.ts must skip mutations inside non-overlay subtrees');
  }
  if (!/AMBIENT_ANIMATION_RE/.test(sources.pasteOverlayTs)) {
    violations.push('useIosNativePasteOverlay.ts must filter ambient animations before forcing occlusion checks');
  }

  return violations;
}

describe('iOS WKWebView render & animation isolation guard', () => {
  it('enforces contain: strict, font-relative bounds, and tabular-nums on clock and stats strips', () => {
    expect(validateClockAndStatsCss(STYLES_CSS)).toEqual([]);
  });

  it('preserves sweep/drawer/orbit compositor isolation and all core visible animations', () => {
    expect(validateAnimationAndOverlayIsolationCss(STYLES_CSS)).toEqual([]);
  });

  it('enforces root state decoupling, heartbeat throttling, and hot-path serialization/layout guards', () => {
    expect(
      validateHotPathSourceGuards({
        appTsx: APP_TSX,
        serverOnlineTs: SERVER_ONLINE_TS,
        watchProjectionTs: WATCH_PROJECTION_TS,
        pasteOverlayTs: PASTE_OVERLAY_TS,
      }),
    ).toEqual([]);
  });

  it('detects regressions in CSS containment, animation stripping, oversized negative inset, and root useState', () => {
    const brokenClockCss = `
      .daemon-local-clock { contain: layout style paint; transform: translateZ(0); }
      .daemon-stats-inline { contain: layout style paint; transform: translateZ(0); }
      @media (max-width: 640px) {
        .daemon-stats-mobile .daemon-local-clock { max-width: 40px; }
      }
    `;
    const clockViolations = validateClockAndStatsCss(brokenClockCss);
    expect(clockViolations).toEqual(
      expect.arrayContaining([
        expect.stringContaining('contain: strict'),
        expect.stringContaining('tabular-nums'),
        expect.stringContaining('explicit width and height'),
        expect.stringContaining('max-width: 40px'),
      ]),
    );

    const brokenAnimCss = `
      .controls-wrapper-sweep { overflow: visible; contain: layout; }
      .mobile-sidebar-overlay { opacity: 0; }
      .shortcut-btn-auto-active::before { inset: -42px; animation: spin 2s linear infinite; }
      .controls-wrapper-running .controls-wrapper-sweep::before { animation: none; }
      .chat-tool-activity.is-running::before { animation: scan 2s steps(4) infinite; }
      .daemon-local-clock-digit { animation: tick 0.28s ease; animation-play-state: paused; }
      @media (prefers-reduced-motion: reduce) {
        .daemon-local-clock-digit { animation: none; }
      }
    `;
    const animViolations = validateAnimationAndOverlayIsolationCss(brokenAnimCss);
    expect(animViolations).toEqual(
      expect.arrayContaining([
        expect.stringContaining('overflow: hidden'),
        expect.stringContaining('visibility: hidden'),
        expect.stringContaining('negative inset'),
        expect.stringContaining('controls-wrapper-sweep::before'),
        expect.stringContaining('chat-tool-activity.is-running::before'),
        expect.stringContaining('daemon-local-clock-digit'),
      ]),
    );

    // prefers-reduced-motion fallbacks alone must NOT trigger false positives
    const validReducedMotionOnly = `
      .controls-wrapper-sweep { overflow: hidden; contain: strict; }
      .mobile-sidebar-overlay { visibility: hidden; }
      .shortcut-btn-auto-active::before { left: 50%; top: 50%; animation: orbit 2s linear infinite; }
      .controls-wrapper-running .controls-wrapper-sweep::before { animation: sweep 3s linear infinite; }
      .chat-tool-activity.is-running::before { animation: scan 2.4s ease-in-out infinite; }
      .daemon-local-clock-digit { animation: tick 0.28s ease; }
      @media (prefers-reduced-motion: reduce) {
        .shortcut-btn-auto-active::before,
        .controls-wrapper-running .controls-wrapper-sweep::before,
        .chat-tool-activity.is-running::before,
        .daemon-local-clock-digit { animation: none; }
      }
    `;
    expect(validateAnimationAndOverlayIsolationCss(validReducedMotionOnly)).toEqual([]);

    const brokenSources = validateHotPathSourceGuards({
      appTsx: 'const [daemonStats, setDaemonStats] = useState(null);',
      serverOnlineTs: 'export const SERVER_HEARTBEAT_TOUCH_MIN_INTERVAL_MS = 0;',
      watchProjectionTs: 'export class WatchProjectionStore {}',
      pasteOverlayTs: 'export function useIosNativePasteOverlay() {}',
    });
    expect(brokenSources).toEqual(
      expect.arrayContaining([
        expect.stringContaining('daemon-stats-store'),
        expect.stringContaining('root useState'),
        expect.stringContaining('SERVER_HEARTBEAT_TOUCH_MIN_INTERVAL_MS'),
        expect.stringContaining('debounceMs'),
        expect.stringContaining('MUTATION_REFRESH_THROTTLE_MS'),
      ]),
    );
  });
});
