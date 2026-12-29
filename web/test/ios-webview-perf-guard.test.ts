import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readStylesheetWithImports } from './helpers/read-css.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(TEST_DIR, '..');

const STYLES_CSS = readStylesheetWithImports(resolve(WEB_DIR, 'src/styles.css'));
const APP_TSX = readFileSync(resolve(WEB_DIR, 'src/app.tsx'), 'utf8');
const SERVER_ONLINE_TS = readFileSync(resolve(WEB_DIR, 'src/server-online-state.ts'), 'utf8');
const WATCH_PROJECTION_TS = readFileSync(resolve(WEB_DIR, 'src/watch-projection.ts'), 'utf8');
const PASTE_OVERLAY_TS = readFileSync(resolve(WEB_DIR, 'src/hooks/useIosNativePasteOverlay.ts'), 'utf8');
const USE_STABLE_CALLBACK_TS = readFileSync(resolve(WEB_DIR, 'src/hooks/useStableCallback.ts'), 'utf8');
const REPO_PAGE_TSX = readFileSync(resolve(WEB_DIR, 'src/pages/RepoPage.tsx'), 'utf8');
const OFFICE_PREVIEW_TSX = readFileSync(resolve(WEB_DIR, 'src/components/OfficePreview.tsx'), 'utf8');
const HTML_SAFE_PREVIEW_TSX = readFileSync(resolve(WEB_DIR, 'src/components/HtmlSafePreview.tsx'), 'utf8');
const LOCAL_WEB_PREVIEW_TSX = readFileSync(resolve(WEB_DIR, 'src/components/LocalWebPreviewPanel.tsx'), 'utf8');
const CHAT_VIEW_TSX = readFileSync(resolve(WEB_DIR, 'src/components/ChatView.tsx'), 'utf8');
const USAGE_FOOTER_TSX = readFileSync(resolve(WEB_DIR, 'src/components/UsageFooter.tsx'), 'utf8');
const SESSION_PANE_TSX = readFileSync(resolve(WEB_DIR, 'src/components/SessionPane.tsx'), 'utf8');
const SUB_SESSION_WINDOW_TSX = readFileSync(resolve(WEB_DIR, 'src/components/SubSessionWindow.tsx'), 'utf8');
const PINNED_PANEL_TYPES_TSX = readFileSync(resolve(WEB_DIR, 'src/components/pinnedPanelTypes.tsx'), 'utf8');
const SUB_SESSION_BAR_TSX = readFileSync(resolve(WEB_DIR, 'src/components/SubSessionBar.tsx'), 'utf8');
const SESSION_TABS_TSX = readFileSync(resolve(WEB_DIR, 'src/components/SessionTabs.tsx'), 'utf8');
const CLOUD_DOCS_PANEL_TSX = readFileSync(resolve(WEB_DIR, 'src/components/CloudDocsPanel.tsx'), 'utf8');
const IFRAME_TEARDOWN_TS = readFileSync(resolve(WEB_DIR, 'src/util/iframe-teardown.ts'), 'utf8');
const APP_DELEGATE_SWIFT = readFileSync(resolve(WEB_DIR, 'ios/App/App/AppDelegate.swift'), 'utf8');

interface CssBlock {
  selector: string;
  body: string;
  mediaQuery: string | null;
}

type MediaMode = 'base' | 'non-reduced' | 'matching';

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * Strip JS/TS comments while preserving single-quoted, double-quoted, and
 * template literals so commented-out guards cannot satisfy structural checks.
 */
function stripJsComments(source: string): string {
  let out = '';
  let i = 0;
  let quote: "'" | '"' | '`' | null = null;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next!;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Lightweight brace-balanced CSS block extractor that preserves enclosing
 * `@media` query headers and recurses into `@supports` blocks.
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
      } else if (header.startsWith('@supports')) {
        walk(input, openBrace + 1, closeBrace, mediaQuery);
      } else if (header.startsWith('@')) {
        // Ignore @keyframes / @font-face / @layer descriptor blocks.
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
  options: { mediaMode?: MediaMode; mediaPattern?: RegExp } = {},
): string[] {
  const { mediaMode = 'base', mediaPattern } = options;
  return blocks
    .filter((block) => {
      if (isReducedMotionMedia(block.mediaQuery)) return false;
      if (mediaMode === 'base') {
        if (block.mediaQuery !== null) return false;
      } else if (mediaMode === 'matching') {
        if (!block.mediaQuery || !mediaPattern || !mediaPattern.test(block.mediaQuery)) return false;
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

function hasZeroTimeValue(value: string): boolean {
  for (const item of value.split(',')) {
    const firstTime = item.match(/\b(\d+(?:\.\d+)?)(ms|s)\b/i);
    if (firstTime && Number(firstTime[1]) === 0) return true;
  }
  return false;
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

function isStrictContain(value: string): boolean {
  return /\bstrict\b/i.test(value);
}

function isPaintIsolatedContain(value: string): boolean {
  return /\bstrict\b/i.test(value) || /\blayout\b.*\bstyle\b.*\bpaint\b/i.test(value);
}

function extractBraceBlockAfter(source: string, headerPattern: RegExp): string | null {
  const match = headerPattern.exec(source);
  if (!match) return null;
  const openBrace = source.indexOf('{', match.index + match[0].length - 1);
  if (openBrace === -1) return null;
  let depth = 1;
  let i = openBrace + 1;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    i += 1;
  }
  if (depth !== 0) return null;
  return source.slice(openBrace + 1, i - 1);
}

function validateClockAndStatsCss(rawCss: string): string[] {
  const violations: string[] = [];
  const blocks = parseCssBlocks(rawCss);

  // 1. .daemon-local-clock strict containment & adaptive dimensions
  const clockBaseBodies = findRuleBodies(blocks, '.daemon-local-clock');
  const clockAllBodies = findRuleBodies(blocks, '.daemon-local-clock', { mediaMode: 'non-reduced' });
  if (clockBaseBodies.length === 0) {
    violations.push('Missing base .daemon-local-clock CSS rule');
  } else {
    const contains = getDeclarationValues(clockBaseBodies, 'contain');
    if (!contains.some(isStrictContain)) {
      violations.push('.daemon-local-clock must declare contain: strict');
    }
    for (const value of getDeclarationValues(clockAllBodies, 'contain')) {
      if (!isStrictContain(value)) {
        violations.push(`.daemon-local-clock must not weaken contain in non-reduced-motion rules (found: ${value})`);
      }
    }
    const tabNums = getDeclarationValues(clockBaseBodies, 'font-variant-numeric');
    if (!tabNums.some((v) => /\btabular-nums\b/i.test(v))) {
      violations.push('.daemon-local-clock must declare font-variant-numeric: tabular-nums');
    }
    const transforms = getDeclarationValues(clockBaseBodies, 'transform');
    if (!transforms.some((v) => /translateZ\s*\(\s*0(?:px)?\s*\)|translate3d\s*\(/i.test(v))) {
      violations.push('.daemon-local-clock must promote a compositor layer via transform: translateZ(0)');
    }
    const widths = getDeclarationValues(clockBaseBodies, 'width').filter((v) => !/^auto$/i.test(v));
    const heights = getDeclarationValues(clockBaseBodies, 'height').filter((v) => !/^auto$/i.test(v));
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
      { mediaMode: 'matching', mediaPattern: /max-width\s*:\s*430px/i },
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
      { mediaMode: 'matching', mediaPattern: /max-width\s*:\s*430px/i },
    );
    if (!getDeclarationValues(mobile430HiddenDate, 'display').some((v) => /^none$/i.test(v))) {
      violations.push('@media (max-width: 430px) inline .subcard-mobile-footer-clock must hide .daemon-local-clock-date');
    }
  }

  // Ensure <=640px compact mobile rule does not clip clock with an undersized pixel max-width
  const mobile640ClockBodies = findRuleBodies(
    blocks,
    '.daemon-stats-mobile .daemon-local-clock',
    { mediaMode: 'matching', mediaPattern: /max-width\s*:\s*640px/i },
  );
  for (const maxW of getDeclarationValues(mobile640ClockBodies, 'max-width')) {
    const px = parsePixelValue(maxW);
    if (px !== null && px < 56) {
      violations.push(`.daemon-stats-mobile .daemon-local-clock has undersized max-width: ${maxW}`);
    }
  }

  // 2. .daemon-stats-inline containment, layer promotion & tabular numerals
  const statsBaseBodies = findRuleBodies(blocks, '.daemon-stats-inline');
  const statsAllBodies = findRuleBodies(blocks, '.daemon-stats-inline', { mediaMode: 'non-reduced' });
  if (statsBaseBodies.length === 0) {
    violations.push('Missing base .daemon-stats-inline CSS rule');
  } else {
    if (!getDeclarationValues(statsBaseBodies, 'contain').some(isPaintIsolatedContain)) {
      violations.push('.daemon-stats-inline must declare contain: layout style paint or strict');
    }
    for (const value of getDeclarationValues(statsAllBodies, 'contain')) {
      if (!isPaintIsolatedContain(value)) {
        violations.push(`.daemon-stats-inline must not weaken contain in non-reduced-motion rules (found: ${value})`);
      }
    }
    const transforms = getDeclarationValues(statsBaseBodies, 'transform');
    if (!transforms.some((v) => /translateZ\s*\(\s*0(?:px)?\s*\)|translate3d\s*\(/i.test(v))) {
      violations.push('.daemon-stats-inline must declare transform: translateZ(0)');
    }
    const tabNums = getDeclarationValues(statsBaseBodies, 'font-variant-numeric');
    if (!tabNums.some((v) => /\btabular-nums\b/i.test(v))) {
      violations.push('.daemon-stats-inline must declare font-variant-numeric: tabular-nums');
    }
  }

  return violations;
}

function validateAnimationAndOverlayIsolationCss(rawCss: string): string[] {
  const violations: string[] = [];
  const blocks = parseCssBlocks(rawCss);

  // .controls-wrapper-sweep isolation across base and all non-reduced-motion rules
  const sweepBaseBodies = findRuleBodies(blocks, '.controls-wrapper-sweep');
  const sweepAllBodies = findRuleBodies(blocks, '.controls-wrapper-sweep', { mediaMode: 'non-reduced' });
  if (!getDeclarationValues(sweepBaseBodies, 'overflow').some((v) => /\bhidden\b/i.test(v))) {
    violations.push('.controls-wrapper-sweep must declare overflow: hidden');
  }
  for (const val of getDeclarationValues(sweepAllBodies, 'overflow')) {
    if (!/\bhidden\b/i.test(val)) {
      violations.push(`.controls-wrapper-sweep must not override overflow in non-reduced-motion rules (found: ${val})`);
    }
  }
  if (!getDeclarationValues(sweepBaseBodies, 'contain').some(isStrictContain)) {
    violations.push('.controls-wrapper-sweep must declare contain: strict');
  }
  for (const val of getDeclarationValues(sweepAllBodies, 'contain')) {
    if (!isStrictContain(val)) {
      violations.push(`.controls-wrapper-sweep must not weaken contain in non-reduced-motion rules (found: ${val})`);
    }
  }

  // .mobile-sidebar-overlay closed state visibility across base and non-reduced-motion rules
  const drawerBaseBodies = findRuleBodies(blocks, '.mobile-sidebar-overlay');
  const drawerAllBodies = findRuleBodies(blocks, '.mobile-sidebar-overlay', { mediaMode: 'non-reduced' });
  if (!getDeclarationValues(drawerBaseBodies, 'visibility').some((v) => /^hidden$/i.test(v))) {
    violations.push('.mobile-sidebar-overlay closed state must declare visibility: hidden');
  }
  for (const val of getDeclarationValues(drawerAllBodies, 'visibility')) {
    if (!/^hidden$/i.test(val)) {
      violations.push(`.mobile-sidebar-overlay closed state must not override visibility in non-reduced-motion rules (found: ${val})`);
    }
  }

  // .shortcut-btn-auto-active::before must not regress to huge negative inset in any non-reduced-motion rule
  const orbitBaseBodies = findRuleBodies(blocks, '.shortcut-btn-auto-active::before');
  const orbitAllBodies = findRuleBodies(blocks, '.shortcut-btn-auto-active::before', { mediaMode: 'non-reduced' });
  if (orbitBaseBodies.length === 0) {
    violations.push('Missing .shortcut-btn-auto-active::before rule');
  } else if (orbitAllBodies.some(hasLargeNegativeInset)) {
    violations.push('.shortcut-btn-auto-active::before must not use an oversized negative inset (<= -15px)');
  }

  // Core visible animations must stay enabled across base AND all non-reduced-motion media/supports rules
  const requiredAnimatedSelectors = [
    '.shortcut-btn-auto-active::before',
    '.controls-wrapper-running .controls-wrapper-sweep::before',
    '.chat-tool-activity.is-running::before',
    '.daemon-local-clock-digit',
  ];
  for (const selector of requiredAnimatedSelectors) {
    const baseBodies = findRuleBodies(blocks, selector);
    const allBodies = findRuleBodies(blocks, selector, { mediaMode: 'non-reduced' });
    const baseAnimations = [
      ...getDeclarationValues(baseBodies, 'animation'),
      ...getDeclarationValues(baseBodies, 'animation-name'),
    ];
    if (baseAnimations.length === 0) {
      violations.push(`${selector} must preserve an active animation outside prefers-reduced-motion`);
      continue;
    }

    const animations = getDeclarationValues(allBodies, 'animation');
    if (animations.some((v) => /^(?:none|unset|initial|revert)\b/i.test(v) || /\bsteps\s*\(/i.test(v) || hasZeroTimeValue(v))) {
      violations.push(`${selector} must not disable, zero-duration, or steps()-throttle animation in normal mode`);
    }
    const animNames = getDeclarationValues(allBodies, 'animation-name');
    if (animNames.some((v) => /^(?:none|unset|initial|revert)\b/i.test(v))) {
      violations.push(`${selector} must not set animation-name: none in normal mode`);
    }
    const animTimingFns = getDeclarationValues(allBodies, 'animation-timing-function');
    if (animTimingFns.some((v) => /\bsteps\s*\(/i.test(v))) {
      violations.push(`${selector} must not set animation-timing-function: steps(...) in normal mode`);
    }
    const animDurations = getDeclarationValues(allBodies, 'animation-duration');
    if (animDurations.some(hasZeroTimeValue)) {
      violations.push(`${selector} must not set zero animation-duration in normal mode`);
    }
    const playStates = getDeclarationValues(allBodies, 'animation-play-state');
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
  const appCode = stripJsComments(sources.appTsx);
  const serverOnlineCode = stripJsComments(sources.serverOnlineTs);
  const watchCode = stripJsComments(sources.watchProjectionTs);
  const pasteCode = stripJsComments(sources.pasteOverlayTs);

  // App() must decouple high-frequency daemonStats via daemon-stats-store
  if (!/from\s+['"]\.\/daemon-stats-store(?:\.js)?['"]/.test(appCode)) {
    violations.push('web/src/app.tsx must import from daemon-stats-store');
  }
  if (/const\s*\[\s*daemonStats\s*,[^\]]*\]\s*=\s*useState\b/.test(appCode)) {
    violations.push('web/src/app.tsx must not store high-frequency daemonStats in root useState');
  }
  if (!/setDaemonStatsMeta\s*\(\s*\(\s*prev\s*\)\s*=>\s*\(\s*sameDaemonStatsMeta\s*\(\s*prev\s*,\s*nextMeta\s*\)\s*\?\s*prev\s*:\s*nextMeta\s*\)\s*\)/.test(appCode)) {
    violations.push('web/src/app.tsx must gate setDaemonStatsMeta updates with sameDaemonStatsMeta(prev, nextMeta) ? prev : nextMeta');
  }
  if (!/markServerDaemonActivity\s*\([^;]*?SERVER_HEARTBEAT_TOUCH_MIN_INTERVAL_MS\s*\)/.test(appCode)) {
    violations.push('web/src/app.tsx must pass SERVER_HEARTBEAT_TOUCH_MIN_INTERVAL_MS to markServerDaemonActivity');
  }
  if (!/touchServerHeartbeat\s*\([^;]*?SERVER_HEARTBEAT_TOUCH_MIN_INTERVAL_MS\s*\)/.test(appCode)) {
    violations.push('web/src/app.tsx must pass SERVER_HEARTBEAT_TOUCH_MIN_INTERVAL_MS to touchServerHeartbeat');
  }

  // server-online-state heartbeat throttling (actual return-server short-circuit inside both functions)
  const intervalMatch = serverOnlineCode.match(/export\s+const\s+SERVER_HEARTBEAT_TOUCH_MIN_INTERVAL_MS\s*=\s*([\d_]+)/);
  const intervalValue = intervalMatch ? Number(intervalMatch[1]!.replace(/_/g, '')) : 0;
  if (!(intervalValue > 0)) {
    violations.push('web/src/server-online-state.ts must export positive SERVER_HEARTBEAT_TOUCH_MIN_INTERVAL_MS');
  }
  const markServerLiveBody = extractBraceBlockAfter(serverOnlineCode, /function\s+markServerLive\b[^{]*\{/);
  if (
    !markServerLiveBody
    || !/if\s*\([\s\S]*?minIntervalMs\s*>\s*0[\s\S]*?now\s*-\s*server\.lastHeartbeatAt\s*<\s*minIntervalMs[\s\S]*?\)\s*\{\s*return\s+server\s*;/.test(markServerLiveBody)
  ) {
    violations.push('markServerLive must enforce minIntervalMs throttling and return server');
  }
  const touchHeartbeatBody = extractBraceBlockAfter(serverOnlineCode, /function\s+touchServerHeartbeat\b[^{]*\{/);
  if (
    !touchHeartbeatBody
    || !/if\s*\([\s\S]*?minIntervalMs\s*>\s*0[\s\S]*?now\s*-\s*server\.lastHeartbeatAt\s*<\s*minIntervalMs[\s\S]*?\)\s*\{\s*return\s+server\s*;/.test(touchHeartbeatBody)
  ) {
    violations.push('touchServerHeartbeat must enforce minIntervalMs throttling and return server');
  }

  // watch-projection debounce & real equality/throttle short-circuits against serialization storms
  if (!/setTimeout\s*\(\s*\(\s*\)\s*=>\s*\{[\s\S]*?\}\s*,\s*this\.debounceMs\s*\)/.test(watchCode)) {
    violations.push('web/src/watch-projection.ts must debounce snapshot pushes via setTimeout(..., this.debounceMs)');
  }
  const flushDirtyBody = extractBraceBlockAfter(watchCode, /private\s+async\s+flushDirtySnapshot\s*\(\s*\)[^{]*\{/);
  if (
    !flushDirtyBody
    || !/if\s*\(\s*comparable\s*===\s*this\.lastComparableSnapshot\s*\)\s*\{[\s\S]{0,180}\breturn\s*;/.test(flushDirtyBody)
  ) {
    violations.push('flushDirtySnapshot must short-circuit with return when comparable === this.lastComparableSnapshot');
  }
  const flushSnapshotBody = extractBraceBlockAfter(watchCode, /private\s+async\s+flushSnapshot\s*\([^)]*\)[^{]*\{/);
  if (
    !flushSnapshotBody
    || !/if\s*\(\s*comparable\s*===\s*this\.lastComparableSnapshot\s*\)\s*return\s*;/.test(flushSnapshotBody)
  ) {
    violations.push('flushSnapshot must short-circuit with return when comparable === this.lastComparableSnapshot');
  }
  if (!/if\s*\(\s*nextFingerprint\s*===\s*this\.lastSessionSummaryFingerprint\s*\)\s*return\s*;/.test(watchCode)) {
    violations.push('web/src/watch-projection.ts must short-circuit with return when nextFingerprint === this.lastSessionSummaryFingerprint');
  }
  if (
    !/const\s+lastNotifyAt\s*=\s*this\.liveActivityLastStreamingNotifyAtBySession\.get\([^)]*\)\s*\?\?\s*0\s*;[\s\S]{0,160}nowMs\s*-\s*lastNotifyAt\s*>=\s*\d+/.test(watchCode)
  ) {
    violations.push('web/src/watch-projection.ts must throttle streaming Live Activity notifications via elapsed time gate');
  }

  // useIosNativePasteOverlay guards: check real call sites & elapsed throttle, not just declarations
  const pasteThrottleMatch = pasteCode.match(/const\s+MUTATION_REFRESH_THROTTLE_MS\s*=\s*([\d_]+)/);
  const pasteThrottleValue = pasteThrottleMatch ? Number(pasteThrottleMatch[1]!.replace(/_/g, '')) : 0;
  if (!(pasteThrottleValue > 0)) {
    violations.push('useIosNativePasteOverlay.ts must define positive MUTATION_REFRESH_THROTTLE_MS');
  }
  if (
    !/elapsed\s*>=\s*MUTATION_REFRESH_THROTTLE_MS/.test(pasteCode)
    || !/MUTATION_REFRESH_THROTTLE_MS\s*-\s*elapsed/.test(pasteCode)
  ) {
    violations.push('useIosNativePasteOverlay.ts must enforce MUTATION_REFRESH_THROTTLE_MS elapsed throttling');
  }
  if (!/const\s+NON_OVERLAY_SUBTREE_SELECTOR\s*=[^;]*\.daemon-local-clock/.test(pasteCode)) {
    violations.push('useIosNativePasteOverlay.ts must exclude .daemon-local-clock in NON_OVERLAY_SUBTREE_SELECTOR');
  }
  if (!/if\s*\(\s*isInsideNonOverlaySubtree\s*\(\s*target\s*\)\s*\)\s*continue\s*;/.test(pasteCode)) {
    violations.push('useIosNativePasteOverlay.ts MutationObserver must call isInsideNonOverlaySubtree(target) to skip non-overlay mutations');
  }
  if (!/if\s*\(\s*targetEl\s*&&\s*isInsideNonOverlaySubtree\s*\(\s*targetEl\s*\)/.test(pasteCode)) {
    violations.push('useIosNativePasteOverlay.ts onMotionEnd must call isInsideNonOverlaySubtree(targetEl)');
  }
  if (!/if\s*\(\s*typeof\s+animName\s*===\s*['"]string['"]\s*&&\s*AMBIENT_ANIMATION_RE\.test\s*\(\s*animName\s*\)\s*\)\s*return\s*;/.test(pasteCode)) {
    violations.push('useIosNativePasteOverlay.ts onMotionEnd must return early on AMBIENT_ANIMATION_RE matches');
  }

  return violations;
}

describe('iOS WKWebView render & animation isolation guard', () => {
  it('enforces contain: strict, font-relative bounds, and tabular-nums on clock and stats strips', () => {
    expect(validateClockAndStatsCss(STYLES_CSS)).toEqual([]);
  });

  it('preserves sweep/drawer/orbit compositor isolation and all core visible animations across non-reduced media rules', () => {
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

  it('catches single-point regressions mutated against the real stylesheets and source files without reduced-motion false positives', () => {
    // Real CSS + @media (max-width: 430px) animation: none
    expect(
      validateAnimationAndOverlayIsolationCss(
        `${STYLES_CSS}\n@media (max-width: 430px) { .daemon-local-clock-digit { animation: none; } }`,
      ),
    ).toEqual(expect.arrayContaining([expect.stringContaining('.daemon-local-clock-digit')]));

    // Real CSS + @media animation-timing-function: steps(...)
    expect(
      validateAnimationAndOverlayIsolationCss(
        `${STYLES_CSS}\n@media (max-width: 430px) { .controls-wrapper-running .controls-wrapper-sweep::before { animation-timing-function: steps(4); } }`,
      ),
    ).toEqual(expect.arrayContaining([expect.stringContaining('animation-timing-function: steps(...)')]));

    // Real CSS + @media animation-play-state: paused / animation-name: none / animation-duration: 0s
    expect(
      validateAnimationAndOverlayIsolationCss(
        `${STYLES_CSS}\n@media (min-width: 640px) { .chat-tool-activity.is-running::before { animation-play-state: paused; } }`,
      ),
    ).toEqual(expect.arrayContaining([expect.stringContaining('.chat-tool-activity.is-running::before')]));
    expect(
      validateAnimationAndOverlayIsolationCss(
        `${STYLES_CSS}\n@media (min-width: 640px) { .daemon-local-clock-digit { animation-name: none; } }`,
      ),
    ).toEqual(expect.arrayContaining([expect.stringContaining('animation-name: none')]));
    expect(
      validateAnimationAndOverlayIsolationCss(
        `${STYLES_CSS}\n@media (min-width: 640px) { .daemon-local-clock-digit { animation-duration: 0s; } }`,
      ),
    ).toEqual(expect.arrayContaining([expect.stringContaining('animation-duration')]));

    // Real CSS + @media oversized negative inset & weakened contain
    expect(
      validateAnimationAndOverlayIsolationCss(
        `${STYLES_CSS}\n@media (min-width: 640px) { .shortcut-btn-auto-active::before { inset: -42px; } }`,
      ),
    ).toEqual(expect.arrayContaining([expect.stringContaining('negative inset')]));
    expect(
      validateClockAndStatsCss(
        `${STYLES_CSS}\n@media (max-width: 430px) { .daemon-local-clock { contain: layout style paint; } }`,
      ),
    ).toEqual(expect.arrayContaining([expect.stringContaining('weaken contain')]));

    // Positive control: adding @media (prefers-reduced-motion: reduce) MUST NOT trigger false positives
    expect(
      validateAnimationAndOverlayIsolationCss(
        `${STYLES_CSS}\n@media (prefers-reduced-motion: reduce) { .daemon-local-clock-digit { animation: none; animation-timing-function: steps(1); } }`,
      ),
    ).toEqual([]);

    const baseSources = {
      appTsx: APP_TSX,
      serverOnlineTs: SERVER_ONLINE_TS,
      watchProjectionTs: WATCH_PROJECTION_TS,
      pasteOverlayTs: PASTE_OVERLAY_TS,
    };

    // Real watch-projection.ts: removing flushSnapshot short-circuit return must fail
    const watchWithoutFlushReturn = WATCH_PROJECTION_TS.replace(
      'if (comparable === this.lastComparableSnapshot) return;',
      '',
    );
    expect(watchWithoutFlushReturn).not.toBe(WATCH_PROJECTION_TS);
    expect(
      validateHotPathSourceGuards({ ...baseSources, watchProjectionTs: watchWithoutFlushReturn }),
    ).toEqual(expect.arrayContaining([expect.stringContaining('flushSnapshot must short-circuit')]));

    // Real watch-projection.ts: commenting out summary fingerprint return must fail
    const watchWithCommentedFingerprint = WATCH_PROJECTION_TS.replace(
      'if (nextFingerprint === this.lastSessionSummaryFingerprint) return;',
      '// if (nextFingerprint === this.lastSessionSummaryFingerprint) return;',
    );
    expect(watchWithCommentedFingerprint).not.toBe(WATCH_PROJECTION_TS);
    expect(
      validateHotPathSourceGuards({ ...baseSources, watchProjectionTs: watchWithCommentedFingerprint }),
    ).toEqual(expect.arrayContaining([expect.stringContaining('lastSessionSummaryFingerprint')]));

    // Real useIosNativePasteOverlay.ts: removing MutationObserver call while keeping declaration must fail
    const pasteWithoutObserverCall = PASTE_OVERLAY_TS.replace(
      'if (isInsideNonOverlaySubtree(target)) continue;',
      '',
    );
    expect(pasteWithoutObserverCall).not.toBe(PASTE_OVERLAY_TS);
    expect(
      validateHotPathSourceGuards({ ...baseSources, pasteOverlayTs: pasteWithoutObserverCall }),
    ).toEqual(expect.arrayContaining([expect.stringContaining('isInsideNonOverlaySubtree(target)')]));

    // Real useIosNativePasteOverlay.ts: removing AMBIENT_ANIMATION_RE early return must fail
    const pasteWithoutAmbientReturn = PASTE_OVERLAY_TS.replace(
      "if (typeof animName === 'string' && AMBIENT_ANIMATION_RE.test(animName)) return;",
      '',
    );
    expect(pasteWithoutAmbientReturn).not.toBe(PASTE_OVERLAY_TS);
    expect(
      validateHotPathSourceGuards({ ...baseSources, pasteOverlayTs: pasteWithoutAmbientReturn }),
    ).toEqual(expect.arrayContaining([expect.stringContaining('AMBIENT_ANIMATION_RE')]));

    // Real app.tsx: removing root sameDaemonStatsMeta equality gate must fail
    const appWithoutMetaGate = APP_TSX.replace(
      'setDaemonStatsMeta((prev) => (sameDaemonStatsMeta(prev, nextMeta) ? prev : nextMeta));',
      'setDaemonStatsMeta(nextMeta);',
    );
    expect(appWithoutMetaGate).not.toBe(APP_TSX);
    expect(
      validateHotPathSourceGuards({ ...baseSources, appTsx: appWithoutMetaGate }),
    ).toEqual(expect.arrayContaining([expect.stringContaining('sameDaemonStatsMeta')]));

    // Real server-online-state.ts: disabling touchServerHeartbeat throttle return must fail
    const serverWithoutTouchThrottle = SERVER_ONLINE_TS.replace(
      /function touchServerHeartbeat[\s\S]*?return server;/,
      'function touchServerHeartbeat<T extends ServerLike>(servers: T[]) { return servers; }',
    );
    expect(serverWithoutTouchThrottle).not.toBe(SERVER_ONLINE_TS);
    expect(
      validateHotPathSourceGuards({ ...baseSources, serverOnlineTs: serverWithoutTouchThrottle }),
    ).toEqual(expect.arrayContaining([expect.stringContaining('touchServerHeartbeat must enforce')]));

  // Real app.tsx: removing SERVER_HEARTBEAT_TOUCH_MIN_INTERVAL_MS from touchServerHeartbeat must fail
    const appWithoutHeartbeatThrottle = APP_TSX.replace(
      'touchServerHeartbeat(prev, targetServerId, Date.now(), SERVER_HEARTBEAT_TOUCH_MIN_INTERVAL_MS)',
      'touchServerHeartbeat(prev, targetServerId, Date.now())',
    );
    expect(appWithoutHeartbeatThrottle).not.toBe(APP_TSX);
    expect(
      validateHotPathSourceGuards({ ...baseSources, appTsx: appWithoutHeartbeatThrottle }),
    ).toEqual(expect.arrayContaining([expect.stringContaining('touchServerHeartbeat')]));
  });

  it('enforces latency isolation, tabular-nums preservation, busy-tab GPU promotion, chat scroll isolation, closure-chain guards, and hidden mobile sidebar unmount', () => {
    const blocks = parseCssBlocks(STYLES_CSS);

    // .mobile-server-latency: strict containment + compositor layer + tabular-nums + em bounds
    const latencyBodies = findRuleBodies(blocks, '.mobile-server-latency');
    expect(getDeclarationValues(latencyBodies, 'contain').some(isStrictContain)).toBe(true);
    expect(getDeclarationValues(latencyBodies, 'transform').some((v) => /translateZ\s*\(\s*0(?:px)?\s*\)|translate3d\s*\(/i.test(v))).toBe(true);
    expect(getDeclarationValues(latencyBodies, 'font-variant-numeric').some((v) => /\btabular-nums\b/i.test(v))).toBe(true);
    expect(getDeclarationValues(latencyBodies, 'overflow').some((v) => /\bhidden\b/i.test(v))).toBe(true);
    expect(getDeclarationValues(latencyBodies, 'width').some((v) => (parseLengthInEm(v) ?? 0) >= 4.5)).toBe(true);
    expect(getDeclarationValues(latencyBodies, 'height').some((v) => (parseLengthInEm(v) ?? 0) >= 1.2)).toBe(true);

    // .daemon-stats-trigger: must restore tabular-nums after font: inherit shorthand
    const triggerBodies = findRuleBodies(blocks, '.daemon-stats-trigger');
    expect(getDeclarationValues(triggerBodies, 'font-variant-numeric').some((v) => /\btabular-nums\b/i.test(v))).toBe(true);

    // .tab.busy::after: GPU promotion without stripping animation
    const busyTabBodies = findRuleBodies(blocks, '.tab.busy::after');
    expect(getDeclarationValues(busyTabBodies, 'transform').some((v) => /translateZ\s*\(\s*0(?:px)?\s*\)|translate3d\s*\(/i.test(v))).toBe(true);
    expect(getDeclarationValues(busyTabBodies, 'animation').some((v) => /tab-busy-marquee/i.test(v) && !/\bnone\b/i.test(v))).toBe(true);

    // .chat-scroll-region: stacking isolation to prevent .chat-virtual-item overlap promotion
    const scrollRegionBodies = findRuleBodies(blocks, '.chat-scroll-region');
    expect(getDeclarationValues(scrollRegionBodies, 'isolation').some((v) => /\bisolate\b/i.test(v))).toBe(true);

    // .session-live-status-text: tabular-nums to stop digit jitter
    const liveStatusBodies = findRuleBodies(blocks, '.session-live-status-text');
    expect(getDeclarationValues(liveStatusBodies, 'font-variant-numeric').some((v) => /\btabular-nums\b/i.test(v))).toBe(true);

    // useStableCallback: module-scope invoker factory (no inline useCallback inside hook)
    const hookCode = stripJsComments(USE_STABLE_CALLBACK_TS);
    expect(hookCode).toMatch(/function\s+makeStableInvoker\b/);
    const hookExport = hookCode.slice(hookCode.indexOf('export function useStableCallback'));
    expect(hookExport).not.toMatch(/\buseCallback\s*\(/);

    // App.tsx: latencyMs must not live in App() root useState, and hidden mobile sidebar panels unmount after close
    const appCode = stripJsComments(APP_TSX);
    expect(appCode).not.toMatch(/const\s*\[\s*latencyMs\s*,\s*setLatencyMs\s*\]\s*=\s*useState/);
    expect(appCode).toMatch(/setServerLatencyMs\s*\(/);
    expect(appCode).toMatch(/const\s*\[\s*mobileSidebarPanelsMounted\s*,\s*setMobileSidebarPanelsMounted\s*\]\s*=\s*useState/);
    expect(appCode).toMatch(/mobileSidebarOpen\s*\|\|\s*mobileSidebarPanelsMounted[\s\S]{0,40}renderSidebarPinnedPanels\s*\(\s*closeSidebar\s*\)/);

    // RepoPage.tsx: hidden tab skips background CI polling
    const repoCode = stripJsComments(REPO_PAGE_TSX);
    expect(repoCode).toMatch(/document\.visibilityState\s*===\s*['"]hidden['"]\s*\)\s*return\s*;\s*silentRefreshTab\s*\(\s*['"]actions['"]\s*\)/);
  });

  it('enforces iframe teardown wiring, 1Hz ToolActivitySummary leaf isolation, strict daemon stats containment, sidebar/tab isolation, and iOS 26+ edge effect hiding', () => {
    const blocks = parseCssBlocks(STYLES_CSS);

    // 1. Preview iframe teardown wiring across all three preview hosts
    for (const [name, src] of [
      ['OfficePreview.tsx', OFFICE_PREVIEW_TSX],
      ['HtmlSafePreview.tsx', HTML_SAFE_PREVIEW_TSX],
      ['LocalWebPreviewPanel.tsx', LOCAL_WEB_PREVIEW_TSX],
    ] as const) {
      const code = stripJsComments(src);
      expect(code, `${name} must import iframe-teardown`).toMatch(/from\s+['"]\.\.\/util\/iframe-teardown\.js['"]/);
      expect(code, `${name} must wire pre-detach teardown ref, host teardown, or deferred frame host`).toMatch(/(?:\b(?:useIframeTeardownRef|useHostIframesTeardownRef|useImperativeIframeHost|teardownIframeElement|teardownHostIframes|teardownHostIframesWithSettled)\s*\(|<DeferredCrossOriginFrame\b)/);
    }
    const officeCode = stripJsComments(OFFICE_PREVIEW_TSX);
    expect(officeCode).toMatch(/teardownHostIframesWithSettled\s*\(\s*slotRootRef\.current[\s\S]{0,160}destroyEditor\?\.\(\)/);

    // 2. ToolActivitySummary 1Hz ticker leaf isolation + .chat-tool-activity-time strict containment
    const chatCode = stripJsComments(CHAT_VIEW_TSX);
    const summaryStart = chatCode.indexOf('function ToolActivitySummary(');
    const summaryEnd = chatCode.indexOf('function ToolCallGroup(', summaryStart);
    expect(summaryStart).toBeGreaterThan(-1);
    expect(summaryEnd).toBeGreaterThan(summaryStart);
    const summaryBody = chatCode.slice(summaryStart, summaryEnd);
    expect(summaryBody).not.toMatch(/\buseNowTicker\s*\(/);
    expect(summaryBody).toContain('<LiveToolActivityDuration');
    expect(chatCode).toMatch(/function\s+LiveToolActivityDuration\s*\([\s\S]*?useNowTicker\s*\(\s*visible\s*&&\s*running\s*\)/);

    const toolTimeBodies = findRuleBodies(blocks, '.chat-tool-activity-time');
    expect(getDeclarationValues(toolTimeBodies, 'contain').some(isStrictContain)).toBe(true);
    expect(getDeclarationValues(toolTimeBodies, 'transform').some((v) => /translateZ\s*\(\s*0(?:px)?\s*\)|translate3d\s*\(/i.test(v))).toBe(true);
    expect(getDeclarationValues(toolTimeBodies, 'font-variant-numeric').some((v) => /\btabular-nums\b/i.test(v))).toBe(true);
    expect(getDeclarationValues(toolTimeBodies, 'width').some((v) => (parseLengthInEm(v) ?? 0) >= 4.5)).toBe(true);
    expect(getDeclarationValues(toolTimeBodies, 'height').some((v) => (parseLengthInEm(v) ?? 0) >= 1.1)).toBe(true);

    const peekDurationBodies = findRuleBodies(blocks, '.chat-tool-peek-duration');
    expect(getDeclarationValues(peekDurationBodies, 'contain').some(isStrictContain)).toBe(true);
    expect(getDeclarationValues(peekDurationBodies, 'transform').some((v) => /translateZ\s*\(\s*0(?:px)?\s*\)|translate3d\s*\(/i.test(v))).toBe(true);
    expect(getDeclarationValues(peekDurationBodies, 'font-variant-numeric').some((v) => /\btabular-nums\b/i.test(v))).toBe(true);
    expect(getDeclarationValues(peekDurationBodies, 'width').some((v) => (parseLengthInEm(v) ?? 0) >= 4.5)).toBe(true);
    expect(getDeclarationValues(peekDurationBodies, 'height').some((v) => (parseLengthInEm(v) ?? 0) >= 1.1)).toBe(true);

    // 3. .daemon-stats-inline strict containment (with responsive explicit sizing)
    const daemonStatsBodies = findRuleBodies(blocks, '.daemon-stats-inline');
    expect(getDeclarationValues(daemonStatsBodies, 'contain').some(isStrictContain)).toBe(true);
    expect(getDeclarationValues(daemonStatsBodies, 'transform').some((v) => /translateZ\s*\(\s*0(?:px)?\s*\)|translate3d\s*\(/i.test(v))).toBe(true);
    expect(getDeclarationValues(daemonStatsBodies, 'font-variant-numeric').some((v) => /\btabular-nums\b/i.test(v))).toBe(true);
    expect(getDeclarationValues(daemonStatsBodies, 'width').length).toBeGreaterThan(0);
    expect(getDeclarationValues(daemonStatsBodies, 'height').length).toBeGreaterThan(0);

    // 4. Sidebar / tab-bar / global task mode compositor isolation (without paint-clipping panel shadow)
    const overlayBodies = findRuleBodies(blocks, '.mobile-sidebar-overlay');
    expect(getDeclarationValues(overlayBodies, 'contain').some(isStrictContain)).toBe(true);
    expect(getDeclarationValues(overlayBodies, 'isolation').some((v) => /\bisolate\b/i.test(v))).toBe(true);

    const panelBodies = findRuleBodies(blocks, '.mobile-sidebar-panel');
    expect(getDeclarationValues(panelBodies, 'contain').some((v) => /\blayout\b/i.test(v) && /\bstyle\b/i.test(v) && !/\bpaint\b/i.test(v) && !/\bstrict\b/i.test(v))).toBe(true);
    expect(getDeclarationValues(panelBodies, 'isolation').some((v) => /\bisolate\b/i.test(v))).toBe(true);

    for (const sel of ['.mobile-sidebar-body', '.sidebar-pinned-panel', '.chat-view', '.tab-bar', '.chat-tool-activity-wrap']) {
      const bodies = findRuleBodies(blocks, sel);
      expect(getDeclarationValues(bodies, 'contain').some((v) => /\blayout\b/i.test(v) && /\bstyle\b/i.test(v) && /\bpaint\b/i.test(v))).toBe(true);
      expect(getDeclarationValues(bodies, 'isolation').some((v) => /\bisolate\b/i.test(v))).toBe(true);
    }

    // SessionTabs fixed overlays (.tab-context-menu / .ask-dialog-overlay) must render outside .tab-bar
    const tabsCode = stripJsComments(SESSION_TABS_TSX);
    const tabBarCloseIdx = tabsCode.indexOf('</div>', tabsCode.indexOf('class="tab-add-btn"'));
    const ctxMenuIdx = tabsCode.indexOf('class="tab-context-menu"');
    const stopOverlayIdx = tabsCode.indexOf('class="ask-dialog-overlay"');
    expect(tabBarCloseIdx).toBeGreaterThan(-1);
    expect(ctxMenuIdx).toBeGreaterThan(tabBarCloseIdx);
    expect(stopOverlayIdx).toBeGreaterThan(tabBarCloseIdx);

    // Deferred cross-origin iframe burial guards (no appendChild reparenting, srcdoc checked before removal)
    const teardownCode = stripJsComments(IFRAME_TEARDOWN_TS);
    expect(teardownCode).toMatch(/new\s+WeakSet\s*<\s*HTMLIFrameElement\s*>/);
    expect(teardownCode).toContain('data-imcodes-iframe-teardown-sink');
    expect(teardownCode).not.toMatch(/sink\.appendChild\s*\(\s*iframe\s*\)/);
    expect(teardownCode).toContain('candidateSink.moveBefore!(iframe, null)');
    expect(teardownCode).toContain("iframe.src = 'about:blank'");
    expect(teardownCode).toMatch(/hadSrcdoc\s*=\s*iframe\.hasAttribute\('srcdoc'\)/);
    expect(teardownCode.indexOf("hasAttribute('srcdoc')")).toBeLessThan(
      teardownCode.indexOf("removeAttribute('srcdoc')"),
    );
    expect(teardownCode).toMatch(/position:fixed;left:-9999px;top:-9999px;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none;contain:strict;/);
    expect(teardownCode).toMatch(/new\s+WeakMap\s*<\s*HTMLIFrameElement,\s*Array<\(\)\s*=>\s*void>\s*>/);
    expect(teardownCode).toMatch(/let\s+remaining\s*=\s*count\s*;/);
    expect(teardownCode).toMatch(/win\.location\.href/);
    expect(teardownCode).toMatch(/win\.location\.origin/);
    const nonSrcFallback = teardownCode.slice(teardownCode.indexOf("srcKind === 'cross-origin-http'"));
    expect(nonSrcFallback.indexOf('win.location.href')).toBeGreaterThan(-1);
    expect(nonSrcFallback.indexOf('win.location.href')).toBeLessThan(
      nonSrcFallback.indexOf("win.location.replace('about:blank')"),
    );
    const appCode = stripJsComments(APP_TSX);
    expect(appCode).toContain('local-web-preview-retire-host');
    expect(appCode).toContain('cloud-docs-retire-host');
    expect(appCode).toContain('useDeferredRetiringItems');
    expect(appCode).toContain('file-preview-retire-host-');
    expect(teardownCode).toContain('lastLiveChildrenRef');
    const cloudDocsCode = stripJsComments(CLOUD_DOCS_PANEL_TSX);
    expect(cloudDocsCode).toContain('useDeferredRetiringItems');
    expect(cloudDocsCode).toContain('cloud-docs-preview-retire-host');
    expect(cloudDocsCode).toContain('previewStageBindingsRef');
    expect(officeCode).toContain('controlsHandleRef.current === handle');

    const busyBodies = findRuleBodies(blocks, '.tab.busy');
    expect(getDeclarationValues(busyBodies, 'isolation').some((v) => /\bisolate\b/i.test(v))).toBe(true);
    expect(getDeclarationValues(busyBodies, 'contain').some((v) => /\blayout\b/i.test(v) && /\bstyle\b/i.test(v))).toBe(true);

    const taskBtnAfterBodies = findRuleBodies(blocks, '.global-task-mode-entry-btn::after');
    expect(getDeclarationValues(taskBtnAfterBodies, 'transform').some((v) => /translateZ\s*\(\s*0(?:px)?\s*\)|translate3d\s*\(/i.test(v))).toBe(true);

    // 5. iOS 26+ outer WKWebView.scrollView edge effects hidden under compile/runtime guards
    expect(APP_DELEGATE_SWIFT).toContain('#if compiler(>=6.2)');
    expect(APP_DELEGATE_SWIFT).toContain('if #available(iOS 26.0, *)');
    expect(APP_DELEGATE_SWIFT).toContain('scrollView.topEdgeEffect.isHidden = true');
    expect(APP_DELEGATE_SWIFT).toContain('scrollView.bottomEdgeEffect.isHidden = true');
    expect(APP_DELEGATE_SWIFT).toContain('scrollView.leftEdgeEffect.isHidden = true');
    expect(APP_DELEGATE_SWIFT).toContain('scrollView.rightEdgeEffect.isHidden = true');
    expect(APP_DELEGATE_SWIFT).toContain('guard Self.shouldLockOuterWebViewScroll(isMacDesktop: Self.currentMacHostFlags().isMacDesktop) else');
  });

  it('keeps 1Hz useNowTicker isolated inside leaf components and out of top-level panes, modals, UsageFooter, and ToolCallRow', () => {
    const sessionPaneCode = stripJsComments(SESSION_PANE_TSX);
    const subSessionWindowCode = stripJsComments(SUB_SESSION_WINDOW_TSX);
    const pinnedPanelTypesCode = stripJsComments(PINNED_PANEL_TYPES_TSX);
    const subSessionBarCode = stripJsComments(SUB_SESSION_BAR_TSX);
    const usageFooterCode = stripJsComments(USAGE_FOOTER_TSX);
    const chatViewCode = stripJsComments(CHAT_VIEW_TSX);

    // Top-level session containers must not subscribe to 1Hz useNowTicker.
    for (const [name, code] of [
      ['SessionPane.tsx', sessionPaneCode],
      ['SubSessionWindow.tsx', subSessionWindowCode],
      ['pinnedPanelTypes.tsx', pinnedPanelTypesCode],
    ] as const) {
      expect(code, `${name} must not call useNowTicker`).not.toMatch(/\buseNowTicker\b/);
      const footerMatch = code.match(/<UsageFooter\b[\s\S]*?\/>/);
      expect(footerMatch, `${name} must render <UsageFooter />`).not.toBeNull();
      expect(footerMatch![0], `${name} <UsageFooter> must pass visible=`).toMatch(/\bvisible\s*=/);
      expect(footerMatch![0], `${name} <UsageFooter> must not pass 1Hz now=`).not.toMatch(/\bnow\s*=/);
    }

    // UsageFooter must tick strictly inside LiveThinkingElapsed (.session-live-status-thinking-sec) gated on visible && nowOverride === undefined.
    const usageFooterBodyStart = usageFooterCode.indexOf('function UsageFooterImpl(');
    const usageFooterBodyEnd = usageFooterCode.indexOf('export const UsageFooter = memo(');
    expect(usageFooterBodyStart).toBeGreaterThan(-1);
    expect(usageFooterBodyEnd).toBeGreaterThan(usageFooterBodyStart);
    const usageFooterBody = usageFooterCode.slice(usageFooterBodyStart, usageFooterBodyEnd);
    expect(usageFooterBody).not.toMatch(/\buseNowTicker\s*\(/);
    expect(usageFooterBody).toContain('<LiveThinkingStatusText');
    expect(usageFooterCode).toContain('session-live-status-thinking-sec');
    expect(usageFooterCode).toContain('<LiveThinkingElapsed');
    expect(usageFooterCode).toContain('getContainedDurationWidth');
    expect(usageFooterCode).toMatch(/useNowTicker\s*\(\s*visible\s*&&\s*nowOverride\s*===\s*undefined\s*\)/);
    expect(chatViewCode).toContain('getContainedDurationWidth');

    // Every 1Hz ticking text leaf must own contain: strict, font-relative width/height, tabular-nums, translateZ(0),
    // and flex/inline-flex display (in iOS 27 WebKit, inline-block/block with contain: strict + translateZ(0) still
    // invalidates the full-screen position: fixed <html> layer on every 1Hz text update).
    const blocks = parseCssBlocks(STYLES_CSS, 'base');
    for (const sel of ['.session-live-status-thinking-sec', '.daemon-details-clock', '.chat-tool-duration.is-running']) {
      const bodies = findRuleBodies(blocks, sel);
      expect(bodies.length, `${sel} CSS rule must exist`).toBeGreaterThan(0);
      expect(getDeclarationValues(bodies, 'display').some((v) => /^(?:inline-)?flex$/i.test(v.trim())), `${sel} must use inline-flex/flex so iOS WebKit does not repaint root <html> on 1Hz ticks`).toBe(true);
      expect(getDeclarationValues(bodies, 'contain').some(isStrictContain), `${sel} must use contain: strict`).toBe(true);
      expect(getDeclarationValues(bodies, 'transform').some((v) => /translateZ\s*\(\s*0(?:px)?\s*\)|translate3d\s*\(/i.test(v)), `${sel} must use translateZ(0)`).toBe(true);
      expect(getDeclarationValues(bodies, 'font-variant-numeric').some((v) => /\btabular-nums\b/i.test(v)), `${sel} must use tabular-nums`).toBe(true);
      expect(getDeclarationValues(bodies, 'width').some((v) => /\d+(?:\.\d+)?(?:ch|em|rem)\b/i.test(v)), `${sel} must use font-relative width`).toBe(true);
      expect(getDeclarationValues(bodies, 'height').some((v) => /\d+(?:\.\d+)?(?:ch|em|rem)\b/i.test(v)), `${sel} must use font-relative height`).toBe(true);
    }

    // Shared .session-live-status-text must NOT apply contain: strict / fixed width / ellipsis clipping.
    const sharedStatusTextBodies = findRuleBodies(blocks, '.session-live-status-text');
    expect(getDeclarationValues(sharedStatusTextBodies, 'contain').some(isStrictContain)).toBe(false);
    expect(getDeclarationValues(sharedStatusTextBodies, 'width')).toHaveLength(0);
    expect(getDeclarationValues(sharedStatusTextBodies, 'text-overflow').some((v) => /\bellipsis\b/i.test(v))).toBe(false);

    // DaemonStatsModal must tick strictly inside DaemonModalLocalClock.
    const modalStart = subSessionBarCode.indexOf('function DaemonStatsModal(');
    const modalEnd = subSessionBarCode.indexOf('export function SubSessionBar(');
    expect(modalStart).toBeGreaterThan(-1);
    expect(modalEnd).toBeGreaterThan(modalStart);
    const modalBody = subSessionBarCode.slice(modalStart, modalEnd);
    expect(modalBody).not.toMatch(/\buseNowTicker\s*\(/);
    expect(modalBody).toContain('<DaemonModalLocalClock');

    // Expanded ToolCallRow in ChatView must reuse LiveToolActivityDuration instead of calling useNowTicker directly.
    const toolRowStart = chatViewCode.indexOf('function ToolCallRow(');
    const toolRowEnd = chatViewCode.indexOf('const ChatEvent = memo(');
    expect(toolRowStart).toBeGreaterThan(-1);
    expect(toolRowEnd).toBeGreaterThan(toolRowStart);
    const toolRowBody = chatViewCode.slice(toolRowStart, toolRowEnd);
    expect(toolRowBody).not.toMatch(/\buseNowTicker\s*\(/);
    expect(toolRowBody).toContain('<LiveToolActivityDuration');
  });

  it('prevents root globalTask/liveActivityHint churn, unpaired 175KB Watch serialization, ChatView rope revisions, and workspace overlap bloat', () => {
    const appCode = stripJsComments(APP_TSX);
    expect(appCode).not.toMatch(/const\s*\[\s*globalTaskSnapshot\s*,[^\]]*\]\s*=\s*useState\b/);
    expect(appCode).not.toMatch(/const\s*\[\s*watchLiveActivityHintVersion\s*,[^\]]*\]\s*=\s*useState\b/);
    expect(appCode).toContain('<GlobalTaskModeEntryButton');

    const watchCode = stripJsComments(WATCH_PROJECTION_TS);
    expect(watchCode).toMatch(/!this\.hasCustomSyncSnapshot\s*&&\s*!this\.isWatchPairedFn\(\)/);

    const chatCode = stripJsComments(CHAT_VIEW_TSX);
    const revStart = chatCode.indexOf('function getRenderedViewRevision(');
    expect(revStart).toBeGreaterThan(-1);
    const revBlock = chatCode.slice(revStart, revStart + 500);
    expect(revBlock).not.toMatch(/\.join\s*\(/);

    const blocks = parseCssBlocks(STYLES_CSS);
    const workspaceBodies = findRuleBodies(blocks, '[data-testid="desktop-workspace-bounds"]');
    expect(workspaceBodies.length).toBeGreaterThan(0);
    expect(getDeclarationValues(workspaceBodies, 'contain').some(isPaintIsolatedContain)).toBe(true);
    expect(getDeclarationValues(workspaceBodies, 'isolation').some((v) => /\bisolate\b/i.test(v))).toBe(true);
  });
});
