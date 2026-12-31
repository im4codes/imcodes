import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { TASK_PAIR_STATUSES, TASK_PAIR_STATUS_FAILED } from '../../shared/task-pair.js';
import { TASK_PAIR_WAIT_KINDS } from '../../shared/task-pair-suspension.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

function* cssStructuralBraces(source: string, start = 0): Generator<{ character: '{' | '}'; index: number }> {
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") quote = character;
    else if (character === '{' || character === '}') yield { character, index };
  }
}

function findBalancedClosingBrace(source: string, open: number): number | undefined {
  let depth = 0;
  for (const brace of cssStructuralBraces(source, open)) {
    if (brace.character === '{') depth += 1;
    else if (depth > 0) depth -= 1;
    if (depth === 0) return brace.index;
  }
  return undefined;
}

function braceDepthAt(source: string, index: number): number {
  let depth = 0;
  for (const brace of cssStructuralBraces(source)) {
    if (brace.index >= index) break;
    depth += brace.character === '{' ? 1 : -1;
  }
  return depth;
}

function extractBalancedAtRuleBlocks(source: string, prelude: RegExp): string[] {
  const flags = `${prelude.flags.replaceAll('g', '').replaceAll('y', '')}g`;
  const matcher = new RegExp(prelude.source, flags);
  const blocks: string[] = [];

  for (let match = matcher.exec(source); match; match = matcher.exec(source)) {
    const open = source.indexOf('{', matcher.lastIndex);
    if (open === -1 || source.slice(matcher.lastIndex, open).trim() !== '') continue;

    const close = findBalancedClosingBrace(source, open);
    if (close !== undefined) blocks.push(source.slice(match.index, close + 1));
  }

  return blocks;
}

function extractDirectStyleRule(block: string, selector: RegExp): string | undefined {
  const flags = `${selector.flags.replaceAll('g', '').replaceAll('y', '')}g`;
  const matcher = new RegExp(selector.source, flags);

  for (let match = matcher.exec(block); match; match = matcher.exec(block)) {
    if (braceDepthAt(block, match.index) !== 1) continue;

    const open = block.indexOf('{', matcher.lastIndex);
    if (open === -1 || block.slice(matcher.lastIndex, open).trim() !== '') continue;
    const close = findBalancedClosingBrace(block, open);
    if (close !== undefined) return block.slice(match.index, close + 1);
  }
  return undefined;
}

/**
 * Style contracts that must NOT regress.
 *
 * jsdom doesn't load stylesheets, so component tests can't observe these
 * rules through computed style. Reading the source file is the only
 * reliable way to assert "this CSS rule still exists" in CI.
 */

describe('styles.css regression contracts', () => {
  const css = readStylesheetWithImports(resolve(__dirname, '../src/styles.css'));
  const builtCssDir = resolve(__dirname, '../dist/assets');
  const builtCss = existsSync(builtCssDir)
    ? readdirSync(builtCssDir).filter((file) => file.endsWith('.css')).map((file) => readFileSync(join(builtCssDir, file), 'utf8')).join('\n')
    : '';
  const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');

  it('keeps online chat node chips green and offline/unknown chips gray', () => {
    const chip = css.match(/\.chat-remote-desktop-chip\s*\{[^}]*\}/)?.[0] ?? '';
    expect(chip).toContain('rgba(16, 185, 129, 0.14)');
    expect(css).toMatch(/\.chat-remote-desktop-chip\.is-offline,\s*\.chat-remote-desktop-chip\.is-unknown\s*\{[^}]*background:\s*rgba\(148, 163, 184, 0\.14\)/);
  });

  it('styles .chat-skill-chip consistently in dark and light themes with wrapping support', () => {
    const lightCss = readStylesheetWithImports(resolve(__dirname, '../src/styles-light.css'));
    const skillChip = css.match(/\.chat-skill-chip\s*\{[^}]*\}/)?.[0] ?? '';
    expect(skillChip).toContain('display: inline-flex');
    expect(skillChip).toContain('max-width: 100%');
    expect(skillChip).toContain('rgba(139, 92, 246, 0.18)');
    expect(css).toMatch(/\.chat-skill-chip-label\s*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(lightCss).toMatch(/html\[data-theme="light"\] \.chat-view:not\(\.chat-view-preview\) \.chat-skill-chip,\s*html\[data-theme="light"\] \.chat-skill-chip\s*\{[^}]*background-color:\s*#f5f3ff/);
  });

  it('styles .chat-alias-ref-chip consistently in dark and light themes and resets wrap chip margins', () => {
    const lightCss = readStylesheetWithImports(resolve(__dirname, '../src/styles-light.css'));
    const aliasChip = css.match(/\.chat-alias-ref-chip\s*\{[^}]*\}/)?.[0] ?? '';
    expect(aliasChip).toContain('display: inline-flex');
    expect(aliasChip).toContain('max-width: 100%');
    expect(aliasChip).toContain('rgba(245, 158, 11, 0.16)');
    expect(css).toMatch(/\.chat-alias-ref-chip-label\s*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/\.chat-remote-desktop-actions-wrap > \.chat-alias-ref-chip\s*\{[^}]*margin:\s*0/);
    expect(lightCss).toMatch(/html\[data-theme="light"\] \.chat-view:not\(\.chat-view-preview\) \.chat-alias-ref-chip,\s*html\[data-theme="light"\] \.chat-alias-ref-chip\s*\{[^}]*background-color:\s*#fffbeb/);
  });

  it('fits the folded section across the mobile grid and gives its active desktop toggle a visible border', () => {
    expect(css).toMatch(/\.server-folded-toggle-wide\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/);
    const foldedMenu = css.match(/\.mobile-server-menu-folded\s*\{[^}]*\}/)?.[0] ?? '';
    expect(foldedMenu).toMatch(/grid-column:\s*1\s*\/\s*-1/);
    expect(foldedMenu).toContain('grid-template-columns: repeat(3, minmax(0, 1fr));');
    expect(foldedMenu).toMatch(/background:[^;]+;/);
    expect(foldedMenu).toMatch(/border-bottom:[^;]+;/);
    expect(css).toMatch(/\.server-icon-folded-toggle\.server-folded-toggle-active\s*\{[^}]*border-color:/);
    expect(css).toMatch(/\.server-ctx-menu\s*\{[^}]*max-height:[^}]*overflow-y:\s*auto/);
  });

  it('retains blocked-window dismissal styles without removed install UI styles', () => {
    expect(css).toContain('.remote-desktop-window-blocked {');
    expect(css).toContain('.remote-desktop-window-blocked-dismiss {');
    expect(css).not.toContain('.remote-desktop-install-entry');
    expect(css).not.toContain('.remote-desktop-install-guide');
    expect(css).not.toContain('.remote-desktop-window-blocked-install');
  });

  it('keeps compact decision copy a native five-line scrollport and contains only overflowing copy', () => {
    const text = css.match(/\.task-pair-decision-copy \.expandable-task-objective-text\s*\{[^}]*\}/)?.[0];
    expect(text).toMatch(/overflow-y:\s*auto/);
    expect(text).toMatch(/user-select:\s*text/);
    const compact = css.match(/\.task-pair-decision-copy \.expandable-task-objective-text\.is-measuring-clamped\s*\{[^}]*\}/)?.[0];
    expect(compact).toMatch(/display:\s*block/);
    expect(compact).toMatch(/max-height:\s*7\.5em/);
    expect(compact).toMatch(/min-height:\s*0/);
    expect(compact).toMatch(/-webkit-line-clamp:\s*unset/);
    const contained = css.match(/\.task-pair-decision-copy\[data-objective-overflow="true"\] \.expandable-task-objective-text\s*\{[^}]*\}/)?.[0];
    expect(contained).toMatch(/overscroll-behavior-y:\s*contain/);
    expect(css).not.toMatch(/\.task-pair-decision-copy \.expandable-task-objective-text\s*\{[^}]*overscroll-behavior[^}]*contain/);
  });

  it('keeps the desktop rail exactly one bottom card wide and its vertical cards compact and scrollable', () => {
    const rootRule = cssWithoutComments.match(/:root\s*\{[^}]*\}/)?.[0];
    expect(rootRule).toMatch(/--subsession-compact-card-width:\s*54px/);

    const bottomCardRule = cssWithoutComments.match(/\.subsession-card\s*\{[^}]*\}/)?.[0];
    expect(bottomCardRule).toMatch(/width:\s*var\(--subsession-compact-card-width\)/);
    expect(bottomCardRule).toMatch(/min-width:\s*var\(--subsession-compact-card-width\)/);

    const hostRule = cssWithoutComments.match(/\.subsession-vertical-rail-host\s*\{[^}]*\}/)?.[0];
    expect(hostRule).toBeTruthy();
    expect(hostRule).toMatch(/display:\s*flex/);
    expect(hostRule).toMatch(/flex:\s*0\s+0\s+var\(--subsession-compact-card-width\)/);
    for (const property of ['width', 'min-width', 'max-width']) {
      expect(hostRule).toMatch(new RegExp(`${property}:\\s*var\\(--subsession-compact-card-width\\)`));
    }
    expect(hostRule).not.toMatch(/position:\s*(fixed|absolute)/);

    const leftRule = cssWithoutComments.match(/\.subsession-vertical-rail-host-left\s*\{[^}]*\}/)?.[0];
    const rightRule = cssWithoutComments.match(/\.subsession-vertical-rail-host-right\s*\{[^}]*\}/)?.[0];
    expect(leftRule).toMatch(/border-right:/);
    expect(rightRule).toMatch(/border-left:/);
    expect(leftRule).not.toMatch(/position:\s*(fixed|absolute)/);
    expect(rightRule).not.toMatch(/position:\s*(fixed|absolute)/);

    const emptySubSessionHostRule = cssWithoutComments.match(/\.subsession-vertical-rail-host:empty\s*\{[^}]*\}/)?.[0];
    expect(emptySubSessionHostRule).toMatch(/display:\s*none/);
    const emptyTeamHostRule = cssWithoutComments.match(/\.team-discussion-rail-host:empty\s*\{[^}]*\}/)?.[0];
    expect(emptyTeamHostRule).toMatch(/display:\s*none/);

    const scrollRule = cssWithoutComments.match(/\.subsession-vertical-rail-scroll\s*\{[^}]*\}/)?.[0];
    expect(scrollRule).toBeTruthy();
    expect(scrollRule).toMatch(/overflow-y:\s*auto/);
    expect(scrollRule).toMatch(/overflow-x:\s*hidden/);
    expect(scrollRule).toMatch(/flex-direction:\s*column/);
    expect(scrollRule).toMatch(/gap:\s*8px/);
    expect(scrollRule).toMatch(/padding:\s*8px\s+6px\s+8px/);

    const railCardRule = cssWithoutComments.match(/\.subsession-card-rail\s*\{[^}]*\}/)?.[0];
    expect(railCardRule).toMatch(/min-height:\s*48px/);
    expect(railCardRule).toMatch(/flex-direction:\s*column/);
    expect(railCardRule).toMatch(/gap:\s*1px/);
    expect(railCardRule).toMatch(/padding:\s*4px\s+1px\s+5px/);

    const mobileBottomCardRule = cssWithoutComments.match(
      /@media\s*\(max-width:\s*640px\)\s*\{\s*\.subsession-card:not\(\.subsession-card-rail\)\s*\{[^}]*\}/,
    )?.[0];
    expect(mobileBottomCardRule).toMatch(/min-height:\s*42px/);
    expect(mobileBottomCardRule).toMatch(/gap:\s*1px/);
    expect(mobileBottomCardRule).toMatch(/padding:\s*2px\s+1px/);

    expect(cssWithoutComments).not.toMatch(/\.subsession-vertical-rail-host\s*\{[^}]*(?:136px|148px)/);
  });

  it('floats compact sub-session sequence badges at bottom-left without increasing card height', () => {
    expect(cssWithoutComments).not.toMatch(/\.subsession-card\.has-seq[^{]*\{[^}]*(?:min-height|padding)/);
    expect(cssWithoutComments).not.toMatch(/\.subsession-card-rail\.has-seq[^{]*\{[^}]*(?:min-height|padding)/);
    const cardRule = cssWithoutComments.match(/\.subsession-card\s*\{[^}]*\}/)?.[0];
    expect(cardRule).toMatch(/overflow:\s*visible/);
    const seqRule = cssWithoutComments.match(/\.subsession-card-seq\s*\{[^}]*\}/)?.[0];
    expect(seqRule).toBeTruthy();
    expect(seqRule).toMatch(/position:\s*absolute/);
    expect(seqRule).toMatch(/bottom:\s*-4px/);
    expect(seqRule).toMatch(/left:\s*-3px/);
    expect(seqRule).toMatch(/pointer-events:\s*none/);
  });

  it('floats the compact Team T subscript at bottom-right symmetrically with seq without increasing card height', () => {
    const teamRule = cssWithoutComments.match(/\.subsession-card-team\s*\{[^}]*\}/)?.[0];
    expect(teamRule).toBeTruthy();
    expect(teamRule).toMatch(/position:\s*absolute/);
    expect(teamRule).toMatch(/bottom:\s*-4px/);
    expect(teamRule).toMatch(/right:\s*-3px/);
    expect(teamRule).toMatch(/font-size:\s*9px/);
    expect(teamRule).toMatch(/font-weight:\s*700/);
    expect(teamRule).toMatch(/line-height:\s*1/);
    expect(teamRule).toMatch(/z-index:\s*3/);
    expect(teamRule).toMatch(/pointer-events:\s*none/);
    expect(teamRule).toMatch(/box-sizing:\s*border-box/);
    expect(teamRule).toMatch(/color:\s*#dbeafe/);
    expect(teamRule).toMatch(/background:/);

    // Top-right share indicator straddles outside the corner border without altering card height or colliding with seq/team/pin
    const shareRule = cssWithoutComments.match(/\.subsession-card\s*>\s*\.share-state-indicator\s*\{[^}]*\}/)?.[0];
    expect(shareRule).toBeTruthy();
    expect(shareRule).toMatch(/position:\s*absolute/);
    expect(shareRule).toMatch(/top:\s*-7px/);
    expect(shareRule).toMatch(/right:\s*-6px/);
    expect(shareRule).toMatch(/z-index:\s*4/);
    expect(shareRule).toMatch(/margin-left:\s*0/);
    expect(shareRule).toMatch(/width:\s*14px/);
    expect(shareRule).toMatch(/height:\s*14px/);
    expect(shareRule).not.toMatch(/top:\s*2px/);
    expect(shareRule).not.toMatch(/right:\s*2px/);

    const barRule = cssWithoutComments.match(/^\.subsession-bar\s*\{[^}]*\}/m)?.[0];
    expect(barRule).toMatch(/padding:\s*10px\s+10px\s+calc\(8px\s*\+\s*env\(safe-area-inset-bottom,\s*0px\)\)/);

    const mobile640Blocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*640px\)/);
    const mobileSubBarBlock = mobile640Blocks.find((b) => b.includes('.subsession-bar'));
    const mobileSubBarRule = extractDirectStyleRule(mobileSubBarBlock!, /\.subsession-bar\s*/);
    expect(mobileSubBarRule).toMatch(/gap:\s*7px/);
    expect(mobileSubBarRule).toMatch(/padding:\s*9px\s+10px\s+4px/);

    const mobileCardBarSubBarRule = cssWithoutComments.match(/\.subcard-bar-mobile\s+\.subsession-bar\s*\{[^}]*\}/)?.[0];
    expect(mobileCardBarSubBarRule).toMatch(/gap:\s*7px/);
    expect(mobileCardBarSubBarRule).toMatch(/padding:\s*9px\s+10px\s+4px/);

    const androidSubBarRule = cssWithoutComments.match(
      /html\[data-native-platform="android"\]\s+\.subsession-bar,\s*html\[data-native-platform="android"\]\s+\.subcard-bar-mobile\s+\.subsession-bar\s*\{[^}]*\}/,
    )?.[0];
    expect(androidSubBarRule).toMatch(/gap:\s*7px/);
    expect(androidSubBarRule).toMatch(/padding:\s*9px\s+9px\s+calc\(4px\s*\+\s*env\(safe-area-inset-bottom,\s*0px\)\)/);

    const bottomCardRule = cssWithoutComments.match(/\.subsession-card\s*\{[^}]*\}/)?.[0];
    expect(bottomCardRule).toMatch(/min-height:\s*54px/);
    expect(bottomCardRule).toMatch(/padding:\s*6px\s+2px\s+9px/);

    const railCardRule = cssWithoutComments.match(/\.subsession-card-rail\s*\{[^}]*\}/)?.[0];
    expect(railCardRule).toMatch(/min-height:\s*48px/);
    expect(railCardRule).toMatch(/padding:\s*4px\s+1px\s+5px/);

    const mobileBottomCardRule = cssWithoutComments.match(
      /@media\s*\(max-width:\s*640px\)\s*\{\s*\.subsession-card:not\(\.subsession-card-rail\)\s*\{[^}]*\}/,
    )?.[0];
    expect(mobileBottomCardRule).toMatch(/min-height:\s*42px/);
    expect(mobileBottomCardRule).toMatch(/padding:\s*2px\s+1px/);

    expect(cssWithoutComments).not.toMatch(/\.subsession-card\.(?:has-team|in-p2p|team)[^{]*\{[^}]*(?:min-height|padding|height)/);
    expect(cssWithoutComments).not.toMatch(/\.subsession-card-rail\.(?:has-team|in-p2p|team)[^{]*\{[^}]*(?:min-height|padding|height)/);
    expect(teamRule).not.toMatch(/(?:^|[;\s{])(?:min-)?height:/);
    // Keep non-button .p2p-tag style intact for cards/tabs/dialogs
    expect(cssWithoutComments).toMatch(/\.p2p-tag\s*\{/);

    // Compact indicator marks sit horizontally centered in one inline-flex row in rail/base cards,
    // and dissolve via display: contents in desktop/mobile bottom bars where marks are corner-pinned.
    const marksRule = cssWithoutComments.match(/\.subsession-card-marks\s*\{[^}]*\}/)?.[0];
    expect(marksRule).toBeTruthy();
    expect(marksRule).toMatch(/display:\s*inline-flex/);
    expect(marksRule).toMatch(/align-items:\s*center/);
    expect(marksRule).toMatch(/justify-content:\s*center/);
    expect(cssWithoutComments).toMatch(/html\s+\.layout\s+\.subsession-card:not\(\.subsession-card-rail\)\s+\.subsession-card-marks\s*\{\s*display:\s*contents;\s*\}/);
    expect(cssWithoutComments).toMatch(/html\s+\.layout\s+\.subsession-card:not\(\.subsession-card-rail\):has\(>\s*\.share-state-indicator\):has\(>\s*\.subsession-card-pin\):has\(\.subcard-running,\s*\.subsession-card-badge\)\s+\.subsession-card-icon/);
  });

  it('keeps the Team discussion rail narrow, in root flex flow, and independently scrollable', () => {
    const rootRule = cssWithoutComments.match(/:root\s*\{[^}]*\}/)?.[0];
    expect(rootRule).toMatch(/--team-discussion-rail-width:\s*clamp\(184px,\s*calc\(var\(--imcodes-ui-vw, 100vw\) \* 0\.17\),\s*220px\)/);

    const hostRule = cssWithoutComments.match(/\.team-discussion-rail-host\s*\{[^}]*\}/)?.[0];
    expect(hostRule).toMatch(/display:\s*flex/);
    expect(hostRule).toMatch(/flex:\s*0\s+0\s+var\(--team-discussion-rail-width\)/);
    expect(hostRule).not.toMatch(/position:\s*(fixed|absolute)/);
    for (const property of ['width', 'min-width', 'max-width']) {
      expect(hostRule).toMatch(new RegExp(`${property}:\\s*var\\(--team-discussion-rail-width\\)`));
    }

    const scrollRule = cssWithoutComments.match(/\.team-discussion-rail-scroll\s*\{[^}]*\}/)?.[0];
    expect(scrollRule).toMatch(/overflow-y:\s*auto/);
    expect(scrollRule).toMatch(/overflow-x:\s*hidden/);
    expect(scrollRule).toMatch(/touch-action:\s*pan-y/);
  });

  it('shows the Skills label on desktop, keeps the mobile control icon-only, and styles mounted skill badges', () => {
    const desktopRule = css.match(/\.shortcut-btn-skills-label\s*\{[^}]*\}/)?.[0];
    expect(desktopRule).toBeTruthy();
    expect(desktopRule).not.toMatch(/display:\s*none/);

    const iconRule = css.match(/\.shortcut-btn-skills-icon\s*\{[^}]*\}/)?.[0];
    expect(iconRule).toBeTruthy();
    expect(iconRule).toMatch(/width:\s*15px/);
    expect(iconRule).toMatch(/height:\s*15px/);

    const mobileRule = css.match(/@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*?\.shortcut-btn-skills-label\s*\{[^}]*\}/)?.[0];
    expect(mobileRule).toBeTruthy();
    expect(mobileRule).toMatch(/display:\s*none/);

    const badgeRule = css.match(/\.mounted-skill-badge\s*\{[^}]*\}/)?.[0];
    expect(badgeRule).toBeTruthy();
  });

  it('never clips the delegation card header and keeps ids secondary on narrow screens', () => {
    // The title and the "from" label wrap at every width. The shared objective
    // component owns the intentional three-line clamp instead of an ellipsis.
    const headRule = cssWithoutComments.match(/\.delegation-reply-card-head\s*\{[^}]*\}/)?.[0];
    expect(headRule).toMatch(/flex-wrap:\s*wrap/);
    const headSpanRule = cssWithoutComments.match(/\.delegation-reply-card-head\s+span\s*\{[^}]*\}/)?.[0];
    expect(headSpanRule).not.toMatch(/white-space:\s*nowrap|text-overflow:\s*ellipsis|overflow:\s*hidden/);
    const titleRule = cssWithoutComments.match(/\.delegation-reply-card-head\s+\.delegation-reply-card-objective\s*\{[^}]*\}/)?.[0];
    expect(titleRule).not.toMatch(/display\s*:|white-space\s*:|text-overflow\s*:|max-height\s*:|overflow(?:-[xy])?\s*:/);
    const peerTitleRule = cssWithoutComments.match(/\.peer-audit-result-objective\s*\{[^}]*\}/)?.[0];
    expect(peerTitleRule).not.toMatch(/display\s*:|white-space\s*:|text-overflow\s*:|max-height\s*:|overflow(?:-[xy])?\s*:/);
    for (const rule of cssWithoutComments.matchAll(/\.supervision-task-console-task-title\s+strong\s*\{[^}]*\}/g)) {
      expect(rule[0]).not.toMatch(/display\s*:|white-space\s*:|text-overflow\s*:|max-height\s*:|overflow(?:-[xy])?\s*:/);
    }
    const objectiveBaseRule = cssWithoutComments.match(/\.expandable-task-objective-text\s*\{[^}]*\}/)?.[0];
    expect(objectiveBaseRule).toMatch(/display:\s*-webkit-box/);
    expect(objectiveBaseRule).toMatch(/white-space:\s*pre-line/);
    expect(objectiveBaseRule).toMatch(/overflow-wrap:\s*break-word/);
    const objectiveRule = cssWithoutComments.match(/\.expandable-task-objective-text\.is-clamped,[\s\S]*?\{[^}]*\}/)?.[0];
    expect(objectiveRule).toMatch(/-webkit-line-clamp:\s*3/);
    const multilineRule = cssWithoutComments.match(/\.expandable-task-objective-text\.is-clamped\.is-multiline\s*\{[^}]*\}/)?.[0];
    expect(multilineRule).toMatch(/min-height:\s*2\.7em/);
    const metaRule = cssWithoutComments.match(/\.delegation-reply-card-meta\s*\{[^}]*\}/)?.[0];
    expect(metaRule).toMatch(/flex-wrap:\s*wrap/);
    const verdictRule = cssWithoutComments.match(/\.delegation-reply-card-head\s+\.delegation-reply-verdict\s*\{[^}]*\}/)?.[0];
    expect(verdictRule).toMatch(/white-space:\s*nowrap/);
    const idsRule = cssWithoutComments.match(/\.delegation-reply-task-ids\s*\{[^}]*\}/)?.[0];
    expect(idsRule).toMatch(/font-size:\s*9px/);
    const idItemRule = cssWithoutComments.match(/\.delegation-reply-task-ids\s*>\s*span:not\(\[aria-hidden\]\)\s*\{[^}]*\}/)?.[0];
    expect(idItemRule).toMatch(/min-width:\s*0/);

    const mobileBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*640px\)/);
    const mobileBlock = mobileBlocks.find((block) => block.includes('.delegation-reply-task'));
    expect(mobileBlock).toBeTruthy();
    expect(extractDirectStyleRule(mobileBlock!, /\.delegation-reply-task\s*/)).toMatch(/flex-direction:\s*column/);
  });

  it('keeps remote desktop file window controls compact and horizontal', () => {
    const actionsRule = css.match(/\.remote-desktop-file-drawer \.remote-desktop-file-drawer-actions\s*\{[^}]*\}/)?.[0];
    expect(actionsRule).toMatch(/display:\s*flex/);
    const controlRule = css.match(/\.remote-desktop-file-drawer \.remote-desktop-file-control\s*\{[^}]*\}/)?.[0];
    expect(controlRule).toMatch(/width:\s*30px/);
    expect(controlRule).toMatch(/height:\s*30px/);
    expect(controlRule).toMatch(/border-radius:\s*999px/);
  });

  it('keeps the mobile remote desktop file manager viewport-bound and in document flow', () => {
    const mobileStart = css.indexOf('@media (max-width: 720px)');
    const mobileEnd = css.indexOf('@media (max-height: 520px)', mobileStart);
    const mobileBlock = mobileStart >= 0 && mobileEnd > mobileStart
      ? css.slice(mobileStart, mobileEnd)
      : '';
    expect(mobileBlock).toBeTruthy();

    // The guarantee is unchanged -- bounded to the visible area, and laid out
    // in document flow. It is back on one element: the drawer covers the
    // remote desktop panel directly (`position: absolute; inset: 0`) instead
    // of being the content of a floating window that owned its own geometry.
    const desktopRule = css.match(/\n\.remote-desktop-file-drawer\s*\{[^}]*\}/)?.[0];
    expect(desktopRule, 'the drawer must bound itself to the panel').toBeTruthy();
    expect(desktopRule).toMatch(/position:\s*absolute/);
    expect(desktopRule).toMatch(/inset:\s*0/);

    const drawerRule = mobileBlock.match(/\.remote-desktop-file-drawer\s*\{[^}]*\}/)?.[0];
    expect(drawerRule).toMatch(/display:\s*block/);
    expect(drawerRule).toMatch(/overflow:\s*auto/);
    const explorerRule = mobileBlock.match(/\.remote-desktop-file-explorer\s*\{[^}]*\}/)?.[0];
    expect(explorerRule).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\)/);
    const queueRule = mobileBlock.match(/\.remote-desktop-transfer-queue\s*\{[^}]*\}/)?.[0];
    expect(queueRule).toMatch(/margin-top:\s*11px/);
  });

  it('keeps the remote desktop clipboard actions compact', () => {
    const rule = css.match(/\.remote-desktop-toolbar \.remote-desktop-clipboard-switch button\s*\{[^}]*\}/)?.[0];
    expect(rule).toBeTruthy();
    expect(rule).toMatch(/min-height:\s*30px/);
    expect(rule).toMatch(/padding:\s*4px 7px/);
    expect(rule).toMatch(/font-size:\s*11\.5px/);
  });

  it('keeps feature announcements visible and dismissible on desktop and mobile', () => {
    const announcementRule = css.match(/\.feature-announcement\s*\{[^}]*\}/)?.[0];
    expect(announcementRule).toBeTruthy();
    expect(announcementRule).toMatch(/position:\s*fixed/);
    expect(announcementRule).toMatch(/z-index:\s*10004/);
    expect(announcementRule).not.toMatch(/display:\s*none/);

    const dismissRule = css.match(/\.feature-announcement-dismiss\s*\{[^}]*\}/)?.[0];
    expect(dismissRule).toBeTruthy();
    expect(dismissRule).toMatch(/cursor:\s*pointer/);
  });

  it('keeps pinned messages as a compact titlebar counter with an overlay list', () => {
    const barRule = css.match(/\.message-pins-bar\s*\{[^}]*\}/)?.[0];
    expect(barRule).toBeTruthy();
    expect(barRule).toMatch(/display:\s*inline-flex/);
    expect(barRule).not.toMatch(/margin:/);

    const triggerRule = css.match(/\.message-pins-summary\s*\{[^}]*\}/)?.[0];
    expect(triggerRule).toBeTruthy();
    expect(triggerRule).toMatch(/height:\s*24px/);
    expect(triggerRule).toMatch(/width:\s*auto/);

    const panelRule = css.match(/\.message-pins-panel\s*\{[^}]*\}/)?.[0];
    expect(panelRule).toBeTruthy();
    expect(panelRule).toMatch(/position:\s*absolute/);
  });

  it('uses half the desktop viewport and full mobile width for pinned-message previews', () => {
    const previewRule = css.match(/\.zoom-text-dialog-message-preview\s*\{[^}]*\}/)?.[0];
    expect(previewRule).toBeTruthy();
    expect(previewRule).toMatch(/width:\s*min\(calc\(var\(--imcodes-ui-vw, 100vw\) \* 0\.5\),\s*calc\(var\(--imcodes-ui-vw, 100vw\) - 24px\)\)/);

    const mobileRule = css.match(/@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*?\.zoom-text-dialog-message-preview\s*\{[^}]*\}/)?.[0];
    expect(mobileRule).toBeTruthy();
    expect(mobileRule).toMatch(/width:\s*calc\(var\(--imcodes-ui-vw, 100vw\) - 16px\)/);

    const mobileActionsRule = css.match(/@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?\.zoom-text-dialog-message-preview \.zoom-text-actions\s*\{[^}]*\}/)?.[0];
    expect(mobileActionsRule).toBeTruthy();
    expect(mobileActionsRule).toMatch(/flex-direction:\s*row/);
    expect(mobileActionsRule).toMatch(/flex-wrap:\s*nowrap/);

    const mobileButtonRule = css.match(/@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?\.zoom-text-dialog-message-preview \.zoom-text-btn\s*\{[^}]*\}/)?.[0];
    expect(mobileButtonRule).toBeTruthy();
    expect(mobileButtonRule).toMatch(/flex:\s*1\s+1\s+0/);
    expect(mobileButtonRule).toMatch(/width:\s*auto/);
  });

  it('keeps delegation replies readable by scrolling after ten lines instead of clipping text', () => {
    const cardRule = cssWithoutComments.match(/\.delegation-reply-card\s*\{[^}]*\}/)?.[0];
    expect(cardRule).toBeTruthy();
    expect(cardRule).toMatch(/flex:\s*0\s+0\s+auto/);

    const bodyRule = cssWithoutComments.match(/\.delegation-reply-card-body\s*\{[^}]*\}/)?.[0];
    expect(bodyRule).toBeTruthy();
    expect(bodyRule).toMatch(/font-size:\s*12px/);
    expect(bodyRule).toMatch(/line-height:\s*1\.5/);
    expect(bodyRule).toMatch(/max-height:\s*calc\(1\.5em \* 10\)/);
    expect(bodyRule).toMatch(/overflow-y:\s*auto/);
    expect(bodyRule).not.toMatch(/overscroll-behavior/);
  });

  it('gives trusted delegation verdicts restrained accessible state styling across interaction and viewport modes', () => {
    const passRule = cssWithoutComments.match(/\.delegation-reply-card--pass\s*\{[^}]*\}/)?.[0];
    const reworkRule = cssWithoutComments.match(/\.delegation-reply-card--rework\s*\{[^}]*\}/)?.[0];
    expect(passRule).toMatch(/--delegation-verdict-rgb:\s*34,\s*197,\s*94/);
    expect(reworkRule).toMatch(/--delegation-verdict-rgb:\s*239,\s*68,\s*68/);

    const stateRule = cssWithoutComments.match(/\.delegation-reply-card\[data-verdict\]\s*\{[^}]*\}/)?.[0];
    expect(stateRule).toMatch(/border-color:\s*rgba\(var\(--delegation-verdict-rgb\)/);
    expect(stateRule).toMatch(/box-shadow:\s*inset/);

    expect(cssWithoutComments).toMatch(/\.delegation-reply-card\[data-verdict\]:hover/);
    expect(cssWithoutComments).toMatch(/\.delegation-reply-card\[data-verdict\]\.chat-highlight\s*\{/);

    const mobileRule = extractBalancedAtRuleBlocks(
      cssWithoutComments,
      /@media\s*\(\s*max-width\s*:\s*640px\s*\)/,
    ).map((block) => extractDirectStyleRule(block, /\.delegation-reply-card\[data-verdict\]/))
      .find((rule) => rule !== undefined);
    expect(mobileRule, 'the verdict card mobile rule must live directly in the 640px media block').toBeTruthy();
    expect(mobileRule).toMatch(/padding:\s*9px\s+10px/);

    const lightRule = extractBalancedAtRuleBlocks(
      cssWithoutComments,
      /@media\s*\(\s*prefers-color-scheme\s*:\s*light\s*\)/,
    ).map((block) => extractDirectStyleRule(block, /\.delegation-reply-card\[data-verdict\]/))
      .find((rule) => rule !== undefined);
    expect(lightRule, 'the verdict card light rule must live directly in the light-scheme media block').toBeTruthy();

    const reducedMotionRule = extractBalancedAtRuleBlocks(
      cssWithoutComments,
      /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/,
    ).map((block) => extractDirectStyleRule(block, /\.delegation-reply-card\[data-verdict\]::before/))
      .find((rule) => rule !== undefined);
    expect(
      reducedMotionRule,
      'the verdict scan-line rule must live directly in the reduced-motion media block',
    ).toBeTruthy();
    expect(reducedMotionRule).toMatch(/animation:\s*none/);
  });

  it('extracts repeated media blocks without leaking through nested or wrong media', () => {
    const fixture = `
      @media (max-width: 640px) {
        @supports (display: grid) { .target { color: red; } }
      }
      @media (max-width: 640px) and (orientation: portrait) { .target { color: blue; } }
      @media (max-width: 641px) { .target { color: orange; } }
      @media (max-width: 640px) { .target { color: green; } }
    `;
    const blocks = extractBalancedAtRuleBlocks(fixture, /@media\s*\(\s*max-width\s*:\s*640px\s*\)/);
    expect(blocks).toHaveLength(2);
    expect(extractDirectStyleRule(blocks[0]!, /\.target/)).toBeUndefined();
    expect(extractDirectStyleRule(blocks[1]!, /\.target/)).toMatch(/color:\s*green/);
    expect(blocks.join('\n')).not.toContain('color: blue');
    expect(blocks.join('\n')).not.toContain('color: orange');
  });

  it('ignores structural braces and escaped quotes inside CSS strings', () => {
    const fixture = `
      @media (max-width: 640px) {
        .quoted-brace::before { content: "escaped \\" quote then }"; }
        .after-quoted-brace { color: purple; }
      }
    `;
    const blocks = extractBalancedAtRuleBlocks(fixture, /@media\s*\(\s*max-width\s*:\s*640px\s*\)/);
    expect(blocks).toHaveLength(1);
    expect(extractDirectStyleRule(blocks[0]!, /\.after-quoted-brace/)).toMatch(/color:\s*purple/);
  });

  it('.chat-view-preview must NOT be a scroll container', () => {
    // User reported: card chat history flickers / oscillates infinitely
    // near the bottom at certain heights — only resolves after manual
    // scroll. Root cause: BOTH `.subcard-preview` (outer) and `.chat-view`
    // (inner, default `overflow-y: auto`) were independent scroll
    // containers. ChatView's preview-mode auto-follow wrote scrollTop on
    // the inner, while SubSessionCard.forceFollowLatest wrote scrollTop on
    // the outer. Near the bottom each layout shift desynchronized the two
    // and they fought infinitely.
    //
    // Fix: `.chat-view-preview` (the class added when ChatView is in
    // preview mode, used by SubSessionCard) must use `overflow: visible`
    // so the outer `.subcard-preview` is the only scroll surface. This
    // test pins the contract.
    const previewRule = css.match(/\.chat-view-preview\s*\{[^}]*\}/);
    expect(previewRule).not.toBeNull();
    expect(previewRule![0]).toMatch(/overflow-y:\s*visible/);
    // Defensive: also reject any `overflow-y: auto/scroll` slipping in.
    expect(previewRule![0]).not.toMatch(/overflow-y:\s*(auto|scroll)/);
  });

  it('.subcard-preview must remain the (only) scroll container for sub-session cards', () => {
    const subcardRule = css.match(/\.subcard-preview\s*\{[^}]*\}/);
    expect(subcardRule).not.toBeNull();
    expect(subcardRule![0]).toMatch(/overflow-y:\s*auto/);
  });

  it('.chat-view locks touch-action to pan-y and contains vertical/horizontal overscroll to prevent outer WKWebView jitter', () => {
    const rootResetRule = cssWithoutComments.match(/html,\s*body,\s*#app\s*\{[^}]*\}/)?.[0] ?? '';
    expect(rootResetRule).toMatch(/overscroll-behavior:\s*none/);
    const sidebarBodyRule = cssWithoutComments.match(/\.mobile-sidebar-body\s*\{[^}]*\}/)?.[0] ?? '';
    expect(sidebarBodyRule).toMatch(/overscroll-behavior-y:\s*contain/);
    const chatViewRule = cssWithoutComments.match(/\.chat-view\s*\{[^}]*\}/)?.[0] ?? '';
    expect(chatViewRule).toMatch(/overscroll-behavior-x:\s*none/);
    expect(chatViewRule).toMatch(/overscroll-behavior-y:\s*contain/);
    expect(chatViewRule).toMatch(/touch-action:\s*pan-y/);
  });

  it('keeps collapsed tool hover peeks above sub-session windows without covering modal overlays', () => {
    const rule = cssWithoutComments.match(/\.chat-tool-peek\s*\{[^}]*\}/)?.[0];
    expect(rule).toBeTruthy();
    const zIndex = Number(rule?.match(/z-index:\s*(\d+)/)?.[1]);
    expect(zIndex).toBeGreaterThan(7000);
    expect(zIndex).toBeLessThan(10050);
  });

  it('keeps the expanded tool fold header visible while its details scroll', () => {
    const foldRule = css.match(/\.chat-tool-block-fold\s*\{[^}]*\}/);
    expect(foldRule).not.toBeNull();
    expect(foldRule![0]).toMatch(/width:\s*100%/);
    expect(foldRule![0]).not.toMatch(/900px/);

    const expandedHeaderRule = css.match(/\.chat-tool-block-fold\.is-expanded \.chat-tool-fold-header\s*\{[^}]*\}/);
    expect(expandedHeaderRule).not.toBeNull();
    expect(expandedHeaderRule![0]).toMatch(/position:\s*sticky/);
    expect(expandedHeaderRule![0]).toMatch(/top:\s*0/);
    expect(expandedHeaderRule![0]).toMatch(/z-index:\s*3/);
    expect(expandedHeaderRule![0]).not.toMatch(/white-space:\s*nowrap/);

    const continuationRule = css.match(/\.chat-tool-fold-continuation\s*\{[^}]*\}/);
    expect(continuationRule).not.toBeNull();
    expect(continuationRule![0]).toMatch(/white-space:\s*pre-wrap/);
    expect(continuationRule![0]).toMatch(/word-break:\s*break-word/);

    const collapsedContinuationRule = css.match(/\.chat-tool-block-fold\.is-collapsed \.chat-tool-fold-continuation\s*\{[^}]*\}/);
    expect(collapsedContinuationRule).not.toBeNull();
    expect(collapsedContinuationRule![0]).toMatch(/display:\s*none/);
  });

  it('keeps collapsed tool rows horizontally scrollable without a visible scrollbar', () => {
    const collapsedRowsRule = css.match(
      /\.chat-tool-block-fold\.is-collapsed \.chat-tool-command-row,\s*\.chat-tool-block-fold\.is-collapsed \.chat-tool-result-row,\s*\.chat-tool-block-fold\.is-collapsed \.chat-tool-result-preview\s*\{[^}]*\}/,
    );
    expect(collapsedRowsRule).not.toBeNull();
    expect(collapsedRowsRule![0]).toMatch(/overflow-x:\s*auto/);
    expect(collapsedRowsRule![0]).toMatch(/scrollbar-width:\s*none/);

    const webkitScrollbarRule = css.match(
      /\.chat-tool-block-fold\.is-collapsed \.chat-tool-command-row::\-webkit-scrollbar,\s*\.chat-tool-block-fold\.is-collapsed \.chat-tool-result-row::\-webkit-scrollbar,\s*\.chat-tool-block-fold\.is-collapsed \.chat-tool-result-preview::\-webkit-scrollbar\s*\{[^}]*\}/,
    );
    expect(webkitScrollbarRule).not.toBeNull();
    expect(webkitScrollbarRule![0]).toMatch(/display:\s*none/);
    expect(webkitScrollbarRule![0]).toMatch(/height:\s*0/);
  });

  it('pins tool-call metadata (status/duration/time) and switches collapsed header to 2 rows on mobile without clipping result previews', () => {
    const topLevelCss = `{\n${cssWithoutComments}\n}`;
    const metaRule = extractDirectStyleRule(topLevelCss, /\.chat-tool-meta\s*/) ?? '';
    expect(metaRule).toMatch(/flex:\s*0 0 auto/);
    expect(metaRule).toMatch(/margin-left:\s*auto/);
    expect(metaRule).toMatch(/white-space:\s*nowrap/);

    const headerRule = cssWithoutComments.match(/^\.chat-tool-fold-header\s*\{[^}]*\}/m)?.[0] ?? '';
    expect(headerRule).toMatch(/display:\s*flex/);
    expect(headerRule).toMatch(/min-width:\s*0/);

    const inputSlotRule =
      extractDirectStyleRule(
        topLevelCss,
        /\.chat-tool-fold-header > \.chat-tool-input,\s*\.chat-tool-result-row > \.chat-tool-output,\s*\.chat-tool-result-row > \.chat-tool-error\s*/,
      ) ?? '';
    expect(inputSlotRule).toMatch(/flex:\s*1 1 auto/);
    expect(inputSlotRule).toMatch(/min-width:\s*0/);

    const mobile640 = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*640px\)/).join('\n');
    expect(mobile640).toMatch(
      /\.chat-tool-block-fold\.is-collapsed \.chat-tool-block-fold-content\s*\{[^}]*max-height:\s*max\(96px,\s*7\.2em\)/,
    );
    expect(mobile640).toMatch(/\.chat-tool-fold-header\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(mobile640).toMatch(
      /\.chat-tool-command-row > \.chat-tool-input,\s*\.chat-tool-result-row > \.chat-tool-output,\s*\.chat-tool-result-row > \.chat-tool-error\s*\{[^}]*order:\s*4[^}]*flex:\s*1 0 100%/s,
    );
  });

  it('keeps the desktop composer target compact in the Stop toolbar and truncates long session names', () => {
    const bubbleRule = css.match(/\.controls-target-bubble\s*\{[^}]*\}/);
    expect(bubbleRule).not.toBeNull();
    expect(bubbleRule![0]).toMatch(/position:\s*relative/);
    expect(bubbleRule![0]).toMatch(/height:\s*28px/);
    expect(bubbleRule![0]).toMatch(/box-sizing:\s*border-box/);
    expect(bubbleRule![0]).not.toMatch(/bottom:/);
    expect(bubbleRule![0]).toMatch(/overflow:\s*hidden/);

    const nameRule = css.match(/\.controls-target-name\s*\{[^}]*\}/);
    expect(nameRule).not.toBeNull();
    expect(nameRule![0]).toMatch(/min-width:\s*0/);
    expect(nameRule![0]).toMatch(/text-overflow:\s*ellipsis/);
    expect(nameRule![0]).toMatch(/white-space:\s*nowrap/);
  });

  it('joins consecutive assistant text cards without blue separator lines', () => {
    const assistantRule = css.match(/\.chat-assistant\s*\{[^}]*\}/);
    const precedingRule = css.match(/\.chat-assistant:has\(\+ \.chat-assistant\)\s*\{[^}]*\}/);
    const followingRule = css.match(/\.chat-assistant \+ \.chat-assistant\s*\{[^}]*\}/);

    expect(assistantRule?.[0]).toMatch(/border:\s*0/);
    expect(precedingRule?.[0]).toMatch(/margin-bottom:\s*0/);
    expect(precedingRule?.[0]).toMatch(/border-bottom-left-radius:\s*0/);
    expect(followingRule?.[0]).toMatch(/margin-top:\s*-2px/);
    expect(followingRule?.[0]).toMatch(/border-top-left-radius:\s*0/);
  });

  it('visually distinguishes P2P direct uploads from relay uploads', () => {
    const directBadgeRule = css.match(/\.composer-upload-transport-direct\s*\{[^}]*\}/);
    const relayBadgeRule = css.match(/\.composer-upload-transport-falling_back,\s*\.composer-upload-transport-relay,\s*\.composer-upload-transport-recovering\s*\{[^}]*\}/);
    const directProgressRule = css.match(/\.composer-upload-row-direct \.composer-upload-progress-fill\s*\{[^}]*\}/);
    const relayProgressRule = css.match(/\.composer-upload-row-falling_back \.composer-upload-progress-fill,\s*\.composer-upload-row-relay \.composer-upload-progress-fill,\s*\.composer-upload-row-recovering \.composer-upload-progress-fill\s*\{[^}]*\}/);

    expect(directBadgeRule?.[0]).toMatch(/color:\s*#86efac/);
    expect(relayBadgeRule?.[0]).toMatch(/color:\s*#fcd34d/);
    expect(directProgressRule?.[0]).toMatch(/#4ade80/);
    expect(relayProgressRule?.[0]).toMatch(/#fbbf24/);
  });

  it('keeps long download rows constrained while preserving right-side metadata and actions', () => {
    const rowRule = css.match(/\.download-transfer-row\s*\{[^}]*\}/)?.[0];
    expect(rowRule).toBeTruthy();
    expect(rowRule).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)\s+max-content/);
    expect(rowRule).toMatch(/min-width:\s*0/);
    expect(rowRule).toMatch(/max-width:\s*100%/);

    const headingRule = css.match(/\.download-transfer-row-heading,\s*\.download-transfer-status-line\s*\{[^}]*\}/)?.[0];
    expect(headingRule).toBeTruthy();
    expect(headingRule).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)\s+max-content/);

    const leadingNameRule = css.match(/\.download-transfer-name-leading\s*\{[^}]*\}/)?.[0];
    expect(leadingNameRule).toBeTruthy();
    expect(leadingNameRule).toMatch(/text-overflow:\s*ellipsis/);

    const listRule = css.match(/\.download-transfer-list\s*\{[^}]*\}/)?.[0];
    expect(listRule).toBeTruthy();
    expect(listRule).toMatch(/overflow-x:\s*hidden/);
  });

  it('does not reserve mobile screen space for a redundant right-click helper', () => {
    expect(css).not.toMatch(/\.remote-desktop-touch-right-button/);
  });

  it('keeps the touch-mode ring and its cursor marker touch-only, unlike mouse mode\'s always-shown marker', () => {
    const ringDesktopRule = css.match(/\.remote-desktop-touch-ring\s*\{[^}]*\}/)?.[0];
    expect(ringDesktopRule).toBeTruthy();
    expect(ringDesktopRule).toMatch(/display:\s*none/);
    const ringCoarseRule = css.match(
      /@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\.remote-desktop-touch-ring\s*\{[^}]*\}/,
    )?.[0];
    expect(ringCoarseRule).toBeTruthy();
    expect(ringCoarseRule).toMatch(/display:\s*block/);

    // The marker is shared with mouse mode's own, always-visible use of the
    // base class -- only this specific modifier combination is gated.
    const markerDesktopRule = css.match(
      /\.remote-desktop-virtual-pointer\.is-touch-ring-marker\s*\{[^}]*\}/,
    )?.[0];
    expect(markerDesktopRule).toBeTruthy();
    expect(markerDesktopRule).toMatch(/display:\s*none/);
    const markerCoarseRule = css.match(
      /@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\.remote-desktop-virtual-pointer\.is-touch-ring-marker\s*\{[^}]*\}/,
    )?.[0];
    expect(markerCoarseRule).toBeTruthy();
    expect(markerCoarseRule).toMatch(/display:\s*block/);
  });

  it('fits portrait videos by available preview height without stretching them to full width', () => {
    const videoContainerRule = css.match(/\.fb-preview-video\s*\{[^}]*\}/);
    expect(videoContainerRule).not.toBeNull();
    expect(videoContainerRule![0]).toMatch(/height:\s*100%/);
    expect(videoContainerRule![0]).toMatch(/box-sizing:\s*border-box/);

    const videoRule = css.match(/\.fb-preview-video video\s*\{[^}]*\}/);
    expect(videoRule).not.toBeNull();
    expect(videoRule![0]).toMatch(/width:\s*auto/);
    expect(videoRule![0]).toMatch(/height:\s*100%/);
    expect(videoRule![0]).toMatch(/max-width:\s*100%/);
    expect(videoRule![0]).toMatch(/max-height:\s*100%/);
    expect(videoRule![0]).toMatch(/object-fit:\s*contain/);
    expect(videoRule![0]).not.toMatch(/[;{]\s*width:\s*100%/);

    const fileBrowser = readFileSync(resolve(__dirname, '../src/components/FileBrowser.tsx'), 'utf8');
    const videoElement = fileBrowser.match(/<video[\s\S]*?>/);
    expect(videoElement).not.toBeNull();
    expect(videoElement![0]).not.toContain('style=');
  });

  it('stacks the existing Agents panel in narrow sub-session previews', () => {
    const previewSplitRule = css.match(/\.subcard-preview \.chat-view-wrap\.chat-split\s*\{[^}]*\}/);
    expect(previewSplitRule).not.toBeNull();
    expect(previewSplitRule![0]).toMatch(/flex-direction:\s*column\s*!important/);

    const previewAgentsRule = css.match(/\.subcard-preview \.chat-sdk-agents-panel\s*\{[^}]*\}/);
    expect(previewAgentsRule).not.toBeNull();
    expect(previewAgentsRule![0]).toMatch(/width:\s*100%\s*!important/);
    expect(previewAgentsRule![0]).toMatch(/min-width:\s*0/);
    expect(previewAgentsRule![0]).toMatch(/max-height:\s*min\(42%,\s*120px\)/);
    expect(previewAgentsRule![0]).toMatch(/border-top:\s*1px solid #334155/);
  });

  it('sub-session accents stay on card/button top borders and window full borders', () => {
    const cardRule = css.match(/\.subcard\s*\{[^}]*\}/);
    expect(cardRule).not.toBeNull();
    expect(cardRule![0]).toMatch(/border-top:\s*3px solid var\(--subsession-accent-color/);

    const collapsedButtonRule = css.match(/\.subsession-card\s*\{[^}]*\}/);
    expect(collapsedButtonRule).not.toBeNull();
    expect(collapsedButtonRule![0]).toMatch(/border-top:\s*3px solid var\(--subsession-accent-color/);

    const windowRule = css.match(/\.subsession-window\s*\{[^}]*\}/);
    expect(windowRule).not.toBeNull();
    expect(windowRule![0]).toMatch(/border:\s*1px solid var\(--subsession-accent-color/);
    expect(windowRule![0]).toMatch(/border-radius:\s*14px/);

    const headerRule = css.match(/\.subsession-header\s*\{[^}]*\}/);
    expect(headerRule).not.toBeNull();
    expect(headerRule![0]).toMatch(/border-top-left-radius:\s*inherit/);
    expect(headerRule![0]).toMatch(/border-top-right-radius:\s*inherit/);

    const maximizedWindowRule = css.match(/\.subsession-window-maximized\s*\{[^}]*\}/);
    expect(maximizedWindowRule).not.toBeNull();
    expect(maximizedWindowRule![0]).toMatch(/border:\s*2px solid var\(--subsession-accent-color/);
  });

  it('active brain session tab keeps a 2px purple bottom border (consistent with other active windows)', () => {
    const activeBrainRule = css.match(/\.tab\.brain\.active\s*\{[^}]*\}/);
    expect(activeBrainRule).not.toBeNull();
    expect(activeBrainRule![0]).not.toMatch(/border-top-color:\s*transparent/);
    expect(activeBrainRule![0]).toMatch(/border-color:\s*rgba\(192,\s*132,\s*252,\s*0\.86\)/);
    expect(activeBrainRule![0]).toMatch(/border-bottom-color:\s*#a78bfa/);
    expect(activeBrainRule![0]).toMatch(/border-bottom-width:\s*2px/);
  });

  it('tab alert keyframes preserve base tab borders at 0% and 100% endpoints and pulse red at 50%', () => {
    const tabAlertRule = css.match(/@keyframes tab-alert[^{]*\{[^\n]*\}/);
    expect(tabAlertRule).not.toBeNull();
    expect(tabAlertRule![0]).not.toMatch(/0%[^}]*border-color:\s*transparent/);
    expect(tabAlertRule![0]).not.toMatch(/100%[^}]*border-color:\s*transparent/);
    expect(tabAlertRule![0]).toMatch(/50%\s*\{[^}]*border-color:\s*#ef4444/);

    const tabAlertActiveRule = css.match(/@keyframes tab-alert-active[^{]*\{[^\n]*\}/);
    expect(tabAlertActiveRule).not.toBeNull();
    expect(tabAlertActiveRule![0]).not.toMatch(/0%[^}]*border-color:\s*#3b82f6/);
    expect(tabAlertActiveRule![0]).not.toMatch(/100%[^}]*border-color:\s*#3b82f6/);
    expect(tabAlertActiveRule![0]).not.toMatch(/\bbackground\s*:/);
    expect(tabAlertActiveRule![0]).toMatch(/50%\s*\{[^}]*var\(--tab-active-crown\)/);
    expect(tabAlertActiveRule![0]).toMatch(/50%\s*\{[^}]*border-color:\s*#ef4444/);
  });

  it('ctx live-status robot avatar stays legible without changing the compact footer layout', () => {
    const robotRule = css.match(/\.session-live-status-robot-avatar\s*\{[^}]*\}/);
    expect(robotRule).not.toBeNull();
    expect(robotRule![0]).toMatch(/width:\s*16px/);
    expect(robotRule![0]).toMatch(/height:\s*16px/);

    const scaledRobotRule = css.match(/\.session-live-status-emoji\.robot\.session-live-status-robot-avatar\s*\{[^}]*\}/);
    expect(scaledRobotRule).not.toBeNull();
    expect(scaledRobotRule![0]).not.toMatch(/scale\(1\.125\)/);
  });

  it('P2P dropdown rounds selector uses a blue background with green borders', () => {
    const selectorRule = css.match(/\.menu-dropdown-p2p \.p2p-dropdown-rounds\s*\{[^}]*\}/);
    expect(selectorRule).not.toBeNull();
    expect(selectorRule![0]).toMatch(/background:\s*linear-gradient\([^;]*rgba\(29,\s*78,\s*216/);
    expect(selectorRule![0]).toMatch(/border:\s*1px solid #22c55e/);

    const roundButtonRule = css.match(/\.p2p-dropdown-round\s*\{[^}]*\}/);
    expect(roundButtonRule).not.toBeNull();
    expect(roundButtonRule![0]).toMatch(/background:\s*rgba\(30,\s*64,\s*175/);
    expect(roundButtonRule![0]).toMatch(/border:\s*1px solid rgba\(34,\s*197,\s*94/);
  });

  it('active Auto supervision uses an orbiting sci-fi ring with distinct audit colors', () => {
    const activeRule = css.match(/\.shortcut-btn-auto-active::before\s*\{[^}]*\}/);
    expect(activeRule).not.toBeNull();
    expect(activeRule![0]).toMatch(/conic-gradient\(/);
    expect(activeRule![0]).toMatch(/animation:\s*shortcut-btn-auto-orbit/);

    const supervisedRule = css.match(/\.shortcut-btn-auto-supervised\s*\{[^}]*\}/);
    const auditRule = css.match(/\.shortcut-btn-auto-audit\s*\{[^}]*\}/);
    expect(supervisedRule?.[0]).toMatch(/#22d3ee/);
    expect(supervisedRule?.[0]).toMatch(/#34d399/);
    expect(auditRule?.[0]).toMatch(/#c084fc/);
    expect(auditRule?.[0]).toMatch(/#f59e0b/);

    expect(cssWithoutComments).toMatch(/@media \(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.shortcut-btn-auto-active::before[\s\S]*?animation:\s*none/);
  });

  it('mobile Team/P2P dropdown is portaled and clamped to the visual viewport', () => {
    const sessionControls = readFileSync(resolve(__dirname, '../src/components/SessionControls.tsx'), 'utf8');
    const helper = sessionControls.match(/const renderP2pDropdown = useCallback\([\s\S]*?\}, \[isOpenSpecMobile\]\);/);
    expect(helper?.[0]).toContain('createPortal');
    expect(helper?.[0]).toContain('document.body');
    expect(sessionControls).toMatch(/p2pDropdownRef\.current\?\.contains/);

    const mobileP2pRule = css.match(/\.menu-dropdown-p2p\s*\{[^}]*position:\s*fixed[^}]*\}/);
    expect(mobileP2pRule).not.toBeNull();
    expect(mobileP2pRule![0]).toMatch(/z-index:\s*2147483646/);
    expect(mobileP2pRule![0]).toMatch(/max-height:\s*min\(calc\(var\(--imcodes-ui-vh, 100vh\) \* 0\.72\),\s*calc\(var\(--vvh,\s*var\(--imcodes-ui-dvh\)\)/);
    expect(mobileP2pRule![0]).toMatch(/overflow-y:\s*auto/);
  });

  it('model dropdown is portaled and adapts to width without line wrapping', () => {
    const sessionControls = readFileSync(resolve(__dirname, '../src/components/SessionControls.tsx'), 'utf8');
    const helper = sessionControls.match(/const renderModelDropdown = useCallback\([\s\S]*?\}, \[modelDropdownStyle\]\);/);
    expect(helper?.[0]).toContain('createPortal');
    expect(helper?.[0]).toContain('document.body');
    expect(sessionControls).toMatch(/modelDropdownRef\.current\?\.contains/);

    const modelsRule = css.match(/\.menu-dropdown-models\s*\{[^}]*\}/);
    expect(modelsRule).not.toBeNull();
    expect(modelsRule![0]).toMatch(/width:\s*max-content/);
    expect(modelsRule![0]).toMatch(/z-index:\s*2147483646/);

    const nowrapRule = css.match(/\.menu-dropdown-models \.menu-item,\s*\.menu-dropdown \.menu-item\s*\{[^}]*\}/);
    expect(nowrapRule).not.toBeNull();
    expect(nowrapRule![0]).toMatch(/white-space:\s*nowrap/);
  });

  it('lets the terminal shortcut strip own remaining width and scroll horizontally', () => {
    const shortcutStripRule = css.match(/\.shortcuts\s*\{[^}]*\}/);
    expect(shortcutStripRule).not.toBeNull();
    expect(shortcutStripRule![0]).toMatch(/flex:\s*1/);
    expect(shortcutStripRule![0]).toMatch(/min-width:\s*0/);
    expect(shortcutStripRule![0]).toMatch(/overflow-x:\s*auto/);
    expect(css).toMatch(/\.shortcuts::-webkit-scrollbar\s*\{\s*display:\s*none/);
  });

  it('context meters keep the segmented static tech styling', () => {
    const meterRule = css.match(/\.session-ctx-bar,\s*[\s\S]*?\.subsession-card-ctx\s*\{[^}]*\}/);
    expect(meterRule).not.toBeNull();
    expect(meterRule![0]).toMatch(/repeating-linear-gradient\(90deg/);
    expect(meterRule![0]).toMatch(/isolation:\s*isolate/);
    expect(meterRule![0]).toMatch(/rgba\(34,\s*211,\s*238,\s*0\.16\)/);

    const fillRule = css.match(/\.session-ctx-input,\s*[\s\S]*?\.subsession-card-ctx-fill\s*\{[^}]*\}/);
    expect(fillRule).not.toBeNull();
    expect(fillRule![0]).toMatch(/repeating-linear-gradient\(135deg/);
    expect(fillRule![0]).toMatch(/transition:\s*width\s+0\.58s/);
    expect(fillRule![0]).toMatch(/left\s+0\.58s/);
    expect(fillRule![0]).not.toMatch(/animation\s*:/);

    const cacheRule = css.match(/\.session-ctx-cache,\s*[\s\S]*?\.subcard-ctx-cache\s*\{[^}]*\}/);
    expect(cacheRule).not.toBeNull();
    expect(cacheRule![0]).toMatch(/#c084fc/);
    expect(cacheRule![0]).toMatch(/#a855f7/);
    expect(cacheRule![0]).toMatch(/rgba\(168,\s*85,\s*247,\s*0\.56\)/);
    expect(cacheRule![0]).toMatch(/transition:\s*width\s+0\.58s/);

    expect(css).toMatch(/\.session-usage-footer \.session-ctx-bar\.is-burning/);
    expect(css).toMatch(/\.session-ctx-burn\s*\{[\s\S]*?overflow:\s*hidden/);
    expect(css).toMatch(/\.session-ctx-burn::after\s*\{[\s\S]*?animation:\s*ctx-burn-sparks\s+0\.78s/);
    expect(css).toMatch(/\.session-ctx-burn-edge\s*\{[\s\S]*?animation:\s*ctx-burn-edge\s+1\.2s/);
  });

  it('transport stop shortcut stays left while meta header controls stay right', () => {
    const transportShortcutRule = css.match(/\.shortcuts-transport\s*\{[^}]*\}/);
    expect(transportShortcutRule).not.toBeNull();
    expect(transportShortcutRule![0]).toMatch(/flex:\s*1\s+1\s+auto/);
    expect(transportShortcutRule![0]).toMatch(/margin-left:\s*0/);
    expect(transportShortcutRule![0]).toMatch(/padding-left:\s*0/);

    const stopButtonRule = css.match(/\.shortcut-btn-stop\s*\{[^}]*\}/);
    expect(stopButtonRule).not.toBeNull();
    expect(stopButtonRule![0]).toMatch(/width:\s*34px/);
    expect(stopButtonRule![0]).toMatch(/min-width:\s*34px/);
    expect(stopButtonRule![0]).toMatch(/height:\s*26px/);
    expect(stopButtonRule![0]).toMatch(/border-radius:\s*999px/);
    expect(stopButtonRule![0]).toMatch(/overflow:\s*visible/);
    expect(css).not.toMatch(/\.shortcut-btn-stop::after\s*\{/);
    expect(css).toMatch(/\.shortcut-btn-stop-icon\s*\{[^}]*width:\s*13px[^}]*height:\s*13px/);
    expect(css).toMatch(/\.shortcut-btn-stop\.is-running\s*\{/);
    expect(css).toMatch(/\.shortcut-btn-stop:disabled\s*\{/);
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*\.shortcut-btn-stop::before,\s*\.shortcut-btn-stop-pending\s*\{[^}]*animation:\s*none/);

    const lightCss = readStylesheetWithImports(resolve(__dirname, '../src/styles-light.css'));
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.layout\s+\.shortcut-btn-stop\s*\{/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.layout\s+\.shortcut-btn-stop\.is-running\s*\{/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.layout\s+\.shortcut-btn-stop-queue-count\s*\{/);

    const mobileTransportShortcutRule = Array.from(css.matchAll(/\.shortcuts-transport\s*\{[^}]*\}/g))
      .map((match) => match[0])
      .find((rule) => /max-width:\s*none/.test(rule));
    expect(mobileTransportShortcutRule).not.toBeNull();
    expect(mobileTransportShortcutRule!).toMatch(/flex:\s*0\s+0\s+auto/);
    expect(mobileTransportShortcutRule!).toMatch(/min-width:\s*0/);
    expect(mobileTransportShortcutRule!).toMatch(/max-width:\s*none/);
    expect(mobileTransportShortcutRule!).toMatch(/padding-left:\s*0/);

    const mobileMetaScrollerRule = css.match(/\.shortcuts-meta-scroll\s*\{\s*display:\s*flex;[^}]*overflow-x:\s*auto;[^}]*\}/);
    expect(mobileMetaScrollerRule).not.toBeNull();
    expect(mobileMetaScrollerRule![0]).toMatch(/flex:\s*1\s+1\s+0/);
    expect(mobileMetaScrollerRule![0]).toMatch(/min-width:\s*0/);
    expect(mobileMetaScrollerRule![0]).toMatch(/overflow-y:\s*hidden/);
    expect(mobileMetaScrollerRule![0]).toMatch(/scrollbar-width:\s*none/);
    expect(css).toMatch(/\.shortcuts-meta-scroll::-webkit-scrollbar\s*\{\s*display:\s*none/);

    // The mobile scroller is the flex item that grows, so without an explicit
    // push its children pack to the left of the leftover space and the meta
    // controls stop hugging the right edge. An auto start margin restores that
    // and, unlike justify-content: flex-end, still lets an overflowing scroller
    // reach its leading items.
    expect(css).toMatch(
      /\.shortcuts-meta-scroll\s*>\s*:first-child\s*\{\s*margin-inline-start:\s*auto;\s*\}/,
    );

    const subcardStopRule = css.match(/\.subcard-stop-btn\s*\{[^}]*\}/);
    expect(subcardStopRule).not.toBeNull();
    expect(subcardStopRule![0]).toMatch(/width:\s*28px/);
    expect(subcardStopRule![0]).toMatch(/min-width:\s*28px/);
    expect(subcardStopRule![0]).toMatch(/margin-left:\s*0/);
    expect(subcardStopRule![0]).toMatch(/border-radius:\s*6px/);

    const cardComposerRule = css.match(/\.subcard \.controls-input\s*\{[^}]*\}/);
    expect(cardComposerRule).not.toBeNull();
    expect(cardComposerRule![0]).toMatch(/min-height:\s*calc\(1\.45em \+ 10px\)/);
    expect(cardComposerRule![0]).toMatch(/max-height:\s*calc\(1\.45em \+ 10px\)/);

    const expandedCardComposerRule = css.match(/\.subcard \.controls-composer-mobile-expanded \.controls-input\s*\{[^}]*\}/);
    expect(expandedCardComposerRule).not.toBeNull();
    expect(expandedCardComposerRule![0]).toMatch(/min-height:\s*100%/);
    expect(expandedCardComposerRule![0]).toMatch(/max-height:\s*none/);
  });

  it('daemon stats strip keeps the compact tech styling and animated clock digits', () => {
    const statsRule = css.match(/\.daemon-stats-inline-tech\s*\{[^}]*\}/);
    expect(statsRule).not.toBeNull();
    expect(statsRule![0]).toMatch(/repeating-linear-gradient\(90deg/);
    expect(statsRule![0]).toMatch(/border-radius:\s*999px/);

    const clockRule = css.match(/\.daemon-local-clock\s*\{[^}]*\}/);
    expect(clockRule).not.toBeNull();
    expect(clockRule![0]).toMatch(/font-variant-numeric:\s*tabular-nums/);
    expect(clockRule![0]).toMatch(/display:\s*inline-flex/);
    expect(clockRule![0]).toMatch(/gap:\s*0/);

    const dateTimeGroupRule = css.match(/\.daemon-local-clock-date,\s*[\s\S]*?\.daemon-local-clock-time\s*\{[^}]*\}/);
    expect(dateTimeGroupRule).not.toBeNull();
    expect(dateTimeGroupRule![0]).toMatch(/display:\s*inline-flex/);
    expect(dateTimeGroupRule![0]).toMatch(/align-items:\s*baseline/);

    const spaceRule = css.match(/\.daemon-local-clock-space\s*\{[^}]*\}/);
    expect(spaceRule).not.toBeNull();
    expect(spaceRule![0]).toMatch(/white-space:\s*pre/);

    const digitRule = css.match(/\.daemon-local-clock-digit\s*\{[^}]*\}/);
    expect(digitRule).not.toBeNull();
    expect(digitRule![0]).toMatch(/animation:\s*daemon-clock-tick\s+0\.28s/);
    expect(css).toMatch(/@keyframes daemon-clock-tick/);
  });

  it('keeps daemon details as a fixed dismissible overlay on every layout', () => {
    const backdropRule = css.match(/\.daemon-details-backdrop\s*\{[^}]*\}/);
    expect(backdropRule).not.toBeNull();
    expect(backdropRule![0]).toMatch(/position:\s*fixed/);
    expect(backdropRule![0]).toMatch(/inset:\s*0/);
    expect(backdropRule![0]).toMatch(/z-index:\s*13000/);

    const panelRule = css.match(/\.daemon-details-panel\s*\{[^}]*\}/);
    expect(panelRule).not.toBeNull();
    expect(panelRule![0]).toMatch(/max-height:\s*min\(calc\(var\(--vvh,\s*var\(--imcodes-ui-dvh\)\) \* 0\.82\),\s*680px\)/);
    expect(panelRule![0]).toMatch(/overflow:\s*auto/);

    const triggerRule = css.match(/\.daemon-stats-trigger\s*\{[^}]*\}/);
    expect(triggerRule).not.toBeNull();
    expect(triggerRule![0]).toMatch(/appearance:\s*none/);
    expect(triggerRule![0]).toMatch(/cursor:\s*pointer/);
  });

  it('keeps full-screen mobile work surfaces above the persistent server bar', () => {
    const rootRule = css.match(/:root\s*\{[^}]*\}/);
    expect(rootRule).not.toBeNull();
    expect(rootRule![0]).toMatch(/--mobile-server-bar-z:\s*6500/);
    expect(rootRule![0]).toMatch(/--mobile-fullscreen-window-z:\s*7000/);
    expect(rootRule![0]).toMatch(/--mobile-fullscreen-preview-z:\s*7001/);

    const sidebarRule = css.match(/\.mobile-sidebar-overlay\s*\{[^}]*\}/);
    expect(sidebarRule).not.toBeNull();
    expect(sidebarRule![0]).toMatch(/z-index:\s*var\(--mobile-fullscreen-window-z\)/);

    const fileOverlayRule = Array.from(css.matchAll(/\.mobile-fb-overlay\s*\{[^}]*\}/g))
      .map((match) => match[0])
      .find((rule) => /position:\s*fixed/.test(rule));
    expect(fileOverlayRule).toBeDefined();
    expect(fileOverlayRule).toMatch(/z-index:\s*var\(--mobile-fullscreen-window-z\)/);

    const previewRule = Array.from(css.matchAll(/\.fb-body-split \.fb-preview\s*\{[^}]*\}/g))
      .map((match) => match[0])
      .find((rule) => /position:\s*fixed/.test(rule));
    expect(previewRule).toBeDefined();
    expect(previewRule).toMatch(/z-index:\s*var\(--mobile-fullscreen-preview-z\)/);

    const openMobileSidebarRule = css.match(/\.layout-mobile\s*>\s*\.mobile-sidebar-overlay\.open\s*\{[^}]*\}/);
    expect(openMobileSidebarRule).not.toBeNull();
    expect(openMobileSidebarRule![0]).toMatch(/z-index:\s*9998/);

    const settingsSidebarBtnRule = css.match(/\.settings-sidebar-btn\s*\{[^}]*\}/);
    expect(settingsSidebarBtnRule).not.toBeNull();
  });

  it('sub-session close-all control stays a narrow strip at the left of the row', () => {
    const rowRule = css.match(/\.subsession-row-with-close\s*\{[^}]*\}/);
    expect(rowRule).not.toBeNull();
    expect(rowRule![0]).toMatch(/display:\s*flex/);
    expect(rowRule![0]).toMatch(/align-items:\s*stretch/);

    const childRule = css.match(/\.subsession-row-with-close \.subsession-bar,\s*[\s\S]*?\.subsession-row-with-close \.subcard-scroll\s*\{[^}]*\}/);
    expect(childRule).not.toBeNull();
    expect(childRule![0]).toMatch(/flex:\s*1\s+1\s+auto/);
    expect(childRule![0]).toMatch(/min-width:\s*0/);

    const stripRule = css.match(/\.subsession-close-all-strip\s*\{[^}]*\}/);
    expect(stripRule).not.toBeNull();
    expect(stripRule![0]).toMatch(/flex:\s*0\s+0\s+18px/);
    expect(stripRule![0]).toMatch(/width:\s*18px/);
    expect(stripRule![0]).toMatch(/border-radius:\s*8px/);
  });

  it('server rail buttons stay rounded rectangles and do not clip status dots', () => {
    const serverIconRule = css.match(/\.server-icon\s*\{[^}]*\}/);
    expect(serverIconRule).not.toBeNull();
    expect(serverIconRule![0]).toMatch(/width:\s*38px/);
    expect(serverIconRule![0]).toMatch(/height:\s*34px/);
    expect(serverIconRule![0]).toMatch(/border-radius:\s*11px/);
    expect(serverIconRule![0]).toMatch(/overflow:\s*visible/);
    expect(serverIconRule![0]).not.toMatch(/border-radius:\s*50%/);
    expect(serverIconRule![0]).not.toMatch(/overflow:\s*hidden/);

    const dotRule = css.match(/\.server-icon-dot\s*\{[^}]*\}/);
    expect(dotRule).not.toBeNull();
    expect(dotRule![0]).toMatch(/bottom:\s*3px/);
    expect(dotRule![0]).toMatch(/right:\s*3px/);
    expect(dotRule![0]).toMatch(/z-index:\s*1/);
  });

  it('mobile OpenSpec dropdown is a body-level viewport sheet, not an inline clipped menu', () => {
    const sessionControls = readFileSync(resolve(__dirname, '../src/components/SessionControls.tsx'), 'utf8');
    const helper = sessionControls.match(/const renderOpenSpecDropdown = useCallback\([\s\S]*?\}, \[clearOpenSpecRequestTimer, isOpenSpecMobile, openSpecDropdownStyle, t\]\);/);
    expect(helper?.[0]).toContain('createPortal');
    expect(helper?.[0]).toContain('document.body');
    expect(helper?.[0]).toContain('menu-dropdown-openspec-inline');

    const inlineRules = [...css.matchAll(/\.menu-dropdown-openspec-inline\s*\{[^}]*\}/g)].map((match) => match[0]);
    const mobileRule = inlineRules.find((rule) => /position:\s*fixed/.test(rule));
    expect(mobileRule).toBeTruthy();
    expect(mobileRule!).toMatch(/top:\s*var\(--sat,\s*0px\)/);
    expect(mobileRule!).toMatch(/height:\s*calc\(var\(--vvh,\s*var\(--imcodes-ui-dvh\)\)/);
    expect(mobileRule!).toMatch(/overflow:\s*hidden/);

    const autoLauncherRule = css.match(/\.menu-dropdown-openspec-inline \.openspec-auto-launcher\s*\{[^}]*\}/);
    expect(autoLauncherRule).not.toBeNull();
    expect(autoLauncherRule![0]).toMatch(/max-height:\s*min\(calc\(var\(--imcodes-ui-vh, 100vh\) \* 0\.58\)/);
    expect(autoLauncherRule![0]).toMatch(/overflow-y:\s*auto/);
  });

  it('.fb-changes-section must NOT cap height — list must scroll past 10 items', () => {
    // User reported: file browser changes list silently hides items
    // beyond ~10 even though the DOM has them. Root cause:
    // `.fb-changes-section` carried a `max-height: 25%` from the old
    // layout where it sat alongside the file tree inside
    // `.fb-files-and-changes`. After commit 6c3c1169 removed that
    // embedded use, the section is always the sole content of its
    // container — but the cap remained, clipping the list to 25% of
    // the pane height (~150–200 px = ~10 items). Because the section
    // itself is `overflow: hidden`, items past the cap aren't even
    // scrollable — they're just hidden.
    //
    // Fix: drop `max-height` from the base rule so the section fills
    // its container and `.fb-changes-list { overflow-y: auto }` does
    // the actual clipping/scrolling.
    const sectionRule = css.match(/\.fb-changes-section\s*\{[^}]*\}/);
    expect(sectionRule).not.toBeNull();
    expect(sectionRule![0]).not.toMatch(/max-height\s*:/);
    // The list itself MUST stay a scroll container so overflow goes
    // through native scrolling instead of being silently clipped.
    const listRule = css.match(/\.fb-changes-list\s*\{[^}]*\}/);
    expect(listRule).not.toBeNull();
    expect(listRule![0]).toMatch(/overflow-y:\s*auto/);
  });

  it('file browser split tree sizing must only target direct children', () => {
    // User reported: opening a file preview made the `.fb-files-and-changes`
    // area use less than half of its height. Root cause: the old descendant
    // selector `.fb-body-split .fb-tree { flex: 0 0 38%; }` hit the tree
    // nested inside `.fb-files-and-changes` (a column flex container), turning
    // a row-width rule into a column-height cap. Split sizing must only apply
    // to `.fb-tree` nodes that are direct children of `.fb-body-split`.
    const descendantSplitTreeRules = [...cssWithoutComments.matchAll(/\.fb-body-split\s+\.fb-tree[^{]*\{/g)];
    expect(descendantSplitTreeRules.map((match) => match[0])).toEqual([]);

    const directSplitTreeRules = [...cssWithoutComments.matchAll(/\.fb-body-split\s*>\s*\.fb-tree[^{]*\{/g)];
    expect(directSplitTreeRules.length).toBeGreaterThanOrEqual(2);
  });

  it('file browser panel wrapper owns split width while its inner tree fills height', () => {
    const wrapperRules = [...css.matchAll(/\.fb-files-and-changes\.fb-tree-split\s*\{[^}]*\}/g)].map((match) => match[0]);
    const wrapperRule = wrapperRules.find((rule) => /flex\s*:/.test(rule));
    expect(wrapperRule).toBeTruthy();
    expect(wrapperRule!).toMatch(/flex\s*:\s*0\s+0\s+38%/);

    const innerTreeRule = css.match(/\.fb-files-and-changes\s+\.fb-tree\s*\{[^}]*\}/);
    expect(innerTreeRule).not.toBeNull();
    const flexGrow = innerTreeRule![0].match(/flex\s*:\s*(\d+)/);
    expect(flexGrow).not.toBeNull();
    expect(Number(flexGrow![1])).toBeGreaterThanOrEqual(1);
    expect(innerTreeRule![0]).toMatch(/overflow-y:\s*auto/);
    expect(innerTreeRule![0]).toMatch(/min-height:\s*0/);
  });

  it('fullscreen HTML preview must be clamped to the browser viewport', () => {
    const overlayRule = css.match(/\.html-fullscreen-preview\s*\{[^}]*\}/);
    expect(overlayRule).not.toBeNull();
    expect(overlayRule![0]).toMatch(/width:\s*var\(--imcodes-ui-vw, 100vw\)/);
    expect(overlayRule![0]).toMatch(/max-width:\s*var\(--imcodes-ui-vw, 100vw\)/);
    expect(overlayRule![0]).toMatch(/overflow:\s*hidden/);

    const bodyRule = css.match(/\.html-fullscreen-preview-body\s*\{[^}]*\}/);
    expect(bodyRule).not.toBeNull();
    expect(bodyRule![0]).toMatch(/max-width:\s*var\(--imcodes-ui-vw, 100vw\)/);
    expect(bodyRule![0]).toMatch(/min-width:\s*0/);

    const iframeRule = css.match(/\.html-safe-preview-frame\s*\{[^}]*\}/);
    expect(iframeRule).not.toBeNull();
    expect(iframeRule![0]).toMatch(/max-width:\s*100%/);
    expect(iframeRule![0]).toMatch(/min-width:\s*0/);
  });

  it('shared image lightbox keeps the close button out of mobile safe areas', () => {
    const overlayRule = css.match(/\.fb-lightbox\s*\{[^}]*\}/);
    expect(overlayRule).not.toBeNull();
    expect(overlayRule![0]).toMatch(/padding:\s*calc\(var\(--sat,\s*0px\) \+ 12px\)/);
    expect(overlayRule![0]).toMatch(/env\(safe-area-inset-bottom,\s*0px\)/);

    const closeRule = css.match(/\.fb-lightbox-close\s*\{[^}]*\}/);
    expect(closeRule).not.toBeNull();
    expect(closeRule![0]).toMatch(/top:\s*calc\(var\(--sat,\s*0px\) \+ 16px\)/);
    expect(closeRule![0]).toMatch(/right:\s*calc\(env\(safe-area-inset-right,\s*0px\) \+ 16px\)/);
  });

  it('mobile server switcher remains a roomy primary control', () => {
    const barRule = Array.from(css.matchAll(/\.mobile-server-bar\s*\{[^}]*\}/g))
      .map((match) => match[0])
      .find((rule) => /gap:\s*8px/.test(rule));
    expect(barRule).not.toBeNull();
    expect(barRule!).toMatch(/gap:\s*8px/);
    expect(barRule!).toMatch(/z-index:\s*var\(--mobile-server-bar-z\)/);

    const backdropRule = css.match(/\.mobile-server-backdrop\s*\{[^}]*\}/);
    expect(backdropRule).not.toBeNull();
    expect(backdropRule![0]).toMatch(/z-index:\s*6499/);

    const wrapRule = css.match(/\.mobile-server-switcher-wrap\s*\{[^}]*\}/);
    expect(wrapRule).not.toBeNull();
    expect(wrapRule![0]).toMatch(/flex:\s*1\s+1\s+auto/);
    expect(wrapRule![0]).toMatch(/min-width:\s*0/);

    const buttonRule = css.match(/\.mobile-server-btn\s*\{[^}]*\}/);
    expect(buttonRule).not.toBeNull();
    expect(buttonRule![0]).toMatch(/width:\s*100%/);
    expect(buttonRule![0]).toMatch(/min-height:\s*38px/);
    expect(buttonRule![0]).toMatch(/border-radius:\s*13px/);

    const nameRule = css.match(/\.mobile-server-btn-name\s*\{[^}]*\}/);
    expect(nameRule).not.toBeNull();
    expect(nameRule![0]).toMatch(/text-overflow:\s*ellipsis/);
    expect(nameRule![0]).toMatch(/white-space:\s*nowrap/);

    const menuRule = css.match(/\.mobile-server-menu\s*\{[^}]*\}/);
    expect(menuRule).not.toBeNull();
    expect(menuRule![0]).toMatch(/display:\s*flex/);
    const bodyRule = css.match(/\.mobile-server-menu-body\s*\{[^}]*\}/);
    expect(bodyRule).not.toBeNull();
    expect(bodyRule![0]).toMatch(/grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
    expect(menuRule![0]).toMatch(/max-height:\s*calc\(var\(--vvh,\s*var\(--imcodes-ui-dvh\)\)\s*-\s*var\(--sat,\s*0px\)\s*-\s*68px\s*-\s*env\(safe-area-inset-bottom,\s*0px\)\)/);
    expect(menuRule![0]).not.toMatch(/max-height:\s*min\(60vh/);
    expect(menuRule![0]).toMatch(/padding-bottom:\s*max\(16px,\s*env\(safe-area-inset-bottom,\s*0px\)\)/);
    // Only the body scrolls; the language footer stays outside that scrollport.
    expect(menuRule![0]).toMatch(/overflow-y:\s*hidden/);
    expect(bodyRule![0]).toMatch(/flex:\s*1\s+1\s+auto/);
    expect(bodyRule![0]).toMatch(/min-height:\s*0/);
    expect(bodyRule![0]).toMatch(/overflow-y:\s*auto/);
    expect(bodyRule![0]).toMatch(/overscroll-behavior:\s*contain/);
    const languageRule = css.match(/\.mobile-server-menu-language\s*\{[^}]*\}/);
    expect(languageRule).not.toBeNull();
    expect(languageRule![0]).toMatch(/flex:\s*0\s+0\s+auto/);

    const menuItemRule = css.match(/\.mobile-server-menu-item\s*\{[^}]*\}/);
    expect(menuItemRule).not.toBeNull();
    expect(menuItemRule![0]).toMatch(/grid-column:\s*1\s*\/\s*-1/);
    expect(menuItemRule![0]).toMatch(/min-width:\s*0/);

    const serverItemRule = css.match(/\.mobile-server-menu-server\s*\{[^}]*\}/);
    expect(serverItemRule).not.toBeNull();
    expect(serverItemRule![0]).toMatch(/grid-column:\s*auto/);
    expect(serverItemRule![0]).toMatch(/box-sizing:\s*border-box/);
    expect(serverItemRule![0]).toMatch(/border-right:\s*1px solid rgba\(148,\s*163,\s*184,\s*0\.18\)/);
    const rightmostColumnRule = css.match(/\.mobile-server-menu-server:nth-of-type\(3n\)\s*\{[^}]*\}/);
    expect(rightmostColumnRule?.[0]).toMatch(/border-right-color:\s*transparent/);

    const sharedEntriesRule = css.match(/\.mobile-server-menu-shared\s*\{[^}]*\}/);
    expect(sharedEntriesRule).not.toBeNull();
    expect(sharedEntriesRule![0]).toMatch(/grid-column:\s*1\s*\/\s*-1/);

    const menuNameRule = css.match(/\.mobile-server-menu-name\s*\{[^}]*\}/);
    expect(menuNameRule).not.toBeNull();
    expect(menuNameRule![0]).toMatch(/flex:\s*1\s+1\s+auto/);
    expect(menuNameRule![0]).toMatch(/min-width:\s*0/);
    expect(menuNameRule![0]).toMatch(/white-space:\s*nowrap/);
    expect(menuNameRule![0]).toMatch(/overflow:\s*hidden/);
    expect(serverItemRule![0]).toMatch(/height:\s*35px/);

    expect(bodyRule![0]).toMatch(/grid-auto-rows:\s*max-content/);
    expect(bodyRule![0]).toMatch(/align-content:\s*start/);
    expect(bodyRule![0]).toMatch(/overflow-y:\s*auto/);
    expect(sharedEntriesRule![0]).toMatch(/overflow:\s*visible/);
    const sharedGrid = css.match(/\.mobile-server-menu-shared \.shared-entries-list\s*\{[^}]*\}/);
    expect(sharedGrid?.[0]).toMatch(/grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
    expect(sharedGrid?.[0]).toMatch(/max-height:\s*none/);
    expect(sharedGrid?.[0]).toMatch(/overflow:\s*visible/);

    const app = readFileSync(resolve(__dirname, '../src/app.tsx'), 'utf8');
    const mobileItem = readFileSync(resolve(__dirname, '../src/components/MobileServerMenuItem.tsx'), 'utf8');
    expect(app).toContain('<MobileServerMenuItem');
    expect(app).toContain('footer={<><LanguageSwitcher /><VoiceLanguageSwitcher /><R2RelayToggle /></>}');
    expect(app).toContain('server-item-pin');
    expect(app).not.toContain('mobile-server-menu-pin');
    expect(mobileItem).toContain("? ' pinned'");
    expect(app).toContain('pinnedServerIds');

    const serverPinRule = css.match(/\.server-item-pin\s*\{[^}]*\}/);
    expect(serverPinRule).not.toBeNull();
    expect(serverPinRule![0]).toMatch(/flex:\s*0\s+0\s+auto/);
    const mobilePinnedRule = css.match(/\.mobile-server-menu-server\.pinned\s*\{[^}]*\}/);
    expect(mobilePinnedRule).not.toBeNull();
    expect(mobilePinnedRule![0]).toMatch(/position:\s*relative/);
    expect(mobilePinnedRule![0]).toMatch(/box-shadow:\s*inset\s+2px\s+0\s+0/);
    expect(mobilePinnedRule![0]).not.toMatch(/border:/);
    expect(mobilePinnedRule![0]).toMatch(/rgb\(74 222 128/);
    const mobilePinnedLineRule = css.match(/\.mobile-server-menu-server\.pinned::after\s*\{[^}]*\}/);
    expect(mobilePinnedLineRule).not.toBeNull();
    expect(mobilePinnedLineRule![0]).toMatch(/height:\s*1px/);
    expect(mobilePinnedLineRule![0]).toMatch(/linear-gradient/);
    const iconPinRule = css.match(/\.server-icon-pin\s*\{[^}]*\}/);
    expect(iconPinRule).not.toBeNull();
    expect(iconPinRule![0]).toMatch(/position:\s*absolute/);
  });

  it('mobile shell chrome does not depend solely on the narrow viewport breakpoint', () => {
    const mobileLayoutBarRule = css.match(/\.layout-mobile\s+\.mobile-server-bar\s*\{[^}]*\}/);
    expect(mobileLayoutBarRule).not.toBeNull();
    expect(mobileLayoutBarRule![0]).toMatch(/display:\s*flex/);

    const mobileLayoutToggleRule = css.match(/\.layout-mobile\s+\.mobile-sidebar-toggle\s*\{[^}]*\}/);
    expect(mobileLayoutToggleRule).not.toBeNull();
    expect(mobileLayoutToggleRule![0]).toMatch(/display:\s*block/);

    const mobileLayoutSidebarRule = css.match(/\.layout-mobile\s+\.sidebar\s*\{[^}]*\}/);
    expect(mobileLayoutSidebarRule).not.toBeNull();
    expect(mobileLayoutSidebarRule![0]).toMatch(/display:\s*none/);
  });

  it('Shared Context management keeps the sci-fi chrome styling hooks', () => {
    const app = readFileSync(resolve(__dirname, '../src/app.tsx'), 'utf8');
    expect(app).toContain('className="shared-context-floating-panel"');

    const floatingPanel = readFileSync(resolve(__dirname, '../src/components/FloatingPanel.tsx'), 'utf8');
    expect(floatingPanel).toContain('className?: string');
    expect(floatingPanel).toContain('floating-panel-titlebar');
    expect(floatingPanel).toContain('floating-panel-content');

    const panel = readFileSync(resolve(__dirname, '../src/components/SharedContextManagementPanel.tsx'), 'utf8');
    expect(panel).toContain('shared-context-shell-tech');
    expect(panel).toContain('shared-context-hero-tech');
    expect(panel).toContain('shared-context-tabbar-tech');
    expect(panel).toContain('shared-context-tab-tech');
    expect(panel).toContain('repeating-linear-gradient(90deg');

    const floatRule = css.match(/\.shared-context-floating-panel\s*\{[^}]*\}/);
    expect(floatRule).not.toBeNull();
    expect(floatRule![0]).toMatch(/linear-gradient\(180deg,\s*#08111d/);
    expect(floatRule![0]).toMatch(/rgba\(34,\s*211,\s*238,\s*0\.24\)/);

    const focusRule = css.match(/\.shared-context-shell-tech input:focus,\s*[\s\S]*?\.shared-context-shell-tech textarea:focus\s*\{[^}]*\}/);
    expect(focusRule).not.toBeNull();
    expect(focusRule![0]).toMatch(/rgba\(34,\s*211,\s*238,\s*0\.70\)/);

    const tabHoverRule = css.match(/\.shared-context-tab-tech:hover\s*\{[^}]*\}/);
    expect(tabHoverRule).not.toBeNull();
    expect(tabHoverRule![0]).toMatch(/rgba\(8,\s*145,\s*178,\s*0\.16\)/);
  });

  it('session creation dialogs cannot exceed narrow mobile viewports', () => {
    const dialogRule = css.match(/\.dialog\s*\{[^}]*\}/);
    expect(dialogRule).not.toBeNull();
    expect(dialogRule![0]).toMatch(/max-width:\s*calc\(var\(--imcodes-ui-vw, 100vw\) - env\(safe-area-inset-left/);
    expect(dialogRule![0]).toMatch(/min-width:\s*0/);
    expect(dialogRule![0]).toMatch(/box-sizing:\s*border-box/);

    const newSessionDialog = readFileSync(resolve(__dirname, '../src/components/NewSessionDialog.tsx'), 'utf8');
    const subSessionDialog = readFileSync(resolve(__dirname, '../src/components/StartSubSessionDialog.tsx'), 'utf8');
    for (const source of [newSessionDialog, subSessionDialog]) {
      expect(source).toContain('responsiveDialogStyle');
      expect(source).toContain('calc(var(--imcodes-ui-vw, 100vw) - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 32px)');
      expect(source).toContain('boxSizing');
      expect(source).toContain('overflowWrap');
      expect(source).not.toContain('style={{ width: "100%", maxWidth: 380 }}');
      expect(source).not.toContain("style={{ width: '100%', maxWidth: 380 }}");
    }
  });

  it('custom-provider checkbox cannot be stretched to 100% by .form-group input', () => {
    // Regression: the global rule `.form-group input { width: 100% }`
    // stretched the custom-provider <input type="checkbox"> to the full
    // label width inside its `display:flex` parent, pushing the span text
    // past the dialog's right edge. The span then inherited the dialog's
    // `overflow-wrap: anywhere` and the "Custom provider SDK" label
    // rendered as a one-character-per-line vertical strip outside the
    // dialog. Both dialogs MUST explicitly size the checkbox so the rule
    // can't clobber it.
    const formGroupInputRule = css.match(/\.form-group input\s*\{[^}]*\}/);
    expect(formGroupInputRule).not.toBeNull();
    expect(formGroupInputRule![0]).toMatch(/width:\s*100%/);

    const newSessionDialog = readFileSync(resolve(__dirname, '../src/components/NewSessionDialog.tsx'), 'utf8');
    const subSessionDialog = readFileSync(resolve(__dirname, '../src/components/StartSubSessionDialog.tsx'), 'utf8');
    for (const source of [newSessionDialog, subSessionDialog]) {
      // Inline width:auto on the checkbox is the override that beats the
      // global rule's specificity.
      expect(source).toMatch(/type=['"]checkbox['"][\s\S]{0,600}?width:\s*['"]auto['"]/);
    }
  });
  it('the expanded tool-activity details must not be narrower than the chip', () => {
    // User reported the expanded rows running past the right edge instead of
    // filling the width. Root cause: the details block was capped at
    // `min(100%, 760px)` while the collapsed chip is full width, so the rows
    // were laid out into a container narrower than the space available and the
    // 6px left margin pushed the remainder out of view.
    const rule = cssWithoutComments.match(/\.chat-tool-activity-details\s*\{[^}]*\}/)?.[0];
    expect(rule, '.chat-tool-activity-details rule missing').toBeTruthy();
    expect(rule).not.toMatch(/760px/);
    expect(rule).not.toMatch(/max-width/);
    // `min-width: 0` is what lets the horizontally-scrolling rows inside shrink
    // to the container instead of forcing it wider.
    expect(rule).toMatch(/min-width:\s*0/);
  });

  it('the collapsed tool-activity chip stays full width', () => {
    // It carries a variable-length tool descriptor; sizing to content made it
    // jump around as tools changed and left nothing to ellipse.
    const rule = cssWithoutComments.match(/\.chat-tool-activity\s*\{[^}]*\}/)?.[0];
    expect(rule, '.chat-tool-activity rule missing').toBeTruthy();
    expect(rule).toMatch(/width:\s*100%/);
    expect(rule).not.toMatch(/width:\s*fit-content/);
  });

  it('tool-activity child elements keep explicit compact font-size and line-height constraints', () => {
    const lastNameRule = cssWithoutComments.match(/\.chat-tool-activity-last-name\s*\{[^}]*\}/)?.[0];
    expect(lastNameRule, '.chat-tool-activity-last-name rule missing').toBeTruthy();
    expect(lastNameRule).toMatch(/font-size:\s*10px/);
    expect(lastNameRule).toMatch(/line-height:\s*1/);

    const lastInputRule = cssWithoutComments.match(/\.chat-tool-activity-last-input\s*\{[^}]*\}/)?.[0];
    expect(lastInputRule, '.chat-tool-activity-last-input rule missing').toBeTruthy();
    expect(lastInputRule).toMatch(/font-size:\s*10px/);
    expect(lastInputRule).toMatch(/line-height:\s*1/);

    const timeRule = cssWithoutComments.match(/\.chat-tool-activity-time\s*\{[^}]*\}/)?.[0];
    expect(timeRule, '.chat-tool-activity-time rule missing').toBeTruthy();
    expect(timeRule).toMatch(/font-size:\s*10px/);
    expect(timeRule).toMatch(/line-height:\s*1/);

    const labelRule = cssWithoutComments.match(/\.chat-tool-activity-label\s*\{[^}]*\}/)?.[0];
    expect(labelRule, '.chat-tool-activity-label rule missing').toBeTruthy();
    expect(labelRule).toMatch(/font-size:\s*10px/);
    expect(labelRule).toMatch(/line-height:\s*1/);

    const iosRule = cssWithoutComments.match(/html\.native-ios-mac\s+\.chat-tool-activity(?:[^{]*)\{[^}]*\}/)?.[0];
    expect(iosRule, 'html.native-ios-mac .chat-tool-activity rule missing').toBeTruthy();
    expect(iosRule).toMatch(/font-size:\s*10px/);
    expect(iosRule).toMatch(/line-height:\s*1/);
  });

  it('keeps non-developer tool-activity chip layout aligned with developer chip and disables hover emphasis in both themes', () => {
    const nonDevRule = cssWithoutComments.match(/\.chat-tool-activity\.chat-tool-activity-nondev,\s*\.chat-tool-activity\.chat-tool-activity-nondev:hover\s*\{[^}]*\}/)?.[0];
    expect(nonDevRule, 'non-dev hover rule missing').toBeTruthy();
    expect(nonDevRule).toMatch(/cursor:\s*default/);
    expect(nonDevRule).toMatch(/border-color:\s*rgba\(34,\s*211,\s*238,\s*0\.22\)/);
    expect(nonDevRule).toMatch(/background:\s*linear-gradient/);

    const nonDevErrRule = cssWithoutComments.match(/\.chat-tool-activity\.chat-tool-activity-nondev\.has-error,\s*\.chat-tool-activity\.chat-tool-activity-nondev\.has-error:hover\s*\{[^}]*\}/)?.[0];
    expect(nonDevErrRule, 'non-dev has-error hover rule missing').toBeTruthy();
    expect(nonDevErrRule).toMatch(/border-color:\s*rgba\(248,\s*113,\s*113,\s*0\.34\)/);
    expect(cssWithoutComments).not.toMatch(/\.chat-tool-activity-nondev-text/);

    const lightCss = readStylesheetWithImports(resolve(__dirname, '../src/styles-light.css')).replace(/\/\*[\s\S]*?\*\//g, '');
    const lightNonDevHover = lightCss.match(/html\[data-theme="light"\]\s+\.chat-tool-activity\.chat-tool-activity-nondev:hover\s*\{[^}]*\}/)?.[0];
    expect(lightNonDevHover, 'light non-dev hover rule missing').toBeTruthy();
    expect(lightNonDevHover).toMatch(/background:\s*#ffffff/);
    expect(lightNonDevHover).toMatch(/border-color:\s*var\(--light-border\)/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.chat-tool-activity\.chat-tool-activity-nondev\.has-error:hover\s*\{[^}]*border-color:\s*rgba\(220,\s*38,\s*38,\s*0\.38\)/);
    expect(lightCss).not.toMatch(/\.chat-tool-activity-nondev-text/);
  });
  it('the collapsed tool fold must not carry a grid texture', () => {
    // User reported "多余的线" between messages twice. Root cause: the fold's
    // background stacked a 12x12 grid, whose first layer is a horizontal rule
    // every 12px. When the collapsed content is shorter than the box, the bare
    // texture reads as separator lines between the surrounding messages.
    const rule = cssWithoutComments.match(/\.chat-tool-block-fold\s*\{[^}]*\}/)?.[0];
    expect(rule, '.chat-tool-block-fold rule missing').toBeTruthy();
    // A `1px, transparent 1px` stop is what draws the repeating line.
    expect(rule).not.toMatch(/1px,\s*transparent\s*1px/);
    expect(rule).not.toMatch(/background-size:[^;]*12px/);
    // The card keeps its own gradient — this is about the texture, not the fill.
    expect(rule).toMatch(/linear-gradient\(115deg/);
  });

  // The desktop composer restack must stay inside its min-width block. The
  // mobile layout is the 640px override of the same base rules, so a rule that
  // leaks out of the media query would silently restack the phone composer too
  // -- and nothing else in the suite renders at a real viewport width to catch
  // it.
  it('keeps the desktop composer restack scoped to the desktop breakpoint', () => {
    const desktopBlock = /@media \(min-width: 641px\) \{([\s\S]*?)\n\}/.exec(css);
    expect(desktopBlock).not.toBeNull();
    const inside = desktopBlock![1];
    expect(inside).toMatch(/\.controls\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(inside).toMatch(/\.controls-composer\s*\{[^}]*order:\s*-1/);

    // Outside the block, `.controls` must not wrap and the composer must not
    // claim its own row.
    const outside = css.replace(desktopBlock![0], '');
    expect(outside).not.toMatch(/\.controls\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(outside).not.toMatch(/\.controls-composer\s*\{[^}]*order:\s*-1/);
  });

  // Compositor-backed drag targets can fail to repaint native :hover. The
  // visual state therefore also accepts an explicit target-phase class.
  it('drives the resize highlight from an explicit composited hover surface', () => {
    const desktopBlock = /@media \(min-width: 641px\) \{([\s\S]*?)\n\}/.exec(css);
    expect(desktopBlock).not.toBeNull();
    const inside = desktopBlock![1];

    expect(inside).toMatch(/\.controls-composer-resize-edge::after\s*\{[^}]*background/);
    expect(inside).toMatch(/\.controls-composer-resize-edge:hover::after/);
    expect(inside).toMatch(/\.controls-composer-resize-edge\.is-pointer-hovered::after/);
    expect(inside).not.toMatch(/\.controls-composer-resize-edge::after\s*\{[^}]*display:\s*none/);
    expect(css).toMatch(/\.resize-hover-surface\s*\{[^}]*transform:\s*translateZ\(0\)/);
  });

  it('keeps all floating-window resize handles in the browser hit-test tree', () => {
    const handleRule = css.match(/\.resize-handle\s*\{[^}]*\}/)?.[0];
    expect(handleRule, '.resize-handle rule missing').toBeTruthy();
    expect(handleRule).toMatch(/background:\s*rgb\(0 0 0 \/ 1%\)/);
    expect(handleRule).toMatch(/pointer-events:\s*auto/);
    expect(handleRule).toMatch(/touch-action:\s*none/);
    const layerRule = css.match(/\.resize-handle-layer\s*\{[^}]*\}/)?.[0];
    expect(layerRule, '.resize-handle-layer rule missing').toBeTruthy();
    expect(layerRule).toMatch(/z-index:\s*9999/);
    expect(layerRule).toMatch(/pointer-events:\s*none/);
    for (const dir of ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']) {
      expect(css).toMatch(new RegExp(`\\.resize-${dir}[^,{]*\\{`));
    }
  });

  it.skipIf(!builtCss)('keeps the built resize surface painted after minification', () => {
    const handleRule = builtCss.match(/\.resize-handle\{[^}]*\}/)?.[0];
    expect(handleRule, 'built .resize-handle rule missing').toBeTruthy();
    expect(handleRule).toMatch(/background:(?!#0000(?:;|}))/);
    expect(handleRule).toMatch(/pointer-events:auto/);
    expect(handleRule).toMatch(/touch-action:none/);
    expect(builtCss).toMatch(/\.resize-handle-layer\{[^}]*z-index:9999/);
  });

  it('routes remote-desktop hover through a painted HTML surface above video', () => {
    const videoRule = css.match(/\.remote-desktop-stage video\s*\{[^}]*\}/)?.[0];
    expect(videoRule, '.remote-desktop-stage video rule missing').toBeTruthy();
    expect(videoRule).toMatch(/pointer-events:\s*none/);
    const surfaceRule = css.match(/\.remote-desktop-input-surface\s*\{[^}]*\}/)?.[0];
    expect(surfaceRule, '.remote-desktop-input-surface rule missing').toBeTruthy();
    expect(surfaceRule).toMatch(/background:\s*rgb\(0 0 0 \/ 0\.1%\)/);
    expect(surfaceRule).toMatch(/pointer-events:\s*auto/);
  });

  it('keeps remote-desktop footer rows content-sized so the stage owns remaining height', () => {
    const panelRule = css.match(/\.remote-desktop-panel\s*\{[^}]*\}/)?.[0];
    expect(panelRule, '.remote-desktop-panel rule missing').toBeTruthy();
    expect(panelRule).toMatch(/align-content:\s*start/);
    expect(panelRule).toMatch(/grid-template-rows:\s*auto auto minmax\(0, 1fr\) auto auto/);
    expect(css).toMatch(/\.remote-desktop-stage\s*\{[\s\S]*?grid-row:\s*3/);
    expect(css).toMatch(/\.remote-desktop-footer\s*\{[\s\S]*?grid-row:\s*5/);
    expect(css).toMatch(/\.remote-desktop-panel\s*>\s*\.remote-desktop-footer\s*\{[^}]*height:\s*36px;[^}]*min-height:\s*36px;[^}]*max-height:\s*36px;[^}]*flex-wrap:\s*nowrap;/);
    expect(css).toMatch(/\.remote-desktop-panel\s*>\s*\.remote-desktop-footer\s+\.remote-desktop-stats\s*\{[^}]*flex-wrap:\s*nowrap;[^}]*overflow-x:\s*auto;/);
    expect(css).toMatch(/\.remote-desktop-panel\s*>\s*\.remote-desktop-footer\s*>\s*\.remote-desktop-diagnostics\s*\{[^}]*position:\s*absolute;[^}]*bottom:\s*100%;/);
    expect(css).toMatch(/\.remote-desktop-nerd-toggle\s*\{[^}]*flex:\s*0 0 auto;[^}]*white-space:\s*nowrap;/);
    expect(css).toMatch(/@media\s*\(max-width:\s*720px\)[\s\S]*?\.remote-desktop-footer\s*\{[\s\S]*?height:\s*44px;[\s\S]*?min-height:\s*44px;[\s\S]*?max-height:\s*44px;[\s\S]*?overflow-y:\s*auto/);
    expect(css).toMatch(/@media\s*\(pointer:\s*coarse\)[\s\S]*?\.remote-desktop-footer\s*\{[\s\S]*?height:\s*44px;[\s\S]*?min-height:\s*44px;[\s\S]*?max-height:\s*44px;[\s\S]*?overflow-y:\s*auto/);
  });

  it('keeps the remote-desktop hint overlay non-interactive and display:none when hidden', () => {
    const hintRule = css.match(/\.remote-desktop-touch-hint\s*\{[^}]*\}/)?.[0];
    expect(hintRule).toBeTruthy();
    expect(hintRule).toMatch(/pointer-events:\s*none/);
    expect(css).toMatch(/\.remote-desktop-touch-hint\[hidden\],[\s\S]*?\.remote-desktop-footer\[hidden\]\s*\{[^}]*display:\s*none/);
    expect(css).not.toMatch(/\.remote-desktop-touch-hint-dismiss\b/);
  });

  it('keeps the mobile collapsed task strip in normal titlebar flow', () => {
    const mobileRule = css.match(
      /@media\s*\(max-width:\s*720px\)[\s\S]*?\.chat-titlebar > \.task-pair-status-panel\.is-mobile\.is-collapsed\s*\{([^}]*)\}/,
    )?.[1] ?? '';
    expect(mobileRule).toMatch(/margin:\s*0 0 0 auto/);
    // The titlebar already reserves the absolute actions. Deducting it again
    // from the strip is the regression measured by task-pair-mobile-layout.
    expect(mobileRule).toMatch(/max-width:\s*100%/);
    expect(mobileRule).not.toMatch(/max-width:[^;]*--chat-top-actions-reserve/);
    expect(mobileRule).toMatch(/flex:\s*0 0 auto/);
  });

  it('right-aligns the desktop collapsed task strip inside the reserved action area', () => {
    const desktopRule = css.match(
      /\.chat-titlebar > \.task-pair-status-panel\.is-collapsed\s*\{([^}]*)\}/,
    )?.[1] ?? '';
    expect(desktopRule).toMatch(/margin:\s*0 0 0 auto/);
    expect(desktopRule).toMatch(/max-width:\s*100%/);
    expect(css).toMatch(/\.chat-titlebar\s*\{[^}]*padding-right:\s*max\(8px, var\(--chat-top-actions-reserve/);
  });

  // iOS Safari's own long-press callout (the "Copy"/selection loupe) is a
  // separate mechanism from touch-action: none, and fires on the actual
  // touch target -- the input-surface div, since the video itself is
  // pointer-events:none -- unless explicitly suppressed. Without this, a
  // long-press meant to become a right-click showed the system callout
  // instead of ever reaching RemoteDesktopPanel's own gesture timer.
  it('suppresses iOS long-press callout on the remote-desktop touch surfaces', () => {
    const panelTargetRule = css.match(
      /\.remote-desktop-panel,\s*\.remote-desktop-panel \*\s*\{[^}]*\}/,
    )?.[0];
    expect(panelTargetRule, 'remote-desktop concrete-target suppression rule missing').toBeTruthy();
    expect(panelTargetRule).toMatch(/-webkit-touch-callout:\s*none\s*!important/);
    expect(panelTargetRule).toMatch(/-webkit-user-select:\s*none\s*!important/);
    expect(panelTargetRule).toMatch(/user-select:\s*none\s*!important/);
    expect(panelTargetRule).toMatch(/-webkit-user-drag:\s*none/);
    expect(panelTargetRule).toMatch(/-webkit-tap-highlight-color:\s*transparent/);

    const stageRule = css.match(/\.remote-desktop-stage\s*\{[^}]*\}/)?.[0];
    expect(stageRule, '.remote-desktop-stage rule missing').toBeTruthy();
    expect(stageRule).toMatch(/-webkit-touch-callout:\s*none/);
    expect(stageRule).toMatch(/-webkit-user-select:\s*none/);
    const surfaceRule = css.match(/\.remote-desktop-input-surface\s*\{[^}]*\}/)?.[0];
    expect(surfaceRule, '.remote-desktop-input-surface rule missing').toBeTruthy();
    expect(surfaceRule).toMatch(/-webkit-touch-callout:\s*none/);
    expect(surfaceRule).toMatch(/-webkit-user-select:\s*none/);

    const ringRule = css.match(/\.remote-desktop-touch-ring\s*\{[^}]*\}/)?.[0];
    expect(ringRule, '.remote-desktop-touch-ring rule missing').toBeTruthy();
    expect(ringRule).toMatch(/-webkit-touch-callout:\s*none\s*!important/);
    expect(ringRule).toMatch(/-webkit-user-select:\s*none\s*!important/);
    expect(ringRule).toMatch(/-webkit-user-drag:\s*none/);
  });

  it('keeps the touch cursor handle inside the stage independently of its remote click point', () => {
    const ring = css.match(/\.remote-desktop-touch-ring\s*\{[^}]*\}/)?.[0];
    expect(ring).toBeTruthy();
    expect(ring).toContain('--touch-ring-radius: 32px');
    expect(ring).toMatch(/left:\s*clamp\(min\(var\(--touch-ring-radius\),\s*50%\),\s*var\(--touch-ring-x\)/);
    expect(ring).toMatch(/top:\s*clamp\(min\(var\(--touch-ring-radius\),\s*50%\),\s*var\(--touch-ring-y\)/);
    expect(ring).toMatch(/max\(50%,\s*calc\(100%\s*-\s*var\(--touch-ring-radius\)\)\)/);
    expect(ring).toMatch(/width:\s*calc\(var\(--touch-ring-radius\)\s*\*\s*2\)/);
    expect(ring).toMatch(/height:\s*calc\(var\(--touch-ring-radius\)\s*\*\s*2\)/);
  });

  // Transport sessions zero the toolbar's left padding, and they are the only
  // sessions that render a Stop button -- so matching `.shortcuts` alone would
  // leave the exact case this alignment exists for still misaligned.
  it('aligns the toolbar with the composer box on both shortcut variants', () => {
    const desktopBlock = /@media \(min-width: 641px\) \{([\s\S]*?)\n\}/.exec(css);
    const inside = desktopBlock![1];
    expect(inside).toMatch(/\.shortcuts,\s*\n\s*\.shortcuts-transport\s*\{[^}]*padding-left/);
  });

  it('has no composer corner-grip styles left', () => {
    expect(css).not.toMatch(/\.controls-composer-resize-handle/);
    expect(css).not.toMatch(/\.composer-height-resizing-corner/);
  });

  // An unbalanced brace does not throw and does not blank the page: the parser
  // silently swallows everything after it into the unclosed block, so rules
  // stop applying while still being present in the file and still matching by
  // selector. That failure mode cost real debugging time; assert it directly.
  it('has balanced braces', () => {
    const stripped = css
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '');
    const open = (stripped.match(/\{/g) ?? []).length;
    const close = (stripped.match(/\}/g) ?? []).length;
    expect(close - open).toBe(0);
  });

  it('places every assignment-card child outside the 7px icon track', () => {
    // SessionButton has five possible children. CSS grid auto-placement put
    // the fourth child (work/execution health) into row 2 / column 1, whose
    // track is only 7px wide, rendering CJK one character per line. Keep every
    // child explicit so inserting optional CI cannot shift an earlier fact.
    const placement = (selector: string) => cssWithoutComments.match(
      new RegExp(`\\.${selector}\\s*\\{[^}]*\\}`),
    )?.[0];
    const expectPlacement = (selector: string, column: RegExp, row: number) => {
      const rule = placement(selector);
      expect(rule, `${selector} needs an explicit grid placement`).toBeTruthy();
      expect(rule).toMatch(column);
      expect(rule).toMatch(new RegExp(`grid-row:\\s*${row}(?:;|\\s)`));
    };

    expectPlacement('supervision-task-console-session-icon', /grid-column:\s*1(?:;|\s)/, 1);
    expectPlacement('supervision-task-console-session-copy', /grid-column:\s*2(?:;|\s)/, 1);
    expectPlacement('supervision-task-console-session-state', /grid-column:\s*3(?:;|\s)/, 1);
    expectPlacement('supervision-task-console-session-health', /grid-column:\s*2\s*\/\s*-1/, 2);
    expectPlacement('supervision-task-console-session-ci', /grid-column:\s*2\s*\/\s*-1/, 3);

    const readableFacts = cssWithoutComments.match(
      /\.supervision-task-console-session-state,\s*\.supervision-task-console-session-health,\s*\.supervision-task-console-session-ci\s*\{[^}]*\}/,
    )?.[0];
    expect(readableFacts, 'variable text facts need one shared safe-overflow rule').toBeTruthy();
    expect(readableFacts).toMatch(/min-width:\s*0/);
    expect(readableFacts).toMatch(/overflow:\s*hidden/);
    expect(readableFacts).toMatch(/text-overflow:\s*ellipsis/);
    expect(readableFacts).toMatch(/white-space:\s*nowrap/);
  });

  it('collapses the supervision console to one readable column with real touch targets on a phone', () => {
    // At ~375px the console still forced its role tracks into two columns while
    // every sibling grid collapsed to one, so the tracks overflowed the viewport.
    // The same breakpoint left every control at desktop density, well under the
    // 44px minimum tap target.
    // styles.css has many 640px blocks; select the one that owns the console.
    let mobile = '';
    for (let at = cssWithoutComments.indexOf('@media (max-width: 640px)');
      at !== -1;
      at = cssWithoutComments.indexOf('@media (max-width: 640px)', at + 1)) {
      const end = cssWithoutComments.indexOf('\n}', at);
      const block = cssWithoutComments.slice(at, end === -1 ? undefined : end);
      if (block.includes('.supervision-task-console-grid')) { mobile = block; break; }
    }
    expect(mobile, 'the console mobile breakpoint must exist').not.toBe('');

    const roleTracks = mobile.match(/\.supervision-task-console-role-tracks\s*\{[^}]*\}/)?.[0];
    expect(roleTracks, 'the mobile block must address the role tracks').toBeTruthy();
    expect(
      roleTracks,
      'role tracks must not stay two-up on a phone',
    ).not.toMatch(/grid-template-columns:\s*repeat\(2/);
    expect(roleTracks).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/);

    for (const selector of [
      '\\.supervision-task-console-tabs button',
      '\\.supervision-task-console-session',
      '\\.supervision-task-console-close',
    ]) {
      const rule = mobile.match(new RegExp(`${selector}\\s*\\{[^}]*\\}`))?.[0];
      expect(rule, `${selector} must be sized for touch on a phone`).toBeTruthy();
      expect(rule, `${selector} must meet the 44px tap target`).toMatch(/min-height:\s*44px/);
    }
  });

  // tsk_5zv. The running indicator was a 3.6s whole-card border/glow pulse
  // (`subcard-sci-fi`) that users could not identify at a glance. It is replaced
  // by a fast marquee on the BOTTOM edge only: the top 3px is the session accent
  // colour strip and must stay completely static and uncovered.
  describe('running session marquee (tsk_5zv)', () => {
    const runningTrack = () => cssWithoutComments.match(
      /\.subcard-running-pulse::after\s*\{[^}]*\}/,
    )?.[0];

    it('animates a bottom-edge track and never the top accent strip', () => {
      const track = runningTrack();
      expect(track, 'running needs a bottom-edge marquee track').toBeTruthy();
      // Pinned to the bottom edge...
      expect(track).toMatch(/bottom:\s*0/);
      // ...and explicitly NOT spanning from the top, which would sit over the
      // 3px accent strip.
      expect(track).not.toMatch(/\btop:\s*0/);
      expect(track).toMatch(/animation:/);
      // It must not intercept drag/reorder/close clicks.
      expect(track).toMatch(/pointer-events:\s*none/);
    });

    it('drives the marquee with GPU-composited transform/opacity at a fast rate with paint containment', () => {
      const track = runningTrack() ?? '';
      expect(track).toMatch(/contain:\s*layout\s+style\s+paint/);
      const name = track.match(/animation:\s*([\w-]+)\s+([\d.]+)s\s+(?:linear|ease-in-out)/);
      expect(name, 'marquee must specify an explicit duration and smooth timing').toBeTruthy();
      const seconds = Number(name?.[2]);
      expect(seconds).toBeGreaterThanOrEqual(0.6);
      expect(seconds).toBeLessThanOrEqual(1.4);
      const frames = cssWithoutComments.match(
        new RegExp(`@keyframes\\s+${name?.[1]}\\s*\\{[^@]*?\\}\\s*\\}`),
      )?.[0];
      expect(frames, 'the marquee keyframes must exist').toBeTruthy();
      expect(frames).toMatch(/opacity|transform/);
      expect(frames).not.toMatch(/background-position/);
      // The old slow whole-card pulse must be gone from the running class.
      const runningRule = cssWithoutComments.match(/\.subcard-running-pulse\s*\{[^}]*\}/)?.[0] ?? '';
      expect(runningRule).not.toMatch(/subcard-sci-fi/);
    });

    it('keeps a non-animated running signal and a static bottom edge under reduced motion', () => {
      // Regex cannot do this safely: a lazy scan can start at an EARLIER
      // reduced-motion block and run forward to this selector, so the assertion
      // passed even with the rule deleted (mutant M3 survived twice). Brace-match
      // each reduced-motion block and require the rule to live INSIDE one.
      const reducedBlocks: string[] = [];
      const marker = '@media (prefers-reduced-motion: reduce)';
      for (let at = cssWithoutComments.indexOf(marker); at !== -1; at = cssWithoutComments.indexOf(marker, at + 1)) {
        const open = cssWithoutComments.indexOf('{', at);
        if (open === -1) continue;
        let depth = 0;
        let close = open;
        for (; close < cssWithoutComments.length; close += 1) {
          const ch = cssWithoutComments[close];
          if (ch === '{') depth += 1;
          else if (ch === '}') { depth -= 1; if (depth === 0) break; }
        }
        reducedBlocks.push(cssWithoutComments.slice(open, close + 1));
      }
      const reduced = reducedBlocks.find((block) => block.includes('.subcard-running-pulse::after'));
      expect(reduced, 'reduced motion must neutralise the marquee').toBeTruthy();
      expect(reduced).toMatch(/animation:\s*none/);
      // Motion stops, but the edge stays visibly highlighted.
      expect(reduced).toMatch(/background/);
    });

    it('does not apply the marquee to idle cards', () => {
      // The track selector must be gated on the running class, never on the bare card.
      expect(cssWithoutComments).not.toMatch(/^\s*\.subcard::after\s*\{[^}]*animation:/m);
      expect(cssWithoutComments).not.toMatch(/^\s*\.subsession-card::after\s*\{[^}]*animation:/m);
    });

    it('leaves the top accent border owned by the session colour, unanimated', () => {
      // The running class may re-assert the accent colour, but must not animate it.
      const accentRules = cssWithoutComments.match(/\.subcard-running-pulse[^{]*\{[^}]*border-top[^}]*\}/g) ?? [];
      for (const rule of accentRules) {
        expect(rule).toMatch(/var\(--subsession-accent-color/);
        expect(rule).not.toMatch(/animation/);
      }
    });
  });

  it('disables font ligatures app-wide, so literal marker text like `<!-- ... -->` never renders as arrow-like glyphs', () => {
    // Owner report: the app font stack (Fira Code/Cascadia Code/SF Mono) has
    // contextual ligatures on by default, and chat prose and inline code
    // spans both inherit it (no separate font-family on .chat-rich-text or
    // .chat-inline-code) -- `<!-- IMCODES_TASK_END tsk_x -->` rendered as
    // "←!—— tsk_x ——→". jsdom cannot render fonts/ligatures itself, so this
    // pins the CSS rule that disables them, on `body` so no current or future
    // code span/plain-text element is exempt.
    const bodyRule = cssWithoutComments.match(/\nbody\s*\{[^}]*\}/)?.[0];
    expect(bodyRule).toBeTruthy();
    expect(bodyRule).toMatch(/font-variant-ligatures:\s*none/);
    expect(bodyRule).toMatch(/font-feature-settings:\s*"calt"\s*0,\s*"liga"\s*0/);
  });

  it('disables mobile WebKit/Blink text autosizing at root html while preserving html.native-ios-mac 115% scaling and normal chat bubble sizes', () => {
    const htmlMatch = cssWithoutComments.match(/(?:^|\n)html\s*\{[^}]*\}/);
    const htmlRule = htmlMatch?.[0];
    expect(htmlRule, 'base html rule missing').toBeTruthy();
    expect(htmlRule).toMatch(/-webkit-text-size-adjust:\s*100%/);
    expect(htmlRule).toMatch(/(?:^|[;\s])text-size-adjust:\s*100%/m);

    const iosMacMatch = cssWithoutComments.match(/(?:^|\n)html\.native-ios-mac\s*\{[^}]*\}/);
    const iosMacRule = iosMacMatch?.[0];
    expect(iosMacRule, 'html.native-ios-mac scaling rule missing').toBeTruthy();
    expect(iosMacRule).toMatch(/-webkit-text-size-adjust:\s*115%/);
    expect(iosMacRule).toMatch(/(?:^|[;\s])text-size-adjust:\s*115%/m);
    expect(iosMacMatch!.index!).toBeGreaterThan(htmlMatch!.index!);

    // Inheritance from html ensures descendants stop font boosting on mobile while
    // still inheriting 115% under html.native-ios-mac; descendant rules must not
    // re-pin text-size-adjust: 100% or alter base 14px / native-ios-mac 16px chat sizes.
    const bodyRule = cssWithoutComments.match(/\nbody\s*\{[^}]*\}/)?.[0] ?? '';
    expect(bodyRule).toMatch(/font-size:\s*14px/);
    expect(bodyRule).not.toMatch(/text-size-adjust/);

    const iosMacChatRule = cssWithoutComments.match(
      /html\.native-ios-mac\s+\.chat-user,[\s\S]*?html\.native-ios-mac\s+\.chat-bubble-content\s*\{[^}]*\}/,
    )?.[0];
    expect(iosMacChatRule).toMatch(/font-size:\s*var\(--imcodes-chat-font-size,\s*16px\)/);

    const chatUserRule = cssWithoutComments.match(/\n\.chat-user\s*\{[^}]*\}/)?.[0] ?? '';
    expect(chatUserRule).toMatch(/word-break:\s*break-all/);
    expect(chatUserRule).toMatch(/overflow-wrap:\s*break-word/);
    expect(chatUserRule).not.toMatch(/font-size|text-size-adjust/);

    const foldToggleRule = cssWithoutComments.match(/\n\.chat-user-message-fold-toggle\s*\{[^}]*\}/)?.[0] ?? '';
    expect(foldToggleRule).toMatch(/font-size:\s*11px/);

    const bubbleTimeRule = cssWithoutComments.match(/\n\.chat-bubble-time\s*\{[^}]*\}/)?.[0] ?? '';
    expect(bubbleTimeRule).toMatch(/font-size:\s*10px/);
  });

  it('disables compositor backdrop-filter blur under Mac iOS-on-Mac / desktop classes and mobile Capacitor iOS across all blurred selectors without affecting normal browsers or Android', () => {
    const blurRuleRe = /([^{}]+)\{([^{}]*backdrop-filter:\s*blur\([^{}]*)\}/g;
    const blurredSelectors: string[] = [];
    for (const match of cssWithoutComments.matchAll(blurRuleRe)) {
      for (const sel of match[1].split(',')) {
        const trimmed = sel.trim().replace(/\s+/g, ' ');
        if (trimmed) blurredSelectors.push(trimmed);
      }
    }
    expect(blurredSelectors.length).toBeGreaterThanOrEqual(25);

    const disableBlockMatch = cssWithoutComments.match(
      /(:is\(html\.native-ios-mac,\s*html\.native-mac-desktop\)[^\{]+)\{([^}]*backdrop-filter:\s*none[^}]*)\}/,
    );
    expect(disableBlockMatch, 'native-ios-mac / native-mac-desktop / ios backdrop-filter: none block missing').toBeTruthy();
    expect(disableBlockMatch![2]).toMatch(/-webkit-backdrop-filter:\s*none/);
    expect(disableBlockMatch![2]).toMatch(/backdrop-filter:\s*none/);

    const macOverriddenSelectors = new Set(
      disableBlockMatch![1]
        .split(/,(?![^()]*\))/)
        .map((s) => s.trim().replace(/^:is\(html\.native-ios-mac,\s*html\.native-mac-desktop\)\s+/, '').replace(/\s+/g, ' ')),
    );
    const iosOverriddenSelectors = new Set(
      disableBlockMatch![1]
        .split(/,(?![^()]*\))/)
        .map((s) => s.trim().replace(/^html\[data-native-platform="ios"\]\s+/, '').replace(/\s+/g, ' ')),
    );
    for (const selector of blurredSelectors) {
      expect(macOverriddenSelectors.has(selector), `Missing Mac backdrop-filter: none override for ${selector}`).toBe(true);
      expect(iosOverriddenSelectors.has(selector), `Missing mobile iOS backdrop-filter: none override for ${selector}`).toBe(true);
    }

    // SharedContextManagementPanel uses inline backdropFilter styles inside .shared-context-shell-tech.
    expect(cssWithoutComments).toMatch(
      /html\[data-native-platform="ios"\]\s+\.shared-context-shell-tech\s+\*,\s*:is\(html\.native-ios-mac,\s*html\.native-mac-desktop\)\s+\.shared-context-shell-tech\s+\*\s*\{[^}]*backdrop-filter:\s*none\s*!important/,
    );

    // remote-desktop-workspace.css context menu must also disable backdrop-filter under Mac & mobile iOS host selectors.
    const rdCss = readFileSync(resolve(__dirname, '../src/components/remote-desktop-workspace.css'), 'utf8');
    expect(rdCss).toMatch(
      /html\[data-native-platform="ios"\]\s+\.remote-desktop-wall-context-menu,\s*:is\(html\.native-ios-mac,\s*html\.native-mac-desktop\)\s+\.remote-desktop-wall-context-menu\s*\{[^}]*backdrop-filter:\s*none/,
    );

    // global-task-mode-brief.css modal backdrop must also disable backdrop-filter under Mac & mobile iOS host selectors.
    const gtCss = readFileSync(resolve(__dirname, '../src/components/global-task-mode-brief.css'), 'utf8');
    expect(gtCss).toMatch(
      /html\[data-native-platform="ios"\]\s+\.global-task-brief-hud-backdrop,\s*:is\(html\.native-ios-mac,\s*html\.native-mac-desktop\)\s+\.global-task-brief-hud-backdrop\s*\{[^}]*backdrop-filter:\s*none/,
    );

    // Root background aligns with #080d16 under native-ios-mac / native-mac-desktop only.
    expect(cssWithoutComments).toMatch(
      /:is\(html\.native-ios-mac,\s*html\.native-mac-desktop\),\s*:is\(html\.native-ios-mac,\s*html\.native-mac-desktop\)\s+body,\s*:is\(html\.native-ios-mac,\s*html\.native-mac-desktop\)\s+#app\s*\{[^}]*background-color:\s*var\(--chrome-bg\)/,
    );

    // Mobile Capacitor iOS disables continuous idle conic-gradient orbit animation and heavy multi-layer box-shadows on the composer.
    expect(cssWithoutComments).toMatch(
      /html\[data-native-platform="ios"\]\s+\.controls-composer-voice-ready:not\(\.controls-composer-voice-holding\)::after\s*\{[^}]*animation:\s*none/,
    );
    expect(cssWithoutComments).toMatch(
      /html\[data-native-platform="ios"\]\s+\.controls-composer-voice-pending\s+\.controls-input\s*\{[^}]*box-shadow:/,
    );

    // Late blur rules added after the primary block must also be overridden after their last definition.
    const lastBlurIdx = cssWithoutComments.lastIndexOf('backdrop-filter: blur(');
    const lateDisableTail = cssWithoutComments.slice(lastBlurIdx);
    for (const sel of ['.pinch-task-mode-hint', '.client-downloads-overlay', '.pc-app-update-banner', '.cc-preset-manager-overlay']) {
      expect(lateDisableTail).toContain(`html[data-native-platform="ios"] ${sel}`);
      expect(lateDisableTail).toContain(`:is(html.native-ios-mac, html.native-mac-desktop) ${sel}`);
    }
  });

  it('keeps desktop Cloud Docs / ONLYOFFICE chrome intact and compacts <=767px mobile chrome while hiding redundant editor role pill', () => {
    const media600Idx = cssWithoutComments.indexOf('@media (max-width: 600px)');
    expect(media600Idx).toBeGreaterThan(-1);
    const desktopCss = cssWithoutComments.slice(0, media600Idx);
    expect(desktopCss).not.toContain('.office-preview-toolbar.has-mode-toggle .office-preview-role-pill');

    const media767Blocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*767px\)/);
    const mobilePreviewBlock = media767Blocks.find((block) => block.includes('.office-preview-toolbar'));
    expect(mobilePreviewBlock).toBeTruthy();

    expect(extractDirectStyleRule(mobilePreviewBlock!, /\.cloud-docs-preview-header\s*/)).toMatch(/min-height:\s*30px/);
    expect(extractDirectStyleRule(mobilePreviewBlock!, /\.cloud-docs-preview-header\s*/)).toMatch(/padding:\s*2px 8px/);
    expect(extractDirectStyleRule(mobilePreviewBlock!, /\.office-preview-toolbar\s*/)).toMatch(/min-height:\s*26px/);
    expect(extractDirectStyleRule(mobilePreviewBlock!, /\.office-preview-toolbar\s*/)).toMatch(/padding:\s*2px 6px\s*!important/);
    expect(
      extractDirectStyleRule(mobilePreviewBlock!, /\.office-preview-toolbar\.has-mode-toggle\s+\.office-preview-role-pill\s*/),
    ).toMatch(/display:\s*none/);
    expect(extractDirectStyleRule(mobilePreviewBlock!, /\.office-preview-role-pill\s*/)).not.toMatch(/display:\s*none/);
  });

  it('centers the mobile sub-session footer status inline and transfers bottom safe-area inset from .subsession-bar', () => {
    const mobile640Blocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*640px\)/);
    const mobileSubBarBlock = mobile640Blocks.find((b) => b.includes('.subsession-bar'));
    expect(mobileSubBarBlock).toBeTruthy();
    const mobileSubBarRule = extractDirectStyleRule(mobileSubBarBlock!, /\.subsession-bar\s*/);
    expect(mobileSubBarRule).not.toMatch(/safe-area-inset-bottom/);

    const footerRule = cssWithoutComments.match(/^\.subcard-mobile-footer-status\s*\{[^}]*\}/m)?.[0];
    expect(footerRule).toBeTruthy();
    expect(footerRule).toMatch(/display:\s*flex/);
    expect(footerRule).toMatch(/align-items:\s*center/);
    expect(footerRule).toMatch(/justify-content:\s*center/);
    expect(footerRule).toMatch(/white-space:\s*nowrap/);
    expect(footerRule).toMatch(/safe-area-inset-bottom/);

    // Expanded mobile cards absorb excess bottom safe-area inset cleanly via --subcard-h + min-height: 0 preview without altering desktop cards
    const expandedCardRule = cssWithoutComments.match(/\.subcard-bar-mobile-expanded\s+\.subcard\s*\{[^}]*\}/)?.[0];
    expect(expandedCardRule).toBeTruthy();
    expect(expandedCardRule).toMatch(/max-height:\s*calc\(var\(--subcard-h,\s*250px\)/);
    expect(cssWithoutComments).toMatch(/\.subcard-bar-mobile-expanded\s+\.subcard-preview\s*\{\s*min-height:\s*0;\s*\}/);
    const inlineFooterContainerRule = cssWithoutComments.match(/^\.subcard-bar-mobile-inline-footer\s*\{[^}]*\}/m)?.[0];
    expect(inlineFooterContainerRule).toBeTruthy();
    expect(inlineFooterContainerRule).toMatch(/safe-area-inset-bottom/);

    const inlineFooterRule = cssWithoutComments.match(/\.subcard-mobile-footer-status\.subcard-mobile-footer-status-inline\s*\{[^}]*\}/)?.[0];
    expect(inlineFooterRule).toBeTruthy();
    expect(inlineFooterRule).toMatch(/flex:\s*1\s+1\s+0%/);
    expect(inlineFooterRule).toMatch(/min-width:\s*0/);
    expect(inlineFooterRule).toMatch(/justify-content:\s*center/);
    expect(inlineFooterRule).not.toMatch(/position:\s*absolute/);

    // Desktop glass styling must not re-introduce padding or the wide gap
    // over either of the compact mobile toolbar variants.
    expect(cssWithoutComments).toMatch(/\.layout\s+\.subcard-bar:not\(\.subcard-bar-mobile\)\s+\.subcard-toolbar\s*\{[^}]*padding:\s*4px 12px 2px/);
    expect(cssWithoutComments).not.toMatch(/\.layout\s+\.subcard-toolbar\s*\{[^}]*padding:/);

    const inlineToolbarBtnRule = cssWithoutComments.match(/\.subcard-bar-mobile-inline-footer\s+\.subcard-toolbar-btn\s*\{[^}]*\}/)?.[0];
    expect(inlineToolbarBtnRule).toBeTruthy();
    expect(inlineToolbarBtnRule).toMatch(/flex-shrink:\s*0/);

    const inlineToolbarAddRule = cssWithoutComments.match(/\.subcard-bar-mobile-inline-footer\s+\.subcard-toolbar-add\s*\{[^}]*\}/)?.[0];
    expect(inlineToolbarAddRule).toBeTruthy();
    expect(inlineToolbarAddRule).toMatch(/flex-shrink:\s*0/);

    const mobileFooterClockRule = cssWithoutComments.match(/^\.subcard-mobile-footer-clock\s*\{[^}]*\}/m)?.[0];
    expect(mobileFooterClockRule).toBeTruthy();
    expect(mobileFooterClockRule).toMatch(/font-size:\s*9px/);
    expect(mobileFooterClockRule).toMatch(/flex-shrink:\s*0/);

    const mobileFooterBadgeRule = cssWithoutComments.match(/^\.subcard-mobile-footer-status\s+\.badge\s*\{[^}]*\}/m)?.[0];
    expect(mobileFooterBadgeRule).toBeTruthy();
    expect(mobileFooterBadgeRule).toMatch(/flex-shrink:\s*0/);

    const narrowMobileBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*430px\)/);
    expect(narrowMobileBlocks.some((b) => b.includes('.subcard-mobile-footer-status-inline .subcard-mobile-footer-clock .daemon-local-clock-date'))).toBe(true);

    // Keyboard open / input-focused continues to hide the entire .subcard-bar (including the footer inside it)
    expect(cssWithoutComments).toMatch(/:root:not\(\.subcard-input-focused\)\.input-focused\s+\.subcard-bar:not\(:focus-within\)\s*\{\s*display:\s*none/);
    expect(cssWithoutComments).toMatch(/:root:not\(\.subcard-input-focused\)\.kb-open\s+\.subcard-bar:not\(:focus-within\)\s*\{\s*display:\s*none/);
  });

  it('upgrades remote-desktop top chrome and toolbar with dark-cyan HUD surfaces, semantic accents, and no backdrop-filter', () => {
    const rdWorkspaceCss = readFileSync(
      resolve(__dirname, '../src/components/remote-desktop-workspace.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '');

    const desktopRdCss = rdWorkspaceCss.slice(0, rdWorkspaceCss.indexOf('@media (max-width: 700px)'));
    const tabbarRules = Array.from(
      desktopRdCss.matchAll(/^\.remote-desktop-workspace-tabbar\s*\{[^}]*\}/gm),
    ).map((m) => m[0]).join('\n');
    expect(tabbarRules).toMatch(/var\(--chrome-bg\)/);
    expect(tabbarRules).toMatch(/border-bottom:\s*1px solid rgb\(34 211 238/);
    expect(desktopRdCss).toMatch(/\.remote-desktop-workspace-host-tab\.is-active\s*\{[^}]*var\(--chrome-panel\)/);
    expect(desktopRdCss).toMatch(/\.remote-desktop-workspace-host-tab\.is-active::before\s*\{[^}]*var\(--chrome-accent\)/);

    const desktopStylesCss = cssWithoutComments.slice(0, cssWithoutComments.indexOf('@media (max-width: 720px)'));
    const toolbarRules = Array.from(
      desktopStylesCss.matchAll(/^\.remote-desktop-toolbar\s*\{[^}]*\}/gm),
    ).map((m) => m[0]).join('\n');
    const qualityPopoverRule = desktopStylesCss.match(/^\.remote-desktop-quality-popover\s*\{[^}]*\}/m)?.[0];
    expect(toolbarRules).toBeTruthy();
    expect(qualityPopoverRule).toBeTruthy();
    // Toolbar uses IM.codes cockpit tokens, cyan HUD segmented borders, emerald armed state, and amber unlock accent.
    expect(toolbarRules).toMatch(/var\(--chrome-panel\)[\s\S]*var\(--chrome-bg\)/);
    expect(desktopStylesCss).toMatch(
      /\.remote-desktop-toolbar button\[aria-pressed="true"\],\s*\.remote-desktop-toolbar button\[aria-expanded="true"\],\s*\.remote-desktop-display-tabs button\[aria-selected="true"\]\s*\{[^}]*inset 0 -2px 0 rgb\(34 211 238/,
    );
    expect(desktopStylesCss).toMatch(
      /\.remote-desktop-mode-switch button:last-child\[aria-pressed="true"\]\s*\{[^}]*inset 0 -2px 0 rgb\(52 211 153/,
    );
    expect(desktopStylesCss).toMatch(
      /\.remote-desktop-toolbar \.remote-desktop-unlock-trigger\s*\{[^}]*rgb\(245 158 11/,
    );

    // Neither toolbar nor workspace tabbar/chrome introduces backdrop-filter compositor blur.
    expect(tabbarRules).not.toMatch(/backdrop-filter/);
    expect(toolbarRules).not.toMatch(/backdrop-filter/);
    expect(qualityPopoverRule).not.toMatch(/backdrop-filter/);
    expect(toolbarRules).toMatch(/flex-wrap:\s*nowrap/);

    const mobileBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*720px\)/);
    const mobileRdCss = mobileBlocks.find((b) => b.includes('.remote-desktop-toolbar-primary')) ?? '';
    expect(mobileRdCss).toBeTruthy();
    expect(mobileRdCss).toMatch(/\.remote-desktop-toolbar\s*\{[^}]*flex-wrap:\s*nowrap[^}]*min-height:\s*36px/);
    expect(mobileRdCss).toMatch(/\.remote-desktop-toolbar-shell:not\(\.is-tools-open\)\s+\.remote-desktop-toolbar-secondary\s*\{\s*display:\s*none;\s*\}/);
    expect(mobileRdCss).toMatch(/\.remote-desktop-toolbar-shell\.is-tools-open\s+\.remote-desktop-toolbar-secondary\s*\{[^}]*position:\s*absolute[^}]*max-width:\s*calc\(100%\s*-\s*16px\)/);

    // @media (max-height: 520px) must NOT set `.remote-desktop-toolbar > * { flex: 0 0 auto; }` on mobile <=720px
    // (otherwise it overrides .remote-desktop-toolbar-primary flex: 1 1 auto and pushes pinned triggers off-screen).
    const shortViewportBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-height:\s*520px\)(?!\s*and)/);
    const shortViewportRdCss = shortViewportBlocks.find((b) => b.includes('.remote-desktop-toolbar')) ?? '';
    expect(shortViewportRdCss).toBeTruthy();
    expect(shortViewportRdCss).not.toMatch(/\.remote-desktop-toolbar\s*>\s*\*/);
    expect(shortViewportRdCss).toMatch(/\.remote-desktop-toolbar-primary\s*>\s*\*/);

    const wideShortViewportBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-height:\s*520px\)\s*and\s*\(min-width:\s*721px\)/);
    const wideShortRdCss = wideShortViewportBlocks.find((b) => b.includes('.remote-desktop-toolbar')) ?? '';
    expect(wideShortRdCss).toMatch(/\.remote-desktop-toolbar\s*\{[^}]*overflow-x:\s*auto/);
    expect(wideShortRdCss).toMatch(/\.remote-desktop-toolbar\s*>\s*\*\s*\{[^}]*flex:\s*0\s+0\s+auto/);

    // Clipboard status toast must stack above the open mobile secondary tools tray (which occupies the same top offset).
    const toastZ = Number(cssWithoutComments.match(/\.remote-desktop-clipboard-toast\s*\{[^}]*z-index:\s*(\d+)/)?.[1] ?? 0);
    const trayZ = Number(mobileRdCss.match(/\.remote-desktop-toolbar-shell\.is-tools-open\s+\.remote-desktop-toolbar-secondary\s*\{[^}]*z-index:\s*(\d+)/)?.[1] ?? 0);
    expect(toastZ).toBeGreaterThan(0);
    expect(trayZ).toBeGreaterThan(0);
    expect(toastZ).toBeGreaterThan(trayZ);
  });

  it('keeps CloudDocs mini-chat flex wrappers bounded (min-height: 0) and inner .chat-view touch/wheel scrollable', () => {
    const viewWrapRule = cssWithoutComments.match(/\.chat-view-wrap\s*\{[^}]*\}/)?.[0];
    const chatMainRule = cssWithoutComments.match(/\.chat-main\s*\{[^}]*\}/)?.[0];
    const miniMessagesRule = cssWithoutComments.match(/\.cloud-docs-mini-chat-messages\s*\{[^}]*\}/)?.[0];
    const miniChatViewRule = cssWithoutComments.match(/\.cloud-docs-mini-chat-messages\s+\.chat-view\s*\{[^}]*\}/)?.[0];

    expect(viewWrapRule).toMatch(/min-height:\s*0/);
    expect(chatMainRule).toMatch(/min-height:\s*0/);
    expect(miniMessagesRule).toMatch(/min-height:\s*0/);
    expect(miniMessagesRule).toMatch(/overflow:\s*hidden/);
    expect(miniChatViewRule).toMatch(/min-height:\s*0/);
    expect(miniChatViewRule).toMatch(/overflow-y:\s*auto/);
    expect(miniChatViewRule).toMatch(/overflow-x:\s*hidden/);
    expect(miniChatViewRule).toMatch(/overscroll-behavior:\s*contain/);
    expect(miniChatViewRule).toMatch(/-webkit-overflow-scrolling:\s*touch/);
    expect(miniChatViewRule).toMatch(/touch-action:\s*pan-y/);
  });

  it('bounds CloudDocs ONLYOFFICE preview flex chain and bottom tabs on mobile without breaking non-ONLYOFFICE scrolling', () => {
    const previewHeaderRule = cssWithoutComments.match(/\.cloud-docs-preview-header\s*\{[^}]*\}/)?.[0];
    const previewStageRule = cssWithoutComments.match(/\.cloud-docs-preview-stage\s*\{[^}]*\}/)?.[0];
    const embeddedStageRule = cssWithoutComments.match(/\.cloud-docs-preview-stage:has\(>\s*\.office-preview-embedded\)\s*\{[^}]*\}/)?.[0];
    const cloudDocsMobileShellRule = cssWithoutComments.match(/\.floating-panel\.is-mobile:has\(>\s*\.floating-panel-content\s*>\s*\.cloud-docs-panel\),\s*\.floating-panel\.is-mobile\.cloud-docs-floating-panel\s*\{[^}]*\}/)?.[0];
    const fbMobilePreviewRule = cssWithoutComments.match(/\.fb-body-split\s+\.fb-preview:has\(\.office-preview-embedded\)\s*\{[^}]*\}/)?.[0];
    const fullscreenRule = cssWithoutComments.match(/\.office-preview-embedded\.is-fullscreen\s*\{[^}]*\}/)?.[0];
    const floatingFullscreenParentRule = cssWithoutComments.match(/\.floating-panel:has\(\.office-preview-embedded\.is-fullscreen\)\s*\{[^}]*\}/)?.[0];
    const cloudDocsPanelRule = cssWithoutComments.match(/\.cloud-docs-panel\s*\{[^}]*\}/)?.[0];
    const officeEmbeddedBaseRule = cssWithoutComments.match(/\.office-preview-embedded\s*\{[^}]*\}/)?.[0];
    const editorHostRule = cssWithoutComments.match(/\.office-preview-editor-wrap\s*>\s*\.office-preview-editor-host\s*\{[^}]*\}/)?.[0];
    const iframeRule = cssWithoutComments.match(/\.office-preview-editor-wrap\s*>\s*div,\s*\.office-preview-editor-wrap\s+iframe\s*\{[^}]*\}/)?.[0];

    expect(previewHeaderRule).toMatch(/flex-shrink:\s*0/);
    expect(previewStageRule).toMatch(/min-height:\s*0/);
    expect(previewStageRule).toMatch(/overflow:\s*auto/);
    expect(embeddedStageRule).toMatch(/overflow:\s*hidden/);
    expect(cloudDocsMobileShellRule).toMatch(/width:\s*100%\s*!important/);
    expect(cloudDocsMobileShellRule).toMatch(/height:\s*var\(--vvh,\s*100%\)\s*!important/);
    expect(fbMobilePreviewRule).toMatch(/width:\s*100%/);
    expect(fbMobilePreviewRule).toMatch(/height:\s*var\(--vvh,\s*100%\)/);
    expect(fullscreenRule).toMatch(/width:\s*100%\s*!important/);
    expect(fullscreenRule).toMatch(/height:\s*var\(--vvh,\s*100%\)\s*!important/);
    expect(fullscreenRule).toMatch(/min-height:\s*var\(--vvh,\s*100%\)\s*!important/);
    expect(floatingFullscreenParentRule).toMatch(/z-index:\s*9999\s*!important/);
    expect(cloudDocsPanelRule).toMatch(/overscroll-behavior:\s*contain/);
    expect(cloudDocsPanelRule).toMatch(/touch-action:\s*pan-x\s+pan-y/);
    expect(officeEmbeddedBaseRule).toMatch(/overscroll-behavior:\s*contain/);
    expect(officeEmbeddedBaseRule).toMatch(/touch-action:\s*pan-x\s+pan-y/);
    expect(editorHostRule).toMatch(/width:\s*calc\(100%\s*\*\s*var\(--imcodes-ui-zoom,\s*1\)\)/);
    expect(editorHostRule).toMatch(/height:\s*calc\(100%\s*\*\s*var\(--imcodes-ui-zoom,\s*1\)\)/);
    expect(editorHostRule).toMatch(/zoom:\s*calc\(1\s*\/\s*var\(--imcodes-ui-zoom,\s*1\)\)/);
    expect(iframeRule).toMatch(/height:\s*100%\s*!important/);
    expect(iframeRule).toMatch(/max-height:\s*100%\s*!important/);

    const app = readFileSync(resolve(__dirname, '../src/app.tsx'), 'utf8');
    expect(app).toMatch(/id=\{DESKTOP_WINDOW_IDS\.cloudDocs\}[\s\S]*?maximizeFullViewport/);

    for (const mq of [/@media \(max-width:\s*600px\)/, /@media \(max-width:\s*767px\)/]) {
      const blocks = extractBalancedAtRuleBlocks(cssWithoutComments, mq);
      expect(blocks.length).toBeGreaterThan(0);
      const mobileBlock = blocks.join('\n');
      const mobileStage = extractDirectStyleRule(mobileBlock, /\.cloud-docs-preview-stage:has\(>\s*\.office-preview-embedded:not\(\.is-fullscreen\)\)/);
      const mobileEmbedded = extractDirectStyleRule(mobileBlock, /\.office-preview-embedded:not\(\.is-fullscreen\)/);
      const mobileWrap = extractDirectStyleRule(mobileBlock, /\.office-preview-editor-wrap/);
      expect(mobileStage).toMatch(/overflow:\s*hidden/);
      expect(mobileStage).toMatch(/env\(safe-area-inset-bottom/);
      expect(mobileEmbedded).toMatch(/min-height:\s*0\s*!important/);
      expect(mobileEmbedded).toMatch(/overflow:\s*hidden/);
      expect(mobileWrap).toMatch(/min-height:\s*0\s*!important/);
      expect(mobileWrap).toMatch(/overflow:\s*hidden/);
    }
  });

  it('keeps .voice-hold-hud-card bottom clearance dynamic above .controls-composer with bounded @container fallbacks', () => {
    const hudRule = cssWithoutComments.match(/\.voice-hold-hud\s*\{[^}]*\}/)?.[0];
    const cardRule = cssWithoutComments.match(/\.voice-hold-hud-card\s*\{[^}]*\}/)?.[0];
    expect(hudRule, '.voice-hold-hud rule missing').toBeTruthy();
    expect(cardRule, '.voice-hold-hud-card rule missing').toBeTruthy();
    expect(hudRule).toMatch(/pointer-events:\s*none/);
    expect(hudRule).toContain('--voice-hud-safe-bottom');
    expect(cardRule).toContain('var(--voice-hud-bottom-clearance');
    expect(cardRule).toContain('clamp(');

    const container420 = extractBalancedAtRuleBlocks(cssWithoutComments, /@container\s*\(max-height:\s*420px\)/).join('\n');
    const container300 = extractBalancedAtRuleBlocks(cssWithoutComments, /@container\s*\(max-height:\s*300px\)/).join('\n');
    expect(container420).toContain('--voice-hud-bottom-clearance');
    expect(container420).toContain('--voice-hold-side-zone-offset-y');
    expect(container420).toContain('100cqh');
    expect(container300).toContain('--voice-hud-bottom-clearance');
    expect(container300).toContain('--voice-hold-side-zone-offset-y');
    expect(container300).toContain('100cqh');
    const sideZoneRule = cssWithoutComments.match(/\.voice-hold-zone-cancel,\s*\.voice-hold-zone-edit\s*\{[^}]*\}/)?.[0];
    expect(sideZoneRule, 'side zone vertical offset rule missing').toBeTruthy();
    expect(sideZoneRule).toMatch(/position:\s*relative/);
    expect(sideZoneRule).toContain('--voice-hold-side-zone-offset-y');
    expect(cssWithoutComments).toContain('.voice-hold-starting-spinner');
    const reducedMotion = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(prefers-reduced-motion:\s*reduce\)/).join('\n');
    expect(reducedMotion).toContain('.voice-hold-starting-spinner');
  });

  it('floats .global-task-mode-badge as an out-of-flow top-right superscript without widening the entry button', () => {
    const entryBtnRule = cssWithoutComments.match(
      /\.global-task-mode-entry-btn,\s*html\.native-ios-mac\s+\.global-task-mode-entry-btn\s*\{[^}]*\}/,
    )?.[0];
    expect(entryBtnRule, '.global-task-mode-entry-btn rule missing').toBeTruthy();
    expect(entryBtnRule).toMatch(/position:\s*relative/);
    expect(entryBtnRule).toMatch(/overflow:\s*visible/);

    const badgeRule = cssWithoutComments.match(/\.global-task-mode-badge\s*\{[^}]*\}/)?.[0];
    expect(badgeRule, '.global-task-mode-badge rule missing').toBeTruthy();
    expect(badgeRule).toMatch(/position:\s*absolute/);
    expect(badgeRule).toMatch(/top:\s*-4px/);
    expect(badgeRule).toMatch(/right:\s*-4px/);
    expect(badgeRule).toMatch(/pointer-events:\s*none/);
    expect(badgeRule).toMatch(/min-width:\s*14px/);
    expect(badgeRule).toMatch(/height:\s*14px/);
    expect(badgeRule).toMatch(/font-size:\s*9px/);
    expect(badgeRule).toMatch(/background:\s*#14b8a6/);
    expect(badgeRule).toMatch(/color:\s*#042f2e/);

    const attentionBadgeRule = cssWithoutComments.match(
      /\.global-task-mode-entry-btn\.is-attention\s+\.global-task-mode-badge\s*\{[^}]*\}/,
    )?.[0];
    expect(attentionBadgeRule, 'attention badge rule missing').toBeTruthy();
    expect(attentionBadgeRule).toMatch(/background:\s*#f59e0b/);
    expect(attentionBadgeRule).toMatch(/color:\s*#451a03/);
  });

  it('docks expanded desktop TaskPairStatusPanel full-height inside .chat-main above .session-usage-footer with internal row scroll', () => {
    const topLevelCss = `{\n${cssWithoutComments}\n}`;
    const mainExpandedRule = extractDirectStyleRule(topLevelCss, /\.chat-main\s*>\s*\.task-pair-status-panel:not\(\.is-collapsed\)\s*/);
    expect(mainExpandedRule, '.chat-main > .task-pair-status-panel:not(.is-collapsed) rule missing').toBeTruthy();
    expect(mainExpandedRule).toMatch(/position:\s*absolute/);
    expect(mainExpandedRule).toMatch(/top:\s*40px/);
    expect(mainExpandedRule).toMatch(/right:\s*0/);
    expect(mainExpandedRule).toMatch(/bottom:\s*0/);
    expect(mainExpandedRule).toMatch(/height:\s*auto/);
    expect(mainExpandedRule).toMatch(/max-height:\s*none/);
    expect(mainExpandedRule).toMatch(/overflow:\s*hidden/);

    const bodyRule = extractDirectStyleRule(topLevelCss, /\.task-pair-status-body\s*/) ?? '';
    expect(bodyRule).toMatch(/flex:\s*1\s+1\s+auto/);
    expect(bodyRule).toMatch(/min-height:\s*0/);
    expect(bodyRule).toMatch(/overflow:\s*hidden/);

    const rowsRule = extractDirectStyleRule(topLevelCss, /\.task-pair-status-rows\s*/) ?? '';
    expect(rowsRule).toMatch(/flex:\s*1\s+1\s+auto/);
    expect(rowsRule).toMatch(/min-height:\s*0/);
    expect(rowsRule).toMatch(/overflow-y:\s*auto/);

    const titlebarCollapsedRule = extractDirectStyleRule(topLevelCss, /\.chat-titlebar\s*>\s*\.task-pair-status-panel\.is-collapsed\s*/) ?? '';
    expect(titlebarCollapsedRule).toMatch(/position:\s*static/);
    expect(titlebarCollapsedRule).toMatch(/height:\s*auto/);
  });

  it('layers .chat-tts-settings-popover above .global-task-mode-overlay (below 10050) and separates Task Mode TTS & server filter controls', () => {
    const topLevelCss = `{\n${cssWithoutComments}\n}`;
    const popoverRule = extractDirectStyleRule(topLevelCss, /\.chat-tts-settings-popover\s*/) ?? '';
    const overlayRule = extractDirectStyleRule(topLevelCss, /\.global-task-mode-overlay\s*/) ?? '';
    const appUpdateBackdropRule = extractDirectStyleRule(topLevelCss, /\.task-pair-close-confirm-backdrop\s*/) ?? '';
    const popoverZ = Number(popoverRule.match(/z-index:\s*(\d+)/)?.[1] ?? NaN);
    const overlayZ = Number(overlayRule.match(/z-index:\s*(\d+)/)?.[1] ?? NaN);
    const backdropZ = Number(appUpdateBackdropRule.match(/z-index:\s*(\d+)/)?.[1] ?? NaN);
    expect(Number.isFinite(popoverZ)).toBe(true);
    expect(Number.isFinite(overlayZ)).toBe(true);
    expect(Number.isFinite(backdropZ)).toBe(true);
    expect(popoverZ).toBeGreaterThan(overlayZ);
    expect(popoverZ).toBeLessThan(backdropZ);

    const serverWrapRule = extractDirectStyleRule(topLevelCss, /\.global-task-mode-topbar-right\s+\.global-task-server-filter-wrap\s*/) ?? '';
    const ttsBtnRule = extractDirectStyleRule(topLevelCss, /\.global-task-mode-topbar-right\s+\.chat-tts-settings-btn\s*/) ?? '';
    expect(serverWrapRule).toMatch(/margin-left:\s*8px/);
    expect(ttsBtnRule).toMatch(/min-width:\s*22px/);

    const mobile720 = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*720px\)/).join('\n');
    expect(mobile720).toMatch(/\.global-task-mode-topbar-right\s+\.global-task-server-filter-wrap\s*\{[^}]*margin-left:\s*6px/);
    expect(mobile720).toMatch(/\.global-task-mode-topbar-right\s+\.chat-tts-settings-btn\s*\{[^}]*min-width:\s*21px/);

    const mobile350 = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*350px\)/).join('\n');
    expect(mobile350).toMatch(/\.chat-titlebar:has\([^)]*\.task-pair-status-panel\.is-mobile\.is-collapsed\)\s+\.chat-tts-settings-btn\s*\{[^}]*width:\s*15px/);
  });

  it('scrolls the Task Mode filter as one surface and gives each conversation drawer the full server grid width', () => {
    const topLevelCss = `{\n${cssWithoutComments}\n}`;
    const menu = extractDirectStyleRule(topLevelCss, /\.global-task-server-filter-menu\s*/) ?? '';
    expect(menu).toMatch(/max-height:/);
    expect(menu).toMatch(/overflow:\s*hidden/);

    const scroll = extractDirectStyleRule(topLevelCss, /\.global-task-filter-scroll\s*/) ?? '';
    expect(scroll).toMatch(/min-height:\s*0/);
    expect(scroll).toMatch(/overflow-y:\s*auto/);
    expect(scroll).toMatch(/overscroll-behavior:\s*contain/);
    expect(scroll).toMatch(/touch-action:\s*pan-y/);

    const grid = extractDirectStyleRule(topLevelCss, /\.global-task-server-filter-list\s*/) ?? '';
    expect(grid).toMatch(/flex:\s*0\s+0\s+auto/);
    expect(grid).toMatch(/overflow:\s*visible/);
    expect(grid).not.toMatch(/flex:\s*1\s+1\s+auto|min-height:\s*0|overflow-y:\s*auto/);
    expect(grid).toMatch(/grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
    const drawer = extractDirectStyleRule(topLevelCss, /\.global-task-server-filter-conversations\s*/) ?? '';
    expect(drawer).toMatch(/grid-column:\s*1\s*\/\s*-1/);

    const mobile640 = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*640px\)/).join('\n');
    expect(mobile640).toMatch(/\.global-task-server-filter-menu\s*\{[^}]*position:\s*fixed;[^}]*left:\s*10px;[^}]*right:\s*10px;/);
    expect(mobile640).toMatch(/\.global-task-server-filter-list\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);

    const name = extractDirectStyleRule(topLevelCss, /\.global-task-server-filter-name\s*/) ?? '';
    expect(name).toMatch(/overflow:\s*hidden/);
    expect(name).toMatch(/text-overflow:\s*ellipsis/);
    expect(name).toMatch(/white-space:\s*nowrap/);
  });

  it('gives outgoing human user bubbles a distinct soft pale-blue palette separated from assistant/agent/system and failed bubbles', () => {
    const topLevelCss = `{\n${cssWithoutComments}\n}`;

    const baseUserRule = extractDirectStyleRule(topLevelCss, /\.chat-user\s*/) ?? '';
    expect(baseUserRule).toMatch(/background:\s*#234b76/);
    expect(baseUserRule).toMatch(/color:\s*#f0f9ff/);

    const originUserRule = extractDirectStyleRule(topLevelCss, /\.chat-user\.chat-user-origin-user\s*/) ?? '';
    expect(originUserRule).toMatch(/max-width:\s*95%/);
    expect(originUserRule).not.toMatch(/max-width:\s*88%/);
    expect(originUserRule).toMatch(/margin-left:\s*auto/);
    expect(originUserRule).toMatch(/rgba\(64,\s*73,\s*88,\s*0\.94\)/);
    expect(originUserRule).toMatch(/rgba\(48,\s*56,\s*69,\s*0\.96\)/);
    expect(originUserRule).toMatch(/border:\s*1px solid rgba\(255,\s*255,\s*255,\s*0\.22\)/);
    expect(originUserRule).toMatch(/border-right:\s*2px solid rgba\(255,\s*255,\s*255,\s*0\.46\)/);
    expect(originUserRule).toMatch(/color:\s*#f8fafc/);
    expect(originUserRule).not.toMatch(/16,\s*35,\s*62|#1e3a5f|#145338|22,\s*92,\s*60/);

    const mobile640 = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*640px\)/).join('\n');
    expect(mobile640).not.toMatch(/\.chat-user\.chat-user-origin-user\s*\{[^}]*max-width/);

    const originAgentWidthRule = cssWithoutComments.match(/^\.chat-user\.chat-user-origin-agent\s*\{[^}]*width:\s*100%[^}]*\}/m)?.[0] ?? '';
    expect(originAgentWidthRule).toMatch(/width:\s*100%/);
    expect(originAgentWidthRule).toMatch(/max-width:\s*100%/);
    const originSystemWidthRule = cssWithoutComments.match(/^\.chat-user\.chat-user-origin-system\s*\{[^}]*width:\s*100%[^}]*\}/m)?.[0] ?? '';
    expect(originSystemWidthRule).toMatch(/width:\s*100%/);
    expect(originSystemWidthRule).toMatch(/max-width:\s*100%/);

    const originAgentRule = extractDirectStyleRule(topLevelCss, /\.chat-user\.chat-user-origin-agent,\s*\.chat-user\.chat-user-origin-system\s*/) ?? '';
    expect(originAgentRule).toMatch(/background:\s*#1d222b/);

    const failedUserRule = extractDirectStyleRule(topLevelCss, /\.chat-user\.chat-user-origin-user\.chat-failed\s*/) ?? '';
    expect(failedUserRule).toMatch(/background:\s*#3a1a1a/);

    const pendingOriginUserRule = extractDirectStyleRule(topLevelCss, /\.chat-user\.chat-user-origin-user\.chat-pending\s*/) ?? '';
    expect(pendingOriginUserRule).toMatch(/rgba\(40,\s*96,\s*154,\s*0\.56\)/);

    const originUserFoldRule = extractDirectStyleRule(topLevelCss, /\.chat-user\.chat-user-origin-user\s+\.chat-user-message-fold\.is-folded::after\s*/) ?? '';
    expect(originUserFoldRule).toMatch(/rgba\(56,\s*65,\s*80,\s*0\.96\)/);
    expect(originUserFoldRule).not.toMatch(/15,\s*41,\s*70|#1e3a5f|19,\s*80,\s*52|#145338/);

    const originUserToggleRule = extractDirectStyleRule(topLevelCss, /\.chat-user\.chat-user-origin-user\s+\.chat-user-message-fold-toggle\s*/) ?? '';
    expect(originUserToggleRule).toMatch(/border-color:\s*rgba\(255,\s*255,\s*255,\s*0\.26\)/);
    expect(originUserToggleRule).toMatch(/color:\s*#f1f5f9/);

    const originUserPreviewRule = extractDirectStyleRule(topLevelCss, /\.chat-user\.chat-user-origin-user\s+\.chat-local-image-preview\s*/) ?? '';
    expect(originUserPreviewRule).toMatch(/border:\s*1px solid rgba\(186,\s*230,\s*253,\s*0\.36\)/);
  });

  it('positions the floating chat history loading overlay at the top below .chat-titlebar rather than at bottom: 10px', () => {
    const topLevelCss = `{\n${cssWithoutComments}\n}`;
    const overlayRule = extractDirectStyleRule(topLevelCss, /\.chat-history-overlay\s*/) ?? '';
    expect(overlayRule).toBeTruthy();
    const topPx = Number(overlayRule.match(/top:\s*(\d+)px/)?.[1] ?? NaN);
    expect(Number.isFinite(topPx)).toBe(true);
    expect(topPx).toBeGreaterThanOrEqual(38);
    expect(overlayRule).not.toMatch(/bottom\s*:/);
    expect(overlayRule).toMatch(/left:\s*50%/);
    expect(overlayRule).toMatch(/transform:\s*translateX\(-50%\)/);
    expect(overlayRule).toMatch(/pointer-events:\s*none/);
  });

  it('styles .chat-sel-menu and .chat-sel-btn with frosted-glass cyan accents and danger/copied variants', () => {
    const topLevelCss = `{\n${cssWithoutComments}\n}`;
    const menuRule = cssWithoutComments.match(/^\.chat-sel-menu\s*\{[^}]*\}/m)?.[0] ?? '';
    expect(menuRule).toMatch(/background:\s*rgba\(15,\s*23,\s*42,\s*0\.88\)/);
    expect(menuRule).toMatch(/backdrop-filter:\s*blur\(14px\)/);
    expect(menuRule).toMatch(/border:\s*1px solid rgba\(56,\s*189,\s*248,\s*0\.22\)/);
    expect(menuRule).toMatch(/border-radius:\s*10px/);

    const btnRule = cssWithoutComments.match(/^\.chat-sel-btn\s*\{[^}]*\}/m)?.[0] ?? '';
    expect(btnRule).toMatch(/display:\s*inline-flex/);
    expect(btnRule).toMatch(/align-items:\s*center/);
    expect(btnRule).toMatch(/border-radius:\s*7px/);

    const dangerRule = extractDirectStyleRule(topLevelCss, /\.chat-sel-btn-danger\s*/) ?? '';
    expect(dangerRule).toMatch(/color:\s*#fca5a5/);

    const copiedRule = extractDirectStyleRule(topLevelCss, /\.chat-sel-btn\.copied\s*/) ?? '';
    expect(copiedRule).toMatch(/color:\s*#86efac/);
  });

  it('syncs the rotating conic-gradient marquee border to mobile Cloud Docs while preserving mobile/Android sizing and reduced-motion pause', () => {
    const topLevelCss = `{\n${cssWithoutComments}\n}`;

    const sharedMarqueeRule =
      extractDirectStyleRule(
        topLevelCss,
        /\.btn\.desktop-cloud-docs-marquee-btn,\s*html\.native-ios-mac \.btn\.desktop-cloud-docs-marquee-btn,\s*\.view-toggle\.mobile-cloud-docs-marquee-btn,\s*html\.native-ios-mac \.view-toggle\.mobile-cloud-docs-marquee-btn\s*/,
      ) ?? '';
    expect(sharedMarqueeRule).toMatch(/position:\s*relative/);
    expect(sharedMarqueeRule).toMatch(/isolation:\s*isolate/);
    expect(sharedMarqueeRule).toMatch(/overflow:\s*hidden/);
    expect(sharedMarqueeRule).toMatch(/border:\s*0/);
    expect(sharedMarqueeRule).toMatch(/background:\s*transparent/);
    expect(sharedMarqueeRule).not.toMatch(/backdrop-filter/);

    const mobileSizingRule =
      cssWithoutComments.match(
        /^\.view-toggle\.mobile-cloud-docs-marquee-btn,\s*\n?html\.native-ios-mac \.view-toggle\.mobile-cloud-docs-marquee-btn\s*\{[^}]*min-height:\s*28px[^}]*\}/m,
      )?.[0] ?? '';
    expect(mobileSizingRule).toMatch(/padding:\s*4px 7px/);
    expect(mobileSizingRule).toMatch(/min-height:\s*28px/);

    const beforeRule =
      extractDirectStyleRule(
        topLevelCss,
        /\.btn\.desktop-cloud-docs-marquee-btn::before,\s*\.view-toggle\.mobile-cloud-docs-marquee-btn::before\s*/,
      ) ?? '';
    expect(beforeRule).toMatch(/conic-gradient\(/);
    expect(beforeRule).toMatch(/animation:\s*desktop-cloud-docs-marquee-spin/);

    const afterRule =
      extractDirectStyleRule(
        topLevelCss,
        /\.btn\.desktop-cloud-docs-marquee-btn::after,\s*\.view-toggle\.mobile-cloud-docs-marquee-btn::after\s*/,
      ) ?? '';
    expect(afterRule).toMatch(/inset:\s*2px/);

    const pressedAfterRule =
      extractDirectStyleRule(
        topLevelCss,
        /\.btn\.desktop-cloud-docs-marquee-btn\[aria-pressed='true'\]::after,\s*\.view-toggle\.mobile-cloud-docs-marquee-btn\[aria-pressed='true'\]::after\s*/,
      ) ?? '';
    expect(pressedAfterRule).toMatch(/#1d4ed8/);

    const mobile420 = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*420px\)/).join('\n');
    expect(mobile420).toMatch(/\.mobile-server-actions\s+\.view-toggle\.mobile-cloud-docs-marquee-btn\s*\{[^}]*padding:\s*4px 6px/);

    expect(cssWithoutComments).toMatch(
      /html\[data-native-platform="android"\]\s+\.mobile-server-actions\s+\.view-toggle\.mobile-cloud-docs-marquee-btn\s*\{[^}]*padding:\s*3px 5px[^}]*border:\s*0[^}]*background:\s*transparent/s,
    );

    const reducedMotion = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(prefers-reduced-motion:\s*reduce\)/).join('\n');
    expect(reducedMotion).toMatch(
      /\.btn\.desktop-cloud-docs-marquee-btn::before,\s*\.view-toggle\.mobile-cloud-docs-marquee-btn::before\s*\{[^}]*animation:\s*none/,
    );
  });

  it('truncates long active voice service badges cleanly with ellipsis and keeps 7-locale voice keys in parity', () => {
    for (const selector of [
      /\.voice-hold-hud-service\s*\{[^}]*\}/,
      /\.voice-overlay-service-badge\s*\{[^}]*\}/,
      /\.voice-active-service-text\s*\{[^}]*\}/,
    ]) {
      const rule = cssWithoutComments.match(selector)?.[0] ?? '';
      expect(rule, String(selector)).toMatch(/overflow:\s*hidden/);
      expect(rule, String(selector)).toMatch(/text-overflow:\s*ellipsis/);
      expect(rule, String(selector)).toMatch(/white-space:\s*nowrap/);
    }
    const inlineChipsRule = cssWithoutComments.match(/\.voice-inline-chips\s*\{[^}]*\}/)?.[0] ?? '';
    expect(inlineChipsRule).toMatch(/position:\s*absolute/);
    expect(inlineChipsRule).toMatch(/pointer-events:\s*none/);
    expect(inlineChipsRule).toMatch(/flex-wrap:\s*nowrap/);
    const hudRootRule = cssWithoutComments.match(/#imcodes-voice-hud-root\s*\{[^}]*\}/)?.[0] ?? '';
    expect(hudRootRule).toMatch(/flex-wrap:\s*nowrap/);
    const hudChipRule = cssWithoutComments.match(/#imcodes-voice-hud-root\s+\.voice-active-service-chip[^{]*\{[^}]*\}/)?.[0] ?? '';
    expect(hudChipRule).toMatch(/pointer-events:\s*none/);
    expect(hudChipRule).toMatch(/max-width:/);
    const srStatusRule = cssWithoutComments.match(/\.voice-sr-status\s*\{[^}]*\}/)?.[0] ?? '';
    expect(srStatusRule).toMatch(/position:\s*absolute/);
    expect(srStatusRule).toMatch(/width:\s*1px/);
    expect(srStatusRule).toMatch(/height:\s*1px/);
    expect(srStatusRule).toMatch(/overflow:\s*hidden/);
    expect(srStatusRule).toMatch(/pointer-events:\s*none/);
    const localesDir = resolve(__dirname, '../src/i18n/locales');
    const enVoice = JSON.parse(readFileSync(join(localesDir, 'en.json'), 'utf8')).voice as Record<string, string>;
    expect(enVoice.engine_web).toBeTruthy();
    expect(enVoice.service_fallback_tag).toBeTruthy();
    const expectedKeys = Object.keys(enVoice).sort();
    for (const file of readdirSync(localesDir).filter((f) => f.endsWith('.json'))) {
      const bundle = JSON.parse(readFileSync(join(localesDir, file), 'utf8')).voice as Record<string, string>;
      expect(Object.keys(bundle).sort(), file).toEqual(expectedKeys);
    }
  });

  it('keeps pending ask.question dock uncapped in natural .chat-view bottom flow without nested scrolling, styles compact non-interactive answered cards, and stops highlight pulse on reduced motion', () => {
    const topLevelCss = `{\n${cssWithoutComments}\n}`;
    const scrollRegionRule = extractDirectStyleRule(topLevelCss, /\.chat-scroll-region\s*/) ?? '';
    expect(scrollRegionRule).toMatch(/position:\s*relative/);
    expect(scrollRegionRule).toMatch(/flex:\s*1/);
    expect(scrollRegionRule).toMatch(/min-height:\s*0/);

    const dockRule = extractDirectStyleRule(topLevelCss, /\.chat-pending-ask-dock\s*/) ?? '';
    expect(dockRule).toMatch(/flex:\s*0\s+0\s+auto/);
    expect(dockRule).toMatch(/width:\s*100%/);
    expect(dockRule).toMatch(/max-height:\s*none\b/);
    expect(dockRule).toMatch(/overflow:\s*visible\b/);
    expect(dockRule).not.toMatch(/max-height:\s+(?!none\b)/);
    expect(dockRule).not.toMatch(/overflow-y:\s*(auto|scroll)/);
    expect(dockRule).not.toMatch(/overscroll-behavior:/);
    expect(dockRule).not.toMatch(/border-top:/);

    const subwindowDockRule = extractDirectStyleRule(
      topLevelCss,
      /\.subsession-window\s+\.chat-pending-ask-dock,\s*\.floating-panel\s+\.chat-pending-ask-dock\s*/,
    );
    expect(subwindowDockRule).toBeUndefined();

    const mobileBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*720px\)/).join('\n');
    const mobileDockRule = mobileBlocks.match(/(?:^|\n)\s*\.chat-pending-ask-dock\s*\{[^}]*\}/)?.[0] ?? '';
    expect(mobileDockRule).not.toMatch(/max-height:/);
    expect(mobileDockRule).not.toMatch(/overflow-y:\s*(auto|scroll)/);

    const customInputRule = extractDirectStyleRule(topLevelCss, /\.ask-custom-input\s*/) ?? '';
    expect(customInputRule).toMatch(/user-select:\s*text/);

    expect(cssWithoutComments).toMatch(/\.ask-question-timeline-card-compact,\s*\.ask-question-timeline-card-answered\s*\{[^}]*cursor:\s*default/s);
    expect(cssWithoutComments).toMatch(/\.ask-question-compact-badge\.is-unanswered\s*\{/);
    expect(cssWithoutComments).toMatch(/\.ask-question-compact-answer\s*\{/);

    const interactiveRule = extractDirectStyleRule(topLevelCss, /\.ask-question-timeline-card-interactive::after\s*/) ?? '';
    expect(interactiveRule).toMatch(/animation:\s*ask-question-border-pulse/);
    expect(interactiveRule).toMatch(/contain:\s*layout\s+style/);
    const interactiveKeyframe = cssWithoutComments.match(/@keyframes\s+ask-question-border-pulse\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(interactiveKeyframe).toContain('opacity');
    expect(interactiveKeyframe).not.toMatch(/border-color|box-shadow/);

    const reducedMotion = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(prefers-reduced-motion:\s*reduce\)/).join('\n');
    expect(reducedMotion).toMatch(/\.ask-question-timeline-card-interactive::after\s*\{[^}]*animation:\s*none/s);
  });

  it('keeps ask-question option selection, hover, focus, accessible input, and vertical content layout intact without cascade override', () => {
    const topLevelCss = `{\n${cssWithoutComments}\n}`;

    const optionRule = extractDirectStyleRule(topLevelCss, /\.ask-option\s*/) ?? '';
    expect(optionRule).toMatch(/position:\s*relative/);

    const optionInputRule = extractDirectStyleRule(topLevelCss, /\.ask-option input\s*/) ?? '';
    expect(optionInputRule).not.toMatch(/display:\s*none/);
    expect(optionInputRule).toMatch(/position:\s*absolute/);
    expect(optionInputRule).toMatch(/opacity:\s*0/);

    const contentRule = extractDirectStyleRule(topLevelCss, /\.ask-option-content\s*/) ?? '';
    expect(contentRule).toMatch(/flex-direction:\s*column/);

    const indicatorRule = extractDirectStyleRule(topLevelCss, /\.ask-option-indicator\s*/) ?? '';
    expect(indicatorRule).toMatch(/width:/);
    expect(indicatorRule).toMatch(/height:/);

    const timelineOptionIdx = cssWithoutComments.search(/\.ask-question-timeline-option\s*\{/);
    const timelineSelectedIdx = cssWithoutComments.search(
      /\.ask-question-timeline-card-interactive\s+\.ask-question-timeline-option\.ask-option-selected\s*\{/,
    );
    expect(timelineOptionIdx).toBeGreaterThan(-1);
    expect(timelineSelectedIdx).toBeGreaterThan(timelineOptionIdx);

    const selectedRule =
      extractDirectStyleRule(
        topLevelCss,
        /\.ask-option\.ask-option-selected,\s*\.ask-question-timeline-card-interactive\s+\.ask-question-timeline-option\.ask-option-selected\s*/,
      ) ?? '';
    expect(selectedRule).toMatch(/border-color:\s*#818cf8/);
    expect(selectedRule).toMatch(/background:/);

    expect(cssWithoutComments).toMatch(/\.ask-question-timeline-card-interactive\s+\.ask-question-timeline-option:hover/);
    expect(cssWithoutComments).toMatch(/\.ask-option:has\(input:focus-visible\)/);

    expect(cssWithoutComments).toMatch(/\.ask-dialog\.is-multi-questions\s*\{[^}]*max-width:/s);
    expect(cssWithoutComments).toMatch(/\.ask-deck-track\s*>\s*\.ask-dialog\.is-multi-questions\s*\{/);
    expect(cssWithoutComments).not.toMatch(/\.ask-dialog\.in-deck\s+\.ask-questions-grid\.is-multi\s*\{/);
    expect(cssWithoutComments).toMatch(/\.ask-questions-grid\.is-multi\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s);
    expect(cssWithoutComments).toMatch(/\.ask-deck-track\s*\{[^}]*overflow-x:\s*auto/s);
    const mobileMultiBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*767px\)/).join('\n');
    expect(mobileMultiBlocks).toMatch(/\.ask-pager-controls\s*\{[^}]*display:\s*flex/s);
    expect(mobileMultiBlocks).toMatch(/scroll-snap-type:\s*x\s+mandatory/);
    expect(mobileMultiBlocks).toMatch(/overscroll-behavior-x:\s*auto/);
    expect(mobileMultiBlocks).toMatch(/overscroll-behavior-y:\s*contain/);
  });

  it('styles pc-app-update-banner as a normal-flow row inside .main above tabs without overlapping overlays', () => {
    const bannerRule = cssWithoutComments.match(/(?:^|\n)\.pc-app-update-banner\s*\{[^}]*\}/)?.[0] ?? '';
    expect(bannerRule).toMatch(/flex-shrink:\s*0/);
    expect(bannerRule).not.toMatch(/position:\s*fixed/);
    expect(cssWithoutComments).toMatch(/\.pc-app-update-progress-fill\s*\{/);
    expect(cssWithoutComments).toMatch(/\.pc-app-update-banner\.is-permission\s*\{/);
  });

  it('scopes session-tree hover and hover-reveal rules to hover: hover and pointer: fine, and stabilizes touch opacity', () => {
    const topLevelCss = `{\n${cssWithoutComments}\n}`;

    // 1. Hover-reveal and opacity-changing rules must NOT exist at top-level
    expect(extractDirectStyleRule(topLevelCss, /\.session-tree-main-row:hover\s+\.session-tree-add-sub-btn/)).toBeUndefined();
    expect(extractDirectStyleRule(topLevelCss, /\.session-tree-node:hover::before/)).toBeUndefined();
    expect(extractDirectStyleRule(topLevelCss, /\.session-tree-node:hover/)).toBeUndefined();
    expect(extractDirectStyleRule(topLevelCss, /\.session-tree-toggle:hover/)).toBeUndefined();
    expect(extractDirectStyleRule(topLevelCss, /\.session-tree-add-btn:hover/)).toBeUndefined();
    expect(extractDirectStyleRule(topLevelCss, /\.session-tree-collapse-all:hover/)).toBeUndefined();

    // 2. Hover rules must be scoped under @media (hover: hover) and (pointer: fine)
    const hoverFineBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(hover:\s*hover\)\s+and\s+\(pointer:\s*fine\)/);
    expect(hoverFineBlocks.length).toBeGreaterThan(0);
    const hoverBlock = hoverFineBlocks.join('\n');
    expect(hoverBlock).toMatch(/\.session-tree-main-row:hover\s+\.session-tree-add-sub-btn\s*\{[^}]*opacity:\s*1/);
    expect(hoverBlock).toMatch(/\.session-tree-node:hover::before\s*\{[^}]*opacity:\s*0\.6/);
    expect(hoverBlock).toMatch(/\.session-tree-node:hover\s*\{/);
    expect(hoverBlock).toMatch(/\.session-tree-toggle:hover\s*\{/);
    expect(hoverBlock).toMatch(/\.session-tree-add-btn:hover\s*\{/);
    expect(hoverBlock).toMatch(/\.session-tree-collapse-all:hover\s*\{/);

    // 3. Touch devices must have stable static opacity for add-sub-btn (no 0 -> 1 hover reveal on tap)
    const touchBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)/);
    expect(touchBlocks.length).toBeGreaterThan(0);
    const touchBlock = touchBlocks.join('\n');
    expect(touchBlock).toMatch(/\.session-tree-add-sub-btn\s*\{[^}]*opacity:\s*0\.55/);

    // 4. touch-action: manipulation must be present on session tree buttons/nodes
    const nodeRule = extractDirectStyleRule(topLevelCss, /(?:^|\n)\.session-tree-node\s*/) ?? '';
    expect(nodeRule).toMatch(/touch-action:\s*manipulation/);
    const toggleRule = extractDirectStyleRule(topLevelCss, /(?:^|\n)\.session-tree-toggle\s*/) ?? '';
    expect(toggleRule).toMatch(/touch-action:\s*manipulation/);
    const addSubRule = extractDirectStyleRule(topLevelCss, /(?:^|\n)\.session-tree-add-sub-btn\s*/) ?? '';
    expect(addSubRule).toMatch(/touch-action:\s*manipulation/);
    const collapseRule = extractDirectStyleRule(topLevelCss, /(?:^|\n)\.session-tree-collapse-all\s*/) ?? '';
    expect(collapseRule).toMatch(/touch-action:\s*manipulation/);
    const addBtnRule = extractDirectStyleRule(topLevelCss, /(?:^|\n)\.session-tree-add-btn\s*/) ?? '';
    expect(addBtnRule).toMatch(/touch-action:\s*manipulation/);
  });

  it('keeps incognito create option compact and preserves active and launch styles', () => {
    expect(css).toMatch(/\.incognito-create-option\s*\{[^}]*padding:\s*6px\s+16px;/s);
    expect(css).toMatch(/\.incognito-create-option-row\s*\{[^}]*display:\s*flex;\s*align-items:\s*center;/s);
    expect(css).toMatch(/\.incognito-toggle-btn\s*\{[^}]*padding:\s*3px\s+8px;[^}]*font-size:\s*11px;/s);
    expect(css).toMatch(/\.incognito-toggle-btn\.is-active\s*\{/);
    expect(css).toMatch(/\.incognito-help-toggle\s*\{/);
    expect(css).toMatch(/\.incognito-help-body\s*\{/);
    expect(css).toMatch(/\.btn-primary\.incognito-launch-btn\s*\{/);
  });

  it('uses structured 2-col/1-col grid cards for Quick Input custom phrases/commands with opaque blurred backdrop pseudo-element and compact built-in micro-chips', () => {
    const qpRule = cssWithoutComments.match(/\.qp\s*\{[^}]*\}/)?.[0] ?? '';
    expect(qpRule).not.toMatch(/backdrop-filter|transform|filter|contain:/);
    expect(qpRule).toMatch(/border:\s*1px solid rgba\(255,\s*255,\s*255,\s*0\.18\)/);

    const qpBeforeRule = cssWithoutComments.match(/\.qp::before\s*\{[^}]*\}/)?.[0] ?? '';
    expect(qpBeforeRule).toMatch(/backdrop-filter:\s*blur\(12px\)/);
    expect(qpBeforeRule).toMatch(/rgba\(12,\s*15,\s*20,\s*0\.98\)/);

    const gridRule = cssWithoutComments.match(/\.qp-custom-grid\s*\{[^}]*\}/)?.[0] ?? '';
    expect(gridRule).toMatch(/display:\s*grid/);
    expect(gridRule).toMatch(/grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);

    const cardRule = cssWithoutComments.match(/\.qp-custom-card\s*\{[^}]*\}/)?.[0] ?? '';
    expect(cardRule).toMatch(/border-radius:\s*7px/);
    expect(cardRule).toMatch(/border-left:\s*2px solid/);

    const cardTextRule = cssWithoutComments.match(/\.qp-custom-card-text\s*\{[^}]*\}/)?.[0] ?? '';
    expect(cardTextRule).toMatch(/white-space:\s*nowrap/);
    expect(cardTextRule).toMatch(/text-overflow:\s*ellipsis/);
    expect(cardTextRule).toMatch(/overflow:\s*hidden/);

    const chipRule = cssWithoutComments.match(/\.qp-chip-default\s*\{[^}]*\}/)?.[0] ?? '';
    expect(chipRule).toMatch(/border-radius:\s*6px/);

    const mobileBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*640px\)/).join('\n');
    expect(mobileBlocks).toMatch(/\.qp-custom-grid\s*\{[^}]*grid-template-columns:\s*1fr/);
    expect(mobileBlocks).toMatch(/\.qp-custom-grid\s*\{[^}]*gap:\s*9px/);
    expect(mobileBlocks).toMatch(/\.qp-custom-card-text\s*\{[^}]*padding:\s*9px 6px 9px 10px/);
    expect(mobileBlocks).toMatch(/\.qp-builtin-chips\s*\{[^}]*gap:\s*8px/);
    expect(mobileBlocks).toMatch(/\.qp-builtin-chips\s*\{[^}]*padding:\s*6px 10px 12px/);
    expect(mobileBlocks).toMatch(/\.qp-chip-default\s*\{[^}]*min-height:\s*32px/);
    expect(mobileBlocks).toMatch(/\.qp-chip-default\s*\{[^}]*padding:\s*6px 11px/);
    expect(mobileBlocks).toMatch(/\.qp-chip-default\s*\{[^}]*font-size:\s*12px/);
    expect(mobileBlocks).toMatch(/\.qp-chip-default\.is-command\s*\{[^}]*font-size:\s*12px/);

    // Command label contrast contract across dark & light themes
    expect(cssWithoutComments).toMatch(/\.qp-chip-default\.is-command\s*\{[^}]*gap:\s*5px/);
    expect(cssWithoutComments).toMatch(/\.qp-chip-label\s*\{/);
    const lightCssWithoutComments = readStylesheetWithImports(resolve(__dirname, '../src/styles-light.css')).replace(/\/\*[\s\S]*?\*\//g, '');
    expect(lightCssWithoutComments).toMatch(/html\[data-theme="light"\]\s*\.qp-chip-label\s*\{/);

    // Alias tab selector contract remains intact
    expect(cssWithoutComments).toMatch(/\.qp-pill\.qp-alias-item\s*\{/);
    expect(cssWithoutComments).toMatch(/\.qp-pill-custom\s*\{[^}]*border-radius:\s*999px/);
  });

  it('gives .cc-preset-env-key-input full row width under <=640px while preserving proportional flex min-width: 0 on desktop', () => {
    const envRowDesktop = cssWithoutComments.match(/(?:^|\n)\.cc-preset-env-row\s*\{[^}]*\}/)?.[0] ?? '';
    expect(envRowDesktop).toMatch(/display:\s*flex/);
    expect(envRowDesktop).toMatch(/min-width:\s*0/);

    const envKeyDesktop = cssWithoutComments.match(/(?:^|\n)\.cc-preset-env-key-input\s*\{[^}]*\}/)?.[0] ?? '';
    expect(envKeyDesktop).toMatch(/flex:\s*1\.35\s+1\s+0/);
    expect(envKeyDesktop).toMatch(/min-width:\s*0/);

    const envValDesktop = cssWithoutComments.match(/(?:^|\n)\.cc-preset-env-val-input\s*\{[^}]*\}/)?.[0] ?? '';
    expect(envValDesktop).toMatch(/flex:\s*1\.65\s+1\s+0/);
    expect(envValDesktop).toMatch(/min-width:\s*0/);

    const mobileBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*640px\)/).join('\n');
    expect(mobileBlocks).toMatch(/\.cc-preset-env-row\s*\{[^}]*display:\s*grid[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto/);
    expect(mobileBlocks).toMatch(/\.cc-preset-env-key-input\s*\{[^}]*grid-column:\s*1\s*\/\s*-1[^}]*width:\s*100%[^}]*min-width:\s*0/);
    expect(mobileBlocks).toMatch(/\.cc-preset-env-val-input\s*\{[^}]*width:\s*100%[^}]*min-width:\s*0/);
  });

  it('positions the unified + upload menu rightward on desktop, leftward/downward on mobile, with clip-aware modifier overrides', () => {
    const triggerRule = cssWithoutComments.match(/(?:^|\n)\.composer-upload-trigger\s*\{[^}]*\}/)?.[0] ?? '';
    expect(triggerRule).toMatch(/-webkit-touch-callout:\s*none/);
    expect(triggerRule).toMatch(/-webkit-user-select:\s*none/);
    expect(triggerRule).toMatch(/(?:^|[;{]\s*)user-select:\s*none/);

    const anchorRule = cssWithoutComments.match(/(?:^|\n)\.composer-upload-menu-anchor\s*\{[^}]*\}/)?.[0] ?? '';
    expect(anchorRule).toMatch(/position:\s*relative/);
    expect(anchorRule).toMatch(/display:\s*inline-flex/);

    const menuRule = cssWithoutComments.match(/(?:^|\n)\.composer-upload-menu\s*\{[^}]*\}/)?.[0] ?? '';
    expect(menuRule).toMatch(/position:\s*absolute/);
    expect(menuRule).toMatch(/bottom:\s*calc\(100%\s*\+\s*6px\)/);
    expect(menuRule).toMatch(/left:\s*0/);
    expect(menuRule).toMatch(/right:\s*auto/);
    expect(menuRule).toMatch(/max-width:\s*calc\(var\(--imcodes-ui-vw,\s*100vw\)\s*-\s*24px\)/);

    expect(cssWithoutComments).toMatch(/\.composer-upload-menu\.is-align-right\s*\{[^}]*left:\s*auto[^}]*right:\s*0/);
    expect(cssWithoutComments).toMatch(/\.composer-upload-menu\.is-open-down\s*\{[^}]*bottom:\s*auto[^}]*top:\s*calc\(100%\s*\+\s*6px\)/);

    const mobileBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*640px\)/).join('\n');
    expect(mobileBlocks).toMatch(/\.composer-upload-menu\s*\{[^}]*left:\s*auto[^}]*right:\s*0/);
    expect(mobileBlocks).toMatch(/\.controls-composer-mobile-expanded \.composer-upload-menu\s*\{[^}]*bottom:\s*auto[^}]*top:\s*calc\(100%\s*\+\s*6px\)[^}]*left:\s*auto[^}]*right:\s*0/);
  });

  it('styles compact embedded inline mic cleanly across desktop, mobile, expanded mobile, and circular active ring without disturbing desktop resize-edge positioning', () => {
    const compactRule = cssWithoutComments.match(/\.btn-voice\.btn-voice-embedded-compact\s*\{[^}]*\}/)?.[0] ?? '';
    expect(compactRule).toMatch(/width:\s*26px/);
    expect(compactRule).toMatch(/height:\s*26px/);
    expect(compactRule).toMatch(/border-radius:\s*999px/);
    expect(compactRule).toMatch(/align-self:\s*flex-end/);

    expect(cssWithoutComments).toMatch(/\.btn-voice\.btn-voice-embedded-compact\.btn-voice-inline-active::before\s*\{[^}]*border-radius:\s*999px/);

    const desktopBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(min-width:\s*641px\)/).join('\n');
    expect(desktopBlocks).toMatch(/\.controls-composer\s*\{\s*position:\s*static;\s*\}/);
    expect(desktopBlocks).toMatch(/\.controls-composer-trailing-actions\s*\{[^}]*position:\s*static[^}]*align-self:\s*flex-end/);
    expect(desktopBlocks).toMatch(/\.controls-input\.controls-input-with-trailing-1\s*\{[^}]*padding-right:\s*4px/);

    const mobileBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*640px\)/).join('\n');
    expect(mobileBlocks).toMatch(/\.btn-voice\.btn-voice-embedded-compact\s*\{[^}]*width:\s*28px[^}]*height:\s*28px[^}]*border-radius:\s*999px[^}]*align-self:\s*flex-end/);
    expect(mobileBlocks).toMatch(/\.btn\.btn-primary\.btn-send-embedded-compact\s*\{[^}]*width:\s*28px[^}]*height:\s*28px[^}]*border-radius:\s*999px[^}]*align-self:\s*flex-end/);
    expect(mobileBlocks).not.toMatch(/controls-composer-trailing-reserve-send|controls-composer-with-reserve-send/);
    expect(mobileBlocks).toMatch(/\.btn-voice-embedded,\s*\.btn-attachment-embedded\s*\{[^}]*width:\s*28px[^}]*height:\s*28px[^}]*border-radius:\s*999px[^}]*align-self:\s*flex-end/);
    expect(mobileBlocks).toMatch(/\.btn-paste-embedded\s*\{[^}]*width:\s*28px[^}]*height:\s*28px[^}]*border-radius:\s*999px[^}]*align-self:\s*flex-end/);
    expect(mobileBlocks).toMatch(/\.controls-composer:has\(\.controls-composer-trailing-actions\)\s+\.controls-input\.controls-input-with-trailing-4\s*\{[^}]*padding-right:\s*132px/);
    expect(mobileBlocks).toMatch(/\.controls-composer:has\(\.controls-composer-trailing-actions\)\s+\.controls-input\.controls-input-with-trailing-5\s*\{[^}]*padding-right:\s*162px/);
    expect(mobileBlocks).toMatch(/\.controls-composer-mobile-expanded\s*\{[^}]*--expanded-h:\s*calc\(var\(--vvh,\s*var\(--imcodes-ui-dvh\)\)\s*-\s*var\(--sat,\s*0px\)\s*-\s*16px\)[^}]*height:\s*var\(--expanded-h\)/);
    expect(mobileBlocks).not.toMatch(/\.controls-composer-mobile-expanded\s*\{[^}]*min-height:\s*\d+px/);
    expect(mobileBlocks).toMatch(/\.controls-composer-mobile-expanded \.controls-composer-trailing-actions\s*\{[^}]*flex-direction:\s*column[^}]*justify-content:\s*flex-start[^}]*align-items:\s*center[^}]*top:\s*var\(--expanded-trailing-inset-y,\s*10px\)[^}]*bottom:\s*var\(--expanded-trailing-inset-y,\s*10px\)[^}]*right:\s*10px[^}]*transform:\s*none/);
    expect(mobileBlocks).toMatch(/\.controls-composer-mobile-expanded \.controls-composer-trailing-actions \.composer-upload-split\s*\{[^}]*flex-direction:\s*column/);
    expect(mobileBlocks).toMatch(/\.controls-composer-with-send-compact\s+\.controls-input\.controls-input-with-trailing-1\s*\{[^}]*padding-right:\s*44px/);
    expect(mobileBlocks).toMatch(/\.controls-composer-with-send-compact\s+\.controls-input\.controls-input-with-trailing-2\s*\{[^}]*padding-right:\s*74px/);
    expect(mobileBlocks).toMatch(/\.controls-composer-with-send-compact\s+\.controls-input\.controls-input-with-trailing-3\s*\{[^}]*padding-right:\s*118px/);
    expect(mobileBlocks).toMatch(/\.controls-composer-with-send-compact\s+\.controls-input\.controls-input-with-trailing-4\s*\{[^}]*padding-right:\s*132px/);
    expect(mobileBlocks).toMatch(/\.controls-composer-with-send-compact\s+\.controls-input\.controls-input-with-trailing-5\s*\{[^}]*padding-right:\s*162px/);
    expect(mobileBlocks).toMatch(/\.controls-composer:has\(\.btn-send-embedded-compact\)\s+\.controls-input\.controls-input-with-trailing-1\s*\{[^}]*padding-right:\s*44px/);
    expect(mobileBlocks).toMatch(/\.controls-composer:has\(\.btn-send-embedded-compact\)\s+\.controls-input\.controls-input-with-trailing-2\s*\{[^}]*padding-right:\s*74px/);
    expect(mobileBlocks).toMatch(/\.controls-composer:has\(\.btn-send-embedded-compact\)\s+\.controls-input\.controls-input-with-trailing-3\s*\{[^}]*padding-right:\s*118px/);
    expect(mobileBlocks).toMatch(/\.controls-composer:has\(\.btn-send-embedded-compact\)\s+\.controls-input\.controls-input-with-trailing-4\s*\{[^}]*padding-right:\s*132px/);
    expect(mobileBlocks).toMatch(/\.controls-composer:has\(\.btn-send-embedded-compact\)\s+\.controls-input\.controls-input-with-trailing-5\s*\{[^}]*padding-right:\s*162px/);
    expect(mobileBlocks).toMatch(/\.controls-composer-mobile-expanded:has\(\.controls-composer-trailing-actions\)\s+\.controls-input:is\([^)]*controls-input-with-trailing-5[^)]*\)[\s\S]*?\.controls-composer-mobile-expanded\.controls-composer-with-send-compact\s+\.controls-input:is\([^)]*controls-input-with-trailing-5[^)]*\)[\s\S]*?\.controls-composer-mobile-expanded:has\(\.btn-send-embedded-compact\)\s+\.controls-input:is\([^)]*controls-input-with-trailing-5[^)]*\)\s*\{[^}]*padding-right:\s*46px/);
    expect(cssWithoutComments).toMatch(/\.layout\s+\.controls\s+\.btn-voice-embedded,\s*\.layout\s+\.controls\s+\.btn-attachment-embedded,\s*\.layout\s+\.controls\s+\.btn-paste-embedded/);
    expect(cssWithoutComments).toMatch(/\.btn-voice\.btn-voice-inline-ready\s*\{[^}]*color:\s*#38bdf8/);
    expect(cssWithoutComments).toMatch(/\.auto-dictate-prompt\s*\{[^}]*display:\s*flex/);
    expect(cssWithoutComments).toMatch(/\.layout\s+\.controls\s+\.btn-voice\.btn-voice-inline-ready\s*\{[^}]*color:\s*#38bdf8/);
    expect(cssWithoutComments).toMatch(/\.layout\s+\.auto-dictate-prompt\s*\{/);
    expect(mobileBlocks).toMatch(/\.controls-composer-mobile-expanded \.btn-voice\.btn-voice-embedded-compact\s*\{[^}]*width:\s*var\(--expanded-trailing-btn,\s*30px\)[^}]*height:\s*var\(--expanded-trailing-btn,\s*30px\)[^}]*align-self:\s*center/);
    expect(mobileBlocks).toMatch(/\.controls-composer-mobile-expanded \.btn\.btn-primary\.btn-send-embedded-compact\s*\{[^}]*width:\s*var\(--expanded-trailing-btn,\s*30px\)[^}]*height:\s*var\(--expanded-trailing-btn,\s*30px\)[^}]*align-self:\s*center[^}]*margin-top:\s*auto/);
    expect(mobileBlocks).toMatch(/\.controls-input\.controls-input-inline-voice-expanded\s*\{[^}]*max-height:\s*min\(220px,\s*38vh\)/);
    expect(cssWithoutComments).toMatch(/\.subcard \.controls-input\.controls-input-inline-voice-expanded\s*\{[^}]*max-height:\s*min\(160px,\s*35vh\)/);
  });

  it('styles Target Machine shortcut compactly alongside a narrowed mobile stop button and renders upward dropdowns above composer', () => {
    expect(cssWithoutComments).toMatch(/\.shortcut-btn-target-machine\s*\{[^}]*display:\s*inline-flex/);
    expect(cssWithoutComments).toMatch(/\.target-machine-dropdown\s*\{[^}]*overflow-y:\s*auto/);
    expect(cssWithoutComments).toMatch(/\.controls-machine-pinned\s*\{[^}]*display:\s*flex/);
    const mobileBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*640px\)/).join('\n');
    expect(mobileBlocks).toMatch(/\.shortcut-btn-icon\.shortcut-btn-stop\s*\{[^}]*min-width:\s*36px[^}]*width:\s*36px[^}]*min-height:\s*30px[^}]*height:\s*30px[^}]*margin-top:\s*0[^}]*margin-bottom:\s*0[^}]*border-radius:\s*999px/);
    expect(mobileBlocks).toMatch(/\.shortcut-btn-icon\.shortcut-btn-stop\s+\.shortcut-btn-stop-icon\s*\{[^}]*width:\s*13\.5px[^}]*height:\s*13\.5px/);
    expect(mobileBlocks).toMatch(/\.shortcut-btn-target-machine\s*\{[^}]*max-width:\s*96px[^}]*padding:\s*0 5px/);
  });

  it('keeps controlled-nodes auto-group hint unboxed and wrappable on desktop and mobile', () => {
    const disabledSelect = cssWithoutComments.match(/\.controlled-nodes-auto-group-select:disabled\s*\{[^}]*\}/)?.[0] ?? '';
    expect(disabledSelect).toMatch(/opacity:\s*0\.55/);
    expect(disabledSelect).toMatch(/cursor:\s*not-allowed/);

    const hintRule = cssWithoutComments.match(/\.controlled-nodes-auto-group-hint\s*\{[^}]*\}/)?.[0] ?? '';
    expect(hintRule).toMatch(/padding:\s*0/);
    expect(hintRule).toMatch(/border:\s*0/);
    expect(hintRule).toMatch(/background:\s*transparent/);
    expect(hintRule).toMatch(/white-space:\s*normal/);
    expect(hintRule).toMatch(/overflow-wrap:\s*anywhere/);

    const mobileBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*640px\)/).join('\n');
    expect(mobileBlocks).toMatch(/\.controlled-nodes-auto-group-select,\s*\.controlled-nodes-auto-group-status\s*\{[^}]*flex:\s*1 1 100%[^}]*width:\s*100%/);
  });

  it('styles machine group filter chips as compact 6px-radius tags with subtle numeric badges and flush alignment', () => {
    const chipRule = cssWithoutComments.match(/^\.controlled-nodes-team-chip\s*\{[^}]*\}/m)?.[0] ?? '';
    expect(chipRule).toMatch(/border-radius:\s*6px/);
    expect(chipRule).not.toMatch(/border-radius:\s*999px/);
    expect(chipRule).toMatch(/min-height:\s*26px/);
    expect(chipRule).toMatch(/white-space:\s*nowrap/);

    const activeChipRule = cssWithoutComments.match(/^\.controlled-nodes-team-chip\.is-active\s*\{[^}]*\}/m)?.[0] ?? '';
    expect(activeChipRule).toMatch(/border-color:\s*rgba\(56,\s*189,\s*248,\s*0\.56\)/);
    expect(activeChipRule).toMatch(/background:\s*rgba\(14,\s*116,\s*144,\s*0\.24\)/);

    const focusRule = cssWithoutComments.match(/^\.controlled-nodes-team-chip:focus-visible\s*\{[^}]*\}/m)?.[0] ?? '';
    expect(focusRule).toMatch(/outline:\s*2px solid rgba\(56,\s*189,\s*248,\s*0\.5\)/);

    const countRule = cssWithoutComments.match(/^\.controlled-nodes-team-chip-count\s*\{[^}]*\}/m)?.[0] ?? '';
    expect(countRule).toMatch(/border-radius:\s*4px/);
    expect(countRule).not.toMatch(/border-radius:\s*999px/);
    expect(countRule).toMatch(/height:\s*auto/);
    expect(countRule).toMatch(/min-width:\s*0/);
    expect(countRule).toMatch(/padding:\s*1px 5px/);
    expect(countRule).toMatch(/font-variant-numeric:\s*tabular-nums/);

    const menuFilterRule = cssWithoutComments.match(/^\.controls-machine-group-filter\s*\{[^}]*\}/m)?.[0] ?? '';
    expect(menuFilterRule).toMatch(/padding:\s*4px 6px/);
    expect(menuFilterRule).toMatch(/gap:\s*5px/);

    const menuChipRule = cssWithoutComments.match(/^\.controls-machine-group-filter \.controlled-nodes-team-chip\s*\{[^}]*\}/m)?.[0] ?? '';
    expect(menuChipRule).toMatch(/min-height:\s*24px/);
    expect(menuChipRule).toMatch(/padding:\s*2px 7px/);

    const quickGroupsRule = cssWithoutComments.match(/^\.controlled-node-quick-groups\s*\{[^}]*\}/m)?.[0] ?? '';
    expect(quickGroupsRule).toMatch(/padding:\s*8px 10px 2px/);
    expect(quickGroupsRule).toMatch(/gap:\s*5px/);

    const mobileBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*640px\)/).join('\n');
    expect(mobileBlocks).toMatch(/\.controlled-nodes-panel \.controlled-nodes-group-filter\s*\{[^}]*flex-wrap:\s*nowrap[^}]*overflow-x:\s*auto/);
    expect(mobileBlocks).toMatch(/\.controlled-nodes-panel \.controlled-nodes-group-filter \.controlled-nodes-team-chip\s*\{[^}]*flex:\s*0 0 auto[^}]*white-space:\s*nowrap/);
  });

  it('styles RemoteDesktop copy/quote action buttons and disables user-select on contentless chat UI buttons', () => {
    expect(cssWithoutComments).toMatch(/\.chat-remote-desktop-actions-wrap\s*\{[^}]*display:\s*inline-flex/);
    expect(cssWithoutComments).toMatch(/\.chat-remote-desktop-actions\s*\{[^}]*display:\s*inline-flex/);
    expect(cssWithoutComments).toMatch(/\.chat-remote-desktop-action-btn\s*\{[^}]*display:\s*inline-flex/);
    const noSelectSelectors = [
      '.chat-view [data-copy-ignore="true"]',
      '[data-copy-ignore="true"]',
      '.chat-dl-btn',
      '.chat-html-preview-btn',
      '.chat-attachment-dl-btn',
      '.chat-code-copy-btn',
      '.chat-tts-btn',
      '.chat-tool-fold-btn',
      '.chat-tool-fold-collapse',
      '.chat-tool-activity-collapse-footer',
      '.chat-tool-block-toggle',
      '.chat-tool-detail-summary',
      '.chat-user-message-fold-toggle',
      '.chat-user-retry-btn',
      '.chat-supervision-prompt-toggle',
      '.chat-supervision-status-run-toggle',
      '.chat-cron-run-toggle',
      '.chat-memory-context-collapse-bottom',
      '.chat-snapshot-toggle',
      '.expandable-task-objective-toggle',
      '.delegation-reply-card-findings > summary',
      '.task-pair-card-payload-label',
      '.task-pair-split-btn',
      '.chat-loopback-actions',
      '.chat-loopback-action',
      '.chat-remote-desktop-actions',
      '.chat-remote-desktop-action-btn',
      '.chat-bubble-time',
      '.chat-sel-menu',
    ];
    const noSelectMatch = cssWithoutComments.match(/\.chat-view \[data-copy-ignore="true"\],[\s\S]*?\{[^}]*user-select:\s*none[^}]*-webkit-user-select:\s*none[^}]*\}/)?.[0] ?? '';
    for (const sel of noSelectSelectors) {
      expect(noSelectMatch).toContain(sel);
    }
  });

  it('replaces blocking shared-return-guide overlay with non-blocking mobile header pulse and compact quick-return button across narrow breakpoints', () => {
    const appPath = resolve(import.meta.dirname, '../src/app.tsx');
    const appSource = readFileSync(appPath, 'utf8');

    expect(css).not.toContain('.shared-return-guide');
    expect(appSource).not.toContain('shared-return-guide');
    expect(appSource).toContain('mobile-server-btn-return-hint');
    expect(appSource).toContain('mobile-shared-return-btn');
    expect(appSource).toContain('has-shared-return');
    expect(css).toContain('.mobile-server-bar.has-shared-return');

    const sharedReturn640Block = css.slice(css.indexOf('/* Reclaim inline header capacity'));
    expect(sharedReturn640Block).toMatch(/@media \(max-width: 640px\)[\s\S]*?\.mobile-server-bar\.has-shared-return \.mobile-server-btn-chevron/);
    expect(sharedReturn640Block).toMatch(/@media \(max-width: 640px\)[\s\S]*?\.mobile-server-bar\.has-shared-return \.mobile-server-actions \.view-toggle/);
    expect(sharedReturn640Block).toMatch(/@media \(max-width: 420px\)/);
    expect(sharedReturn640Block).toMatch(/@media \(max-width: 360px\)/);

    expect(css).toMatch(/\.mobile-server-btn\.mobile-server-btn-return-hint\s*\{[^}]*animation:\s*mobile-server-return-pulse/);
    const quickBtnRule = css.match(/\.mobile-shared-return-btn\s*\{[^}]*\}/)?.[0] ?? '';
    expect(quickBtnRule).toMatch(/flex:\s*0\s+0\s+auto/);
    expect(quickBtnRule).toMatch(/width:\s*34px/);
    expect(quickBtnRule).toMatch(/height:\s*34px/);

    const mobile420 = css.match(/@media \(max-width: 420px\)\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(mobile420).toMatch(/\.mobile-shared-return-btn\s*\{[^}]*width:\s*30px[^}]*height:\s*30px/);

    const mobile360 = css.match(/@media \(max-width: 360px\)\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(mobile360).toMatch(/\.mobile-shared-return-btn\s*\{[^}]*width:\s*26px[^}]*height:\s*26px/);

    expect(css).toMatch(/html\[data-native-platform="android"\]\s+\.mobile-shared-return-btn\s*\{[^}]*width:\s*28px[^}]*height:\s*28px/);
    expect(css).toMatch(/html\[data-native-platform="android"\]\s+\.mobile-shared-return-btn\s*\{[^}]*width:\s*24px[^}]*height:\s*24px/);

    expect(css).toMatch(/\.mobile-server-menu-server\.server-return-hint::before\s*\{[^}]*position:\s*absolute[^}]*border-radius:\s*inherit[^}]*pointer-events:\s*none[^}]*animation:\s*shared-return-server-pulse/s);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.server-icon-return-hint[^}]*\.server-return-hint:not\(\.mobile-server-menu-server\),\s*\.mobile-server-menu-server\.server-return-hint::before\s*\{[^}]*animation:\s*none/s);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.mobile-server-btn\.mobile-server-btn-return-hint\s*\{[^}]*animation:\s*none/s);
  });

  it('animates Task Mode pinch-in transitions on child surfaces without transforming .layout and disables motion under prefers-reduced-motion', () => {
    const topLevelCss = `{\n${cssWithoutComments}\n}`;
    const layoutRule = extractDirectStyleRule(topLevelCss, /\.layout\s*/) ?? '';
    expect(layoutRule).not.toMatch(/transform:/);

    const overlayRule = extractDirectStyleRule(topLevelCss, /\.global-task-mode-overlay\s*/) ?? '';
    expect(overlayRule).toMatch(/position:\s*fixed/);
    expect(overlayRule).toMatch(/animation:\s*global-task-mode-pinch-in\s+380ms/);
    expect(overlayRule).toMatch(/transform-origin:\s*var\(--task-mode-pinch-origin-x,\s*50%\)\s+var\(--task-mode-pinch-origin-y,\s*50%\)/);

    expect(cssWithoutComments).toMatch(/@keyframes\s+global-task-mode-pinch-in\s*\{/);
    expect(cssWithoutComments).toMatch(/@keyframes\s+global-task-mode-swipe-in\s*\{/);
    expect(cssWithoutComments).toMatch(/@keyframes\s+pinch-task-mode-return\s*\{/);
    expect(cssWithoutComments).toMatch(/@keyframes\s+swipe-task-mode-return\s*\{/);

    const pinchingMainRule = extractDirectStyleRule(topLevelCss, /\.layout\.is-pinching-task-mode\s*>\s*\.main,\s*\.layout\.is-pinching-task-mode\s*>\s*\.sidebar,\s*\.layout\.is-pinching-task-mode\s*>\s*\.server-icon-bar\s*/) ?? '';
    expect(pinchingMainRule).toMatch(/transition:\s*none/);
    expect(pinchingMainRule).toMatch(/transform:\s*scale\(calc\(1\s*-\s*var\(--pinch-task-progress,\s*0\)\s*\*\s*0\.56\)\)/);

    const pinchingMainElRule = extractDirectStyleRule(topLevelCss, /\.layout\.is-pinching-task-mode\s*>\s*\.main\s*/) ?? '';
    expect(pinchingMainElRule).not.toMatch(/border-radius:/);

    const pinchingBackdropRule = extractDirectStyleRule(topLevelCss, /\.layout\.is-pinching-task-mode::after\s*/) ?? '';
    expect(pinchingBackdropRule).toMatch(/pointer-events:\s*none/);
    expect(pinchingBackdropRule).toMatch(/radial-gradient\(/);
    expect(pinchingBackdropRule).toMatch(/will-change:\s*opacity/);

    const returningMainRule = extractDirectStyleRule(topLevelCss, /\.layout\.is-pinch-returning-task-mode\s*>\s*\.main\s*/) ?? '';
    expect(returningMainRule).toMatch(/animation:\s*pinch-task-mode-return\s+360ms/);

    const pinchingOverlayRule = extractDirectStyleRule(
      topLevelCss,
      /\.layout\.is-pinching-task-mode\s+\.global-task-mode-overlay,\s*\.layout\.is-pinching-task-mode\s+\.work-reports-overlay\s*/,
    ) ?? '';
    expect(pinchingOverlayRule).toMatch(/transform:\s*scale\(calc\(1\s*-\s*var\(--pinch-task-progress,\s*0\)\s*\*\s*0\.56\)\)/);
    expect(pinchingOverlayRule).not.toMatch(/border-radius:/);

    const swipingMainRule = extractDirectStyleRule(topLevelCss, /\.layout\.is-swiping-task-mode-enter\s*>\s*\.main,\s*\.layout\.is-swiping-task-mode-enter\s*>\s*\.sidebar,\s*\.layout\.is-swiping-task-mode-enter\s*>\s*\.server-icon-bar\s*/) ?? '';
    expect(swipingMainRule).toMatch(/transition:\s*none/);
    expect(swipingMainRule).toMatch(/--swipe-task-progress/);
    expect(swipingMainRule).toMatch(/--swipe-task-sign/);

    const swipingEnterMainElRule = extractDirectStyleRule(topLevelCss, /\.layout\.is-swiping-task-mode-enter\s*>\s*\.main\s*/) ?? '';
    expect(swipingEnterMainElRule).toBe('');
    const swipingExitMainElRule = extractDirectStyleRule(topLevelCss, /\.layout\.is-swiping-task-mode-exit\s*>\s*\.main\s*/) ?? '';
    expect(swipingExitMainElRule).toBe('');

    const swipingExitOverlayRule = extractDirectStyleRule(
      topLevelCss,
      /\.layout\.is-swiping-task-mode-exit\s+\.global-task-mode-overlay,\s*\.layout\.is-swiping-task-mode-exit\s+\.work-reports-overlay,\s*\.layout\.is-swiping-task-mode-switch\s+\.global-task-mode-overlay,\s*\.layout\.is-swiping-task-mode-switch\s+\.work-reports-overlay\s*/,
    ) ?? '';
    expect(swipingExitOverlayRule).toMatch(/animation:\s*none/);
    expect(swipingExitOverlayRule).toMatch(/translate3d\(calc\(var\(--swipe-task-progress,\s*0\)\s*\*\s*var\(--swipe-task-sign,\s*-1\)\s*\*\s*100%\)/);
    expect(swipingExitOverlayRule).not.toMatch(/border-radius:/);

    const swipeExitingOverlayRule = extractDirectStyleRule(
      topLevelCss,
      /\.global-task-mode-overlay\.is-swipe-exiting,\s*\.work-reports-overlay\.is-swipe-exiting\s*/,
    ) ?? '';
    expect(swipeExitingOverlayRule).toMatch(/animation:\s*none/);
    expect(swipeExitingOverlayRule).toMatch(/pointer-events:\s*none/);
    expect(swipeExitingOverlayRule).toMatch(/translate3d\(calc\(var\(--task-mode-swipe-exit-sign,\s*-1\)\s*\*\s*100%\),\s*0,\s*0\)/);
    expect(swipeExitingOverlayRule).toMatch(/opacity:\s*0/);
    expect(swipeExitingOverlayRule).not.toMatch(/border-radius:/);

    const swipeSettledRule = extractDirectStyleRule(
      topLevelCss,
      /\.global-task-mode-overlay\.is-transition-settled,\s*\.work-reports-overlay\.is-transition-settled\s*/,
    ) ?? '';
    expect(swipeSettledRule).toMatch(/animation:\s*none/);
    expect(swipeSettledRule).toMatch(/will-change:\s*auto/);

    expect(cssWithoutComments).not.toMatch(/html\[data-native-platform="ios"\]\s+\.controls-wrapper-running\s+\.controls-wrapper-sweep::before[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).toMatch(/html\[data-native-platform="ios"\]\s+\.controls-queued-hint::after[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).not.toMatch(/html\[data-native-platform="ios"\]\s+\.shortcut-btn-auto-active::before[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).toMatch(/html\[data-native-platform="ios"\]\s+\.delegation-reply-card\[data-verdict\]::before[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).toMatch(/html\[data-native-platform="ios"\]\s+\.discussions-pulse\s*\{[^}]*will-change:\s*auto/);

    const swipeScrimRule = cssWithoutComments.match(/^\.task-mode-swipe-scrim\s*\{[^}]*\}/m)?.[0] ?? '';
    expect(swipeScrimRule).toMatch(/pointer-events:\s*none/);
    expect(swipeScrimRule).toMatch(/z-index:\s*9988/);
    expect(swipeScrimRule).toMatch(/--swipe-task-progress/);
    expect(swipeScrimRule).not.toMatch(/backdrop-filter:/);

    const swipeExitScrimRule = cssWithoutComments.match(/^\.task-mode-swipe-scrim\.is-exit,\s*\.task-mode-swipe-scrim\.is-switch\s*\{[^}]*\}/m)?.[0] ?? '';
    expect(swipeExitScrimRule).toMatch(/z-index:\s*9988/);
    expect(swipeExitScrimRule).toMatch(/opacity:\s*calc\(\(1\s*-\s*var\(--swipe-task-progress,\s*0\)\)/);
    expect(swipeExitScrimRule).not.toMatch(/backdrop-filter:/);

    const swipePreviewRule = extractDirectStyleRule(topLevelCss, /\.task-mode-swipe-preview\s*/) ?? '';
    expect(swipePreviewRule).toMatch(/pointer-events:\s*none/);
    expect(swipePreviewRule).toMatch(/--swipe-task-progress/);
    expect(swipePreviewRule).toMatch(/--swipe-task-sign/);

    const swipePreviewRightRule = extractDirectStyleRule(topLevelCss, /\.task-mode-swipe-preview\.is-from-right\s*/) ?? '';
    expect(swipePreviewRightRule).toMatch(/border-left:/);

    const indicatorRule = cssWithoutComments.match(/^\.pinch-task-mode-indicator\s*\{[^}]*\}/m)?.[0] ?? '';
    expect(indicatorRule).toMatch(/pointer-events:\s*none/);
    expect(indicatorRule).toMatch(/z-index:\s*10020/);
    expect(indicatorRule).not.toMatch(/backdrop-filter:/);

    const armedIndicatorRule = extractDirectStyleRule(topLevelCss, /\.pinch-task-mode-indicator\.is-armed\s*/) ?? '';
    expect(armedIndicatorRule).toMatch(/border-color:/);

    const reducedBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(prefers-reduced-motion:\s*reduce\)/).join('\n');
    expect(reducedBlocks).toMatch(/\.global-task-mode-overlay[\s\S]*?\.global-task-mode-overlay\.is-swipe-exiting[\s\S]*?\.work-reports-overlay[\s\S]*?\.work-reports-overlay\.is-swipe-exiting[\s\S]*?\.task-mode-swipe-scrim[\s\S]*?\.task-mode-swipe-scrim\.is-exit[\s\S]*?\.task-mode-swipe-scrim\.is-switch[\s\S]*?\.task-mode-swipe-preview[\s\S]*?\.pinch-task-mode-indicator[\s\S]*?animation:\s*none[\s\S]*?transition:\s*none/);
    expect(reducedBlocks).toMatch(/\.controls-wrapper-running\s+\.controls-wrapper-sweep::before\s*\{[^}]*animation:\s*none;[^}]*left:\s*0;[^}]*width:\s*100%/);
  });

  it('promotes the Global Apple Liquid Glass CSS rules under .layout without unguarded blur, desktop wrap regressions, or ChatView item mutations', () => {
    const marker = '/* ── Global Apple Liquid Glass Shell';
    const startIdx = css.indexOf(marker);
    expect(startIdx).toBeGreaterThan(-1);

    const glassCss = css.slice(startIdx).replace(/\/\*[\s\S]*?\*\//g, '');
    expect(glassCss).not.toMatch(/backdrop-filter:\s*blur\(/i);

    // ChatView message/timeline items, diffs, and tool-call cards must not be altered by the global shell section
    for (const chatClass of ['.chat-msg', '.chat-bubble', '.chat-tool-card', '.chat-tool-body', '.chat-diff', '.chat-markdown']) {
      expect(glassCss, `Global shell section must not style ${chatClass}`).not.toContain(chatClass);
    }

    const collectSelectors = (source: string): string[] => {
      const selectors: string[] = [];
      let cursor = 0;
      for (const brace of cssStructuralBraces(source)) {
        if (brace.character === '{') {
          const prelude = source.slice(cursor, brace.index).trim();
          cursor = brace.index + 1;
          if (!prelude || prelude.startsWith('@')) continue;
          for (const sel of prelude.split(/,(?![^()]*\))/)) {
            const trimmed = sel.trim().replace(/\s+/g, ' ');
            if (trimmed) selectors.push(trimmed);
          }
        } else {
          cursor = brace.index + 1;
        }
      }
      return selectors;
    };

    const selectors = collectSelectors(glassCss);
    expect(selectors.length).toBeGreaterThanOrEqual(20);
    for (const selector of selectors) {
      expect(selector, `Unscoped selector in Global Apple Liquid Glass CSS section: ${selector}`).toContain('.layout');
    }

    expect(glassCss).toContain('.layout > .main');
    expect(glassCss).toContain('.layout .mobile-server-bar');
    expect(glassCss).toContain('.layout .mobile-server-actions');
    expect(glassCss).toContain('.layout .mobile-server-actions .view-toggle.mobile-cloud-docs-marquee-btn');
    expect(glassCss).toContain('.layout .btn.desktop-cloud-docs-marquee-btn');
    expect(glassCss).toContain('.layout .tab-bar');
    expect(glassCss).toContain('.layout .session-usage-footer');
    expect(glassCss).toContain('.layout .shortcut-btn-nondev-mode.is-on');
    expect(glassCss).toContain('.layout .controls-wrapper');
    expect(glassCss).toMatch(/\.layout\s+\.controls-wrapper-sweep::before\s*\{[^}]*rgba\(56,\s*189,\s*248/);
    expect(glassCss).toContain('.layout .controls-composer');
    expect(glassCss).toContain('.layout .controls-composer-voice-ready');
    expect(glassCss).toContain('.layout .subsession-bar');
    expect(glassCss).toContain('.layout .subcard-bar-mobile:has(> .subcard-mobile-footer-status) .subsession-bar');
    expect(cssWithoutComments).toMatch(/html\[data-native-platform="android"\]\s+\.subcard-bar-mobile:has\(>\s*\.subcard-mobile-footer-status\)\s+\.subsession-bar\s*\{[^}]*padding:\s*7px 9px 6px/);
    expect(glassCss).toContain('.layout .subsession-card');
    expect(glassCss).toContain('.layout .server-icon-bar');
    expect(glassCss).toContain('.layout .sidebar');
    expect(glassCss).toContain('.layout .sidebar-header');
    expect(glassCss).toContain('.layout .session-tree-node');
    expect(glassCss).toContain('.layout .sidebar-pinned-panel');
    expect(glassCss).toContain('.layout .subsession-vertical-rail-header');
    expect(glassCss).toContain('.layout .subsession-card.subsession-card-rail');
    expect(glassCss).toContain('.layout .subcard');
    expect(glassCss).toContain('.layout .subsession-window');
    expect(glassCss).toContain('.layout .desktop-fb-float');
    expect(glassCss).toContain('.layout .supervision-task-console');
    expect(glassCss).toContain('.layout .task-pair-status-panel');
    expect(glassCss).toMatch(/\.layout\s+\.subsession-card:not\(\.subsession-card-rail\)\.open[\s\S]*--subsession-accent-color/);
    expect(cssWithoutComments).toMatch(/--chrome-bg:\s*#080b10/);
    expect(cssWithoutComments).toMatch(/--chrome-panel:\s*#12161c/);

    // Desktop composer hides vertical scrollbar while preserving vertical overflow scrolling and desktop wrap
    expect(css).toMatch(/@media\s*\(\s*min-width:\s*641px\s*\)[\s\S]*?\.controls-input\s*\{[\s\S]*?overflow-y:\s*auto[\s\S]*?scrollbar-width:\s*none/);
    expect(css).toMatch(/\.controls-input::-webkit-scrollbar\s*\{\s*display:\s*none;\s*\}/);
    expect(css).toMatch(/@media\s*\(\s*min-width:\s*641px\s*\)[\s\S]*?\.controls\s*\{[\s\S]*?flex-wrap:\s*wrap/);
    expect(glassCss).not.toMatch(/\.layout\s+\.controls\s*\{[^}]*flex-wrap:\s*nowrap/);
    expect(glassCss).toContain('.composer-height-resizing-top .layout .controls');
  });

  it('themes all sidebar panels, pages, dialogs, and portals with obsidian-slate Liquid Glass', () => {
    // Root Liquid Glass tokens
    expect(cssWithoutComments).toMatch(/:root\s*\{[^}]*--nd-bg:\s*#080b10/);
    expect(cssWithoutComments).toMatch(/:root\s*\{[^}]*--nd-glass-edge:/);

    // Core dialogs, menus, pinned panels, and pages use obsidian-slate Liquid Glass surfaces
    expect(cssWithoutComments).toMatch(/\.dialog\s*\{[^}]*background:\s*linear-gradient\(180deg,\s*#1b1f26,\s*#12161c\)/);
    expect(cssWithoutComments).toMatch(/\.repo-page\s*\{[^}]*background:\s*var\(--nd-bg,\s*#080b10\)/);
    expect(cssWithoutComments).toMatch(/\.cron-manager-toolbar\s*\{[^}]*rgba\(255,\s*255,\s*255,\s*0\.045\)/);
    expect(cssWithoutComments).toMatch(/\.fb-modal\s*\{[^}]*rgba\(22,\s*26,\s*34/);
    expect(cssWithoutComments).toMatch(/\.remote-desktop-remote-browser > \.fb-panel\s*\{[^}]*rgba\(12,\s*15,\s*20/);
    expect(cssWithoutComments).toMatch(/\.controlled-nodes-panel\s*\{[^}]*var\(--nd-bg\)/);
    expect(cssWithoutComments).toMatch(/\.cloud-docs-share-panel\s*\{[^}]*rgba\(24,\s*28,\s*36/);
    expect(cssWithoutComments).toMatch(/\.discussions-page\s*\{[^}]*background:\s*var\(--nd-bg,\s*#080b10\)/);
    expect(cssWithoutComments).toMatch(/\.settings-page-root\s*\{[^}]*background:\s*var\(--nd-bg,\s*#080b10\)/);
    expect(cssWithoutComments).toMatch(/\.cc-preset-manager-dialog\s*\{[^}]*rgba\(24,\s*28,\s*36/);

    // SharedContext overrides inside .layout win cascade while preserving pre-shell contract hooks
    const globalGlassSection = css.slice(css.indexOf('/* ── Global Apple Liquid Glass Shell'));
    expect(globalGlassSection).toContain('.layout .shared-context-floating-panel');
    expect(globalGlassSection).toContain('.layout .shared-context-tab-tech:hover');
    expect(globalGlassSection).toContain('.layout .shared-context-shell-tech input:focus');

    // Portal dialogs & standalone CSS files use obsidian-slate palette instead of legacy navy
    const repoCallbackSrc = readFileSync(resolve(__dirname, '../src/components/RepoCallbackModal.tsx'), 'utf8');
    expect(repoCallbackSrc).toContain("background: '#14181f'");
    expect(repoCallbackSrc).not.toContain("background: '#0f172a'");
    expect(repoCallbackSrc).not.toContain("background: '#111c33'");

    const gtmCss = readFileSync(resolve(__dirname, '../src/components/global-task-mode-brief.css'), 'utf8');
    expect(gtmCss).toContain('backdrop-filter: none');
    expect(gtmCss).not.toContain('#0f172a');

    const rdWorkspaceCss = readFileSync(resolve(__dirname, '../src/components/remote-desktop-workspace.css'), 'utf8');
    expect(rdWorkspaceCss).not.toContain('#0f172a');

    const sharedContextSrc = readFileSync(resolve(__dirname, '../src/components/SharedContextManagementPanel.tsx'), 'utf8');
    expect(sharedContextSrc).toContain("base: '#080b10'");
    expect(sharedContextSrc).toContain('repeating-linear-gradient(90deg');

    for (const rel of ['../src/app.tsx', '../src/pages/SettingsPage.tsx', '../src/pages/AdminPage.tsx', '../src/pages/UsageSummaryPage.tsx']) {
      const pageSrc = readFileSync(resolve(__dirname, rel), 'utf8');
      expect(pageSrc).not.toContain("background: '#0a0e1a'");
    }

    // ControlledNodes, quick-menu light media override, Discussions progress, Repo pills, and Download transfer track use neutral obsidian-slate surfaces
    expect(cssWithoutComments).toMatch(/\.controlled-nodes-auto-group-select\s*\{[^}]*background:\s*var\(--nd-bg,\s*#080b10\)/);
    expect(cssWithoutComments).toMatch(/\.controlled-nodes-linux-edition-toggle\s*\{[^}]*background:\s*rgba\(12,\s*15,\s*21,\s*0\.82\)/);
    expect(cssWithoutComments).toMatch(/\.controlled-nodes-muted\s*\{[^}]*background:\s*rgba\(255,\s*255,\s*255,\s*0\.035\)/);
    expect(cssWithoutComments).toMatch(/\.controlled-nodes-download-item\s*\{[^}]*rgba\(24,\s*28,\s*36,\s*0\.92\)/);
    expect(cssWithoutComments).toMatch(/\.discussions-progress-badge\s*\{[^}]*background:\s*rgba\(255,\s*255,\s*255,\s*0\.055\)/);
    expect(cssWithoutComments).toMatch(/\.discussions-progress-badge-mode\s*\{[^}]*background:\s*rgba\(255,\s*255,\s*255,\s*0\.08\)/);
    expect(cssWithoutComments).toMatch(/\.discussions-progress-node\s*\{[^}]*background:\s*rgba\(255,\s*255,\s*255,\s*0\.05\)/);
    expect(cssWithoutComments).toMatch(/\.discussions-nav-row\s*\{[^}]*background:\s*rgba\(14,\s*17,\s*22,\s*0\.94\)/);
    const lightMediaQuickMenu = cssWithoutComments.slice(
      cssWithoutComments.indexOf('.controlled-node-quick-menu-head {'),
      cssWithoutComments.indexOf('.session-tree {'),
    );
    expect(lightMediaQuickMenu.length).toBeGreaterThan(0);
    expect(lightMediaQuickMenu).not.toMatch(/@media\s*\(\s*prefers-color-scheme:\s*light\s*\)\s*\{[^}]*rgba\(15,\s*23,\s*42/);
    expect(lightMediaQuickMenu).not.toMatch(/@media\s*\(\s*prefers-color-scheme:\s*light\s*\)\s*\{[^}]*rgba\(8,\s*96,\s*122/);

    // Counterexample guard: ChatView timeline message card selectors remain untouched (actor label & read-only TaskPairEventDecisions stay on baseline; panel decision overrides stay scoped)
    expect(cssWithoutComments).toMatch(/\.chat-shared-actor-label,\s*\.controls-queued-item-actor\s*\{[^}]*color:\s*#67e8f9;[^}]*opacity:\s*0\.86/);
    expect(cssWithoutComments).toMatch(/\.task-pair-decision textarea\s*\{[^}]*border:\s*1px solid #475569;[^}]*background:\s*#0f172a/);
    expect(cssWithoutComments).toMatch(/\.task-pair-decision button\s*\{[^}]*border:\s*1px solid #475569;[^}]*background:\s*#1e293b/);
    expect(cssWithoutComments).toMatch(/\.task-pair-decision article\s*\{[^}]*border-top:\s*1px solid #334155/);
    expect(globalGlassSection).toContain(':is(.layout .task-pair-status-panel, .layout .supervision-task-console) .task-pair-decision button');
  });

  it('orders merged UsageFooter quota on the far right of the wide desktop stats row', () => {
    const css = readStylesheetWithImports(resolve(__dirname, '../src/styles.css'));
    expect(css).toMatch(/@media\s*\(\s*min-width:\s*641px\s*\)\s*\{[\s\S]*?\.session-usage-meta\s*>\s*\.session-usage-codex-row\s*\{[^}]*order:\s*2/);
    expect(css).toMatch(/@media\s*\(\s*min-width:\s*641px\s*\)\s*\{[\s\S]*?\.session-usage-meta\s*>\s*\.session-usage-stats\s*\{[^}]*order:\s*1/);
  });

  it('allows Task Mode Pro overview slot and banner to auto-expand for multi-line content with :empty collapse and bounded scroll', () => {
    const css = readStylesheetWithImports(resolve(__dirname, '../src/styles.css'));
    const slotRule = css.match(/\.global-task-overview-slot\s*\{[^}]*\}/)?.[0] ?? '';
    expect(slotRule).toContain('flex: 0 0 auto');
    expect(slotRule).toContain('min-height: 0');
    expect(slotRule).not.toMatch(/flex:\s*0\s+0\s+50px/);
    expect(slotRule).not.toMatch(/\bheight:\s*50px/);
    expect(css).toMatch(/\.global-task-overview-slot:empty\s*\{[^}]*margin:\s*0/);

    const bannerRule = css.match(/\.global-task-overview-banner\s*\{[^}]*\}/)?.[0] ?? '';
    expect(bannerRule).toContain('height: auto');
    expect(bannerRule).toContain('min-height: 36px');
    expect(bannerRule).toContain('align-items: flex-start');
    expect(bannerRule).not.toMatch(/\bheight:\s*100%/);
    expect(bannerRule).not.toMatch(/align-items:\s*center/);

    const textRule = css.match(/\.global-task-overview-banner-text\s*\{[^}]*\}/)?.[0] ?? '';
    expect(textRule).toContain('white-space: pre-wrap');
    expect(textRule).toContain('overflow-wrap: anywhere');
    expect(textRule).toContain('max-height: min(32vh, 220px)');
    expect(textRule).toContain('overflow-y: auto');
    expect(textRule).not.toContain('-webkit-line-clamp');
    expect(textRule).not.toMatch(/overflow:\s*hidden/);
  });

  it('scopes Obsidian-Gold borders, task progress bars, and muted gold scrollbars strictly under html.pro-unlocked', () => {
    const css = readStylesheetWithImports(resolve(__dirname, '../src/styles.css')).replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).toMatch(/html\.pro-unlocked\s*\{[^}]*--pro-gold-border:/);
    expect(css).toMatch(/html\.pro-unlocked\s+\.global-task-progress-impl-bar\s*\{[^}]*background:/);
    expect(css).toMatch(/html\.pro-unlocked\s+\.global-task-progress-audit-bar\s*\{[^}]*background:/);
    expect(css).toMatch(/html\.pro-unlocked\s+\.global-task-progress-impl-label\s*\{[^}]*color:/);
    expect(css).toMatch(/html\.pro-unlocked\s+\.global-task-progress-audit-label\s*\{[^}]*color:/);
    expect(css).toMatch(/html\.pro-unlocked\s+\.discussion-progress-fill,\s*html\.pro-unlocked\s+\.discussions-progress-fill\s*\{[^}]*background:/);
    expect(css).toMatch(/html\.pro-unlocked\s+\.layout\s+\.subsession-card:not\(\.subsession-card-rail\)\s+\.subsession-card-ctx-fill\s*\{[^}]*background:/);
    expect(css).toMatch(/html\.pro-unlocked\s+\.layout\s+\.chat-view::-webkit-scrollbar-thumb/);
    expect(css).toMatch(/html\.pro-unlocked\s+\.layout\s+\.subcard:not\(\.subcard-open\):not\(\.subcard-focused\):not\(:hover\)/);
    expect(css).toMatch(/html\.pro-unlocked\s+\.layout\s+\.controls-wrapper-sweep::before\s*\{[^}]*rgba\(245,\s*196,\s*81/);
    expect(css).toMatch(/html\.pro-unlocked\s+\.layout\s+\.subcard-running-pulse::after,\s*html\.pro-unlocked\s+\.layout\s+\.tab\.busy::after\s*\{[^}]*rgba\(245,\s*196,\s*81/);
    expect(css).toMatch(/html\.pro-unlocked\s+\.layout\s+\.session-ctx-bar\s*\{[^}]*border-color:\s*var\(--pro-gold-border\)/);
  });

  it('styles auto-dictate mic A glyph in cyan by default and champagne gold under html.pro-unlocked without breaking touch-callout suppression', () => {
    const css = readStylesheetWithImports(resolve(__dirname, '../src/styles.css')).replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).toMatch(/\.voice-mic-auto-glyph\s*\{[^}]*color:\s*#38bdf8;[^}]*stroke:\s*#38bdf8/);
    expect(css).toMatch(/html\.pro-unlocked\s+\.voice-mic-auto-glyph\s*\{[^}]*color:\s*#f5c451;[^}]*stroke:\s*#f5c451/);
    expect(css).toMatch(/\.btn-voice-embedded\s*\{[^}]*-webkit-touch-callout:\s*none;/);
    expect(css).toMatch(/\.controls-auto-dictate-toast\.is-disabled/);
    expect(css).toMatch(/html\.pro-unlocked\s+\.controls-auto-dictate-toast\.is-enabled/);
  });

  it('themes the mobile server dropdown menu and cards with frosted Liquid Glass under .layout and harmonizes html.pro-unlocked', () => {
    const preShell = cssWithoutComments.slice(0, cssWithoutComments.indexOf('/* ── Global Apple Liquid Glass Shell'));
    const globalGlassSection = css.slice(css.indexOf('/* ── Global Apple Liquid Glass Shell')).replace(/\/\*[\s\S]*?\*\//g, '');

    // Frosted blur & specular inner top highlight on dropdown container and bottom footer bar
    const menuGlassMatch = preShell.match(/\.layout\s+\.mobile-server-menu\s*\{([^}]*)\}/);
    expect(menuGlassMatch).not.toBeNull();
    expect(menuGlassMatch![1]).toMatch(/rgba\(/);
    expect(menuGlassMatch![1]).not.toMatch(/#1a1e25|#12161c/);
    expect(menuGlassMatch![1]).toMatch(/-webkit-backdrop-filter:\s*blur\(/);
    expect(menuGlassMatch![1]).toMatch(/backdrop-filter:\s*blur\(/);
    expect(menuGlassMatch![1]).toMatch(/border-radius:\s*16px/);
    expect(menuGlassMatch![1]).toMatch(/inset 0 1px 0 rgba\(/);

    const footerGlassMatch = preShell.match(/\.layout\s+\.mobile-server-menu-language\s*\{([^}]*)\}/);
    expect(footerGlassMatch).not.toBeNull();
    expect(footerGlassMatch![1]).toMatch(/rgba\(/);
    expect(footerGlassMatch![1]).not.toMatch(/#14181f/);
    expect(footerGlassMatch![1]).toMatch(/-webkit-backdrop-filter:\s*blur\(/);
    expect(footerGlassMatch![1]).toMatch(/backdrop-filter:\s*blur\(/);
    expect(footerGlassMatch![1]).toMatch(/inset 0 1px 0 rgba\(/);

    // Native iOS / Mac compositor disable rules + opaque-enough translucent contrast fallback
    expect(preShell).toMatch(/html\[data-native-platform="ios"\]\s+\.layout\s+\.mobile-server-menu,\s*:is\(html\.native-ios-mac,\s*html\.native-mac-desktop\)\s+\.layout\s+\.mobile-server-menu\s*\{[^}]*rgba\(24,\s*30,\s*40,\s*0\.96\)[^}]*rgba\(12,\s*16,\s*23,\s*0\.985\)/);
    expect(preShell).toMatch(/html\[data-native-platform="ios"\]\s+\.layout\s+\.mobile-server-menu-language,\s*:is\(html\.native-ios-mac,\s*html\.native-mac-desktop\)\s+\.layout\s+\.mobile-server-menu-language\s*\{[^}]*rgba\(22,\s*27,\s*36,\s*0\.97\)[^}]*rgba\(12,\s*16,\s*23,\s*0\.99\)/);

    // Global Apple Liquid Glass section (no blur(), strictly .layout-scoped) styles cards, states & badges
    expect(globalGlassSection).toMatch(/\.layout\s+\.mobile-server-menu-body\s*\{[^}]*gap:\s*7px 6px;[^}]*padding:\s*8px/);
    expect(globalGlassSection).toMatch(/\.layout\s+\.mobile-server-menu-folded\s*\{[^}]*border-radius:\s*12px/);

    const cardRule = globalGlassSection.match(/\.layout\s+\.mobile-server-menu-server\s*\{([^}]*)\}/);
    expect(cardRule).not.toBeNull();
    expect(cardRule![1]).toMatch(/border-radius:\s*10px/);
    expect(cardRule![1]).toMatch(/rgba\(38,\s*45,\s*57,\s*0\.90\)/);
    expect(cardRule![1]).toMatch(/inset 0 1px 0 rgba\(/);

    expect(globalGlassSection).toMatch(/\.layout\s+\.mobile-server-menu-server:nth-of-type\(3n\)\s*\{[^}]*border-right-color:\s*rgba\(255,\s*255,\s*255,\s*0\.12\)/);
    expect(globalGlassSection).toMatch(/\.layout\s+\.mobile-server-menu-server\.pinned::after\s*\{[^}]*display:\s*none/);

    const pinnedCardRule = globalGlassSection.match(/\.layout\s+\.mobile-server-menu-server\.pinned\s*\{([^}]*)\}/);
    expect(pinnedCardRule).not.toBeNull();
    expect(pinnedCardRule![1]).toMatch(/inset 3px 0 0 rgba\(251,\s*191,\s*36/);
    expect(pinnedCardRule![1]).toMatch(/border-color:\s*rgba\(148,\s*163,\s*184/);
    expect(pinnedCardRule![1]).not.toMatch(/74,\s*222,\s*128|34,\s*197,\s*94|56,\s*189,\s*248/);

    const activeCardRule = globalGlassSection.match(/\.layout\s+\.mobile-server-menu-server\.active\s*\{([^}]*)\}/);
    expect(activeCardRule).not.toBeNull();
    expect(activeCardRule![1]).not.toMatch(/#4a4e55|#343940/);
    expect(activeCardRule![1]).toMatch(/rgba\(/);
    expect(activeCardRule![1]).toMatch(/border-color:\s*rgba\(56,\s*189,\s*248/);

    const pinnedActiveCardRule = globalGlassSection.match(/\.layout\s+\.mobile-server-menu-server\.pinned\.active\s*\{([^}]*)\}/);
    expect(pinnedActiveCardRule).not.toBeNull();
    expect(pinnedActiveCardRule![1]).toMatch(/border-color:\s*rgba\(56,\s*189,\s*248/);
    expect(pinnedActiveCardRule![1]).toMatch(/inset 3px 0 0 rgba\(251,\s*191,\s*36/);
    expect(pinnedActiveCardRule![1]).not.toMatch(/134,\s*239,\s*172|16,\s*185,\s*129/);

    const badgeRule = globalGlassSection.match(/\.layout\s+\.mobile-server-menu-badges\s*\{([^}]*)\}/);
    expect(badgeRule).not.toBeNull();
    expect(badgeRule![1]).not.toMatch(/#181c22/);
    expect(badgeRule![1]).toMatch(/border-radius:\s*999px/);

    const sharedCardRule = globalGlassSection.match(/\.layout\s+\.mobile-server-menu-shared\s+\.shared-entry-row\s*\{([^}]*)\}/);
    expect(sharedCardRule).not.toBeNull();
    expect(sharedCardRule![1]).toMatch(/border-radius:\s*10px/);
    expect(sharedCardRule![1]).toMatch(/rgba\(38,\s*45,\s*57,\s*0\.90\)/);

    const remoteCardRule = globalGlassSection.match(/\.layout\s+\.mobile-server-menu-remote-btn\s*\{([^}]*)\}/);
    expect(remoteCardRule).not.toBeNull();
    expect(remoteCardRule![1]).toMatch(/rgba\(40,\s*47,\s*59,\s*0\.94\)/);
    const disabledRemoteCardRule = globalGlassSection.match(/\.layout\s+\.mobile-server-menu-remote-btn\.is-disabled\s*\{([^}]*)\}/);
    expect(disabledRemoteCardRule).not.toBeNull();
    expect(disabledRemoteCardRule![1]).toMatch(/opacity:\s*0\.84/);
    expect(disabledRemoteCardRule![1]).toMatch(/rgba\(28,\s*34,\s*44,\s*0\.90\)/);
    const remoteChipRule = globalGlassSection.match(/\.layout\s+\.mobile-server-menu-remote-panel\s+\.controlled-nodes-team-chip\s*\{([^}]*)\}/);
    expect(remoteChipRule).not.toBeNull();
    expect(remoteChipRule![1]).toMatch(/rgba\(30,\s*36,\s*46,\s*0\.92\)/);

    // Pro Obsidian-Gold harmony
    expect(globalGlassSection).toMatch(/html\.pro-unlocked\s+\.layout\s+[\s\S]*?\.mobile-server-menu\b[\s\S]*?border-color:\s*var\(--pro-gold-border\)/);
    expect(globalGlassSection).toMatch(/html\.pro-unlocked\s+\.layout\s+[\s\S]*?\.mobile-server-menu-server\.active(?!:not\()[\s\S]*?border-color:\s*var\(--pro-gold-border-strong\)/);
    expect(globalGlassSection).toMatch(/html\.pro-unlocked\s+\.layout\s+\.mobile-server-menu-server\.active\s*\{[^}]*background:/);
    expect(globalGlassSection).toMatch(/html\.pro-unlocked\s+\.layout\s+\.mobile-server-menu-server\.pinned\.active\s*\{[^}]*inset 3px 0 0 rgba\(251,\s*191,\s*36[^}]*var\(--pro-gold-ring\)/);
  });

  it('gates login brand Pro crown and Obsidian-Gold logo overrides strictly behind html.pro-unlocked', () => {
    const css = readStylesheetWithImports(resolve(__dirname, '../src/styles.css')).replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).toMatch(/\.login-brand-pro-crown\s*\{[^}]*display:\s*none;/);
    expect(css).toMatch(/html\.pro-unlocked\s+\.login-brand-pro-crown\s*\{[^}]*display:\s*block;/);
    expect(css).toMatch(/html\.pro-unlocked\s+\.login-brand-logo\s*\{[^}]*border-color:\s*rgba\(245,\s*196,\s*81/);
    const defaultLogoRule = css.match(/\.login-brand-logo\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(defaultLogoRule).not.toContain('245, 196, 81');
  });

  it('styles .login-subtitle as a dark rounded wrapping pill badge used by LoginPage and NativeAuthBridge', () => {
    const subtitleRule = cssWithoutComments.match(/\.login-subtitle\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(subtitleRule).toContain('border-radius: 9999px');
    expect(subtitleRule).toContain('max-width: 100%');
    expect(subtitleRule).toContain('overflow-wrap: break-word');
    const nativeAuthBridge = readFileSync(resolve(__dirname, '../src/pages/NativeAuthBridge.tsx'), 'utf8');
    expect(nativeAuthBridge).toContain('class="login-subtitle"');
  });

  it('gives Android mobile footer status full bottom safe-area clearance without iOS 18px subtraction or 15px inline cap', () => {
    // Base / iOS rules remain unchanged
    expect(cssWithoutComments).toMatch(/\.subcard-mobile-footer-status\s*\{[^}]*padding:\s*1px 8px max\(0px,\s*calc\(max\(var\(--sab,\s*0px\),\s*env\(safe-area-inset-bottom,\s*0px\)\)\s*-\s*18px\)\);/);
    expect(cssWithoutComments).toMatch(/\.subcard-bar-mobile-inline-footer\s*\{[^}]*padding-bottom:\s*min\(15px,/);

    // Android rules sit outside @media (max-width: 420px) and use full bottom safe-area clearance
    const androidFooterMatch = cssWithoutComments.match(
      /html\[data-native-platform="android"\]\s+\.subcard-mobile-footer-status:not\(\.subcard-mobile-footer-status-inline\)\s*\{([^}]*)\}/,
    );
    expect(androidFooterMatch).not.toBeNull();
    expect(androidFooterMatch![1]).toContain('var(--safe-area-inset-bottom, 0px)');
    expect(androidFooterMatch![1]).toContain('calc(4px + max(');
    expect(androidFooterMatch![1]).not.toContain('- 18px');

    const androidEmptyMatch = cssWithoutComments.match(
      /html\[data-native-platform="android"\]\s+\.subcard-bar-mobile-empty:not\(\.subcard-bar-mobile-inline-footer\)\s+\.subcard-mobile-footer-status\s*\{([^}]*)\}/,
    );
    expect(androidEmptyMatch).not.toBeNull();
    expect(androidEmptyMatch![1]).toContain('var(--safe-area-inset-bottom, 0px)');
    expect(androidEmptyMatch![1]).not.toContain('- 18px');

    const androidInlineMatch = cssWithoutComments.match(
      /html\[data-native-platform="android"\]\s+\.subcard-bar-mobile-inline-footer\s*\{([^}]*)\}/,
    );
    expect(androidInlineMatch).not.toBeNull();
    expect(androidInlineMatch![1]).toContain('var(--safe-area-inset-bottom, 0px)');
    expect(androidInlineMatch![1]).not.toContain('min(15px');

    const androidExpandedCardMatch = cssWithoutComments.match(
      /html\[data-native-platform="android"\]\s+\.subcard-bar-mobile-expanded\s+\.subcard\s*\{([^}]*)\}/,
    );
    expect(androidExpandedCardMatch).not.toBeNull();
    expect(androidExpandedCardMatch![1]).toContain('var(--safe-area-inset-bottom, 0px)');
    expect(androidExpandedCardMatch![1]).not.toContain('- 18px');
  });

  it('gives KaTeX math blocks horizontal scrolling and keeps built CSS free of data:font URIs', () => {
    const mathBlockRule = cssWithoutComments.match(/\.chat-math-block\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(mathBlockRule).toContain('white-space: normal');
    expect(mathBlockRule).toContain('max-width: 100%');
    expect(mathBlockRule).toContain('overflow-x: auto');
    expect(cssWithoutComments).toMatch(/\.chat-math-inline\s*\{[^}]*white-space:\s*normal/);
    if (builtCss) {
      expect(builtCss).not.toMatch(/url\(\s*['"]?data:(?:font|application\/font|application\/x-font)/i);
    }
  });

  it('styles machine-terminal-tab-add cleanly and keeps ControlledNodeMachineMenu z-index above mobile overlay', () => {
    const quickMenuRule = cssWithoutComments.match(/\.controlled-node-quick-menu\s*\{([^}]*)\}/)?.[1] ?? '';
    const zMatch = quickMenuRule.match(/z-index:\s*(\d+)/);
    expect(zMatch).not.toBeNull();
    expect(Number(zMatch![1])).toBeGreaterThan(6530);

    const addRule = cssWithoutComments.match(/\.machine-terminal-tab-add\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(addRule).toContain('flex-shrink: 0');
    const mobileCloseRules = cssWithoutComments.match(/\.machine-terminal-mobile-close\s*\{([^}]*)\}/g)?.join('\n') ?? '';
    expect(mobileCloseRules).toContain('margin-left: auto');
    expect(mobileCloseRules).toContain('flex-shrink: 0');
  });

  it('styles controlled-nodes filter pills and count badges for narrow single-line alignment and contrast', () => {
    const pillRule = cssWithoutComments.match(/\.controlled-nodes-filter-pill\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(pillRule).toContain('display: inline-flex');
    expect(pillRule).toContain('white-space: nowrap');

    const labelRule = cssWithoutComments.match(/\.controlled-nodes-filter-pill-label\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(labelRule).toContain('text-overflow: ellipsis');

    const countRule = cssWithoutComments.match(/\.controlled-nodes-filter-pill-count\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(countRule).toContain('flex-shrink: 0');
    expect(countRule).toContain('font-variant-numeric: tabular-nums');

    const quickPillRule = cssWithoutComments.match(/\.controlled-node-quick-status-filter \.controlled-nodes-filter-pill\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(quickPillRule).toContain('flex: 1 1 auto');
    expect(quickPillRule).toContain('min-width: 0');
  });

  it('hides outer CloudDocs FloatingPanel titlebar during mobile preview and preserves safe-area clearance', () => {
    const media768Blocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*768px\)/);
    const mobileBlock = media768Blocks.find((block) => block.includes('.cloud-docs-preview-header.is-mobile-unified'));
    expect(mobileBlock).toBeTruthy();
    expect(mobileBlock).toContain('.floating-panel.is-mobile.cloud-docs-floating-panel:has(.cloud-docs-preview-header) > .floating-panel-titlebar');
    expect(mobileBlock).toContain('display: none !important');
    expect(mobileBlock).toContain('var(--sat, 0px)');
    expect(mobileBlock).toContain('env(safe-area-inset-top, 0px)');
  });

  it('places .tab-add-btn immediately after the last tab without margin-left auto push', () => {
    const tabAddGlassMatch = cssWithoutComments.match(
      /\.layout\s+\.tab-add-btn,\s*\.layout\.layout-mobile\s+\.tab-add-btn\s*\{([^}]*)\}/,
    );
    expect(tabAddGlassMatch).not.toBeNull();
    const rule = tabAddGlassMatch![1]!;
    expect(rule).toContain('width: 28px');
    expect(rule).toContain('height: 28px');
    expect(rule).toContain('flex: 0 0 28px');
    expect(rule).toContain('margin: 0 2px');
    expect(rule).not.toMatch(/margin:\s*0\s+0\s+0\s+auto/);
    expect(rule).not.toMatch(/margin-left:\s*auto/);
  });

  it('keeps shell MobileComputerKeyboard sizing and subsession shrink guards intact', () => {
    const subContentRule = cssWithoutComments.match(/\.subsession-content\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(subContentRule).toContain('flex: 1');
    expect(subContentRule).toContain('min-height: 0');
    expect(subContentRule).toContain('overflow: hidden');

    const kbRule = cssWithoutComments.match(/\.remote-desktop-mobile-keyboard\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(kbRule).toContain('box-sizing: border-box');
    expect(kbRule).toContain('flex-shrink: 0');
    expect(kbRule).toContain('overflow-y: auto');

    const controlsKbRule = cssWithoutComments.match(/\.controls-wrapper\s+\.remote-desktop-mobile-keyboard\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(controlsKbRule).toContain('grid-row: auto');
    expect(controlsKbRule).toContain('min-height: 0');

    expect(cssWithoutComments).toMatch(/\.controls-wrapper:has\(\.shell-mobile-keyboard\)\s*\{[^}]*flex:\s*0 1 auto/);
    expect(cssWithoutComments).toMatch(/\.subsession-session-surface:has\(\.shell-mobile-keyboard\)\s*>\s*\.subsession-content\s*\{[^}]*min-height:\s*48px/);
    expect(cssWithoutComments).toMatch(/\.shortcut-btn-keyboard\.is-active\s*\{[^}]*border-color:/);
    expect(cssWithoutComments).toMatch(/\.shortcut-btn-paste\s+svg\s*\{[^}]*pointer-events:\s*none/);

    expect(cssWithoutComments).toMatch(
      /\.machine-terminal-shell-root:has\(\.machine-terminal-mobile-keyboard\)\s+\.machine-terminal-viewport,\s*\.machine-terminal-session:has\(\.machine-terminal-mobile-keyboard\)\s*>\s*\.machine-terminal-viewport\s*\{[^}]*min-height:\s*48px/,
    );
    expect(cssWithoutComments).toMatch(
      /\.machine-terminal-shell-root\s+\.machine-terminal-mobile-keyboard,\s*\.machine-terminal-session\s+\.machine-terminal-mobile-keyboard\s*\{[^}]*grid-row:\s*auto[^}]*flex:\s*0 1 auto[^}]*min-height:\s*0/,
    );
    expect(cssWithoutComments).toMatch(/\.machine-terminal-quick-btn\.is-active\s*\{[^}]*border-color:/);
    expect(cssWithoutComments).toMatch(
      /\.machine-terminal-shell-root\.is-mobile-keyboard-compact\s+\.machine-terminal-tabbar\s*\{[^}]*min-height:\s*28px/,
    );
    expect(cssWithoutComments).toMatch(
      /\.machine-terminal-shell-root\.is-mobile-keyboard-compact\s+\.machine-terminal-toolbar,\s*\.machine-terminal-shell-root\.is-mobile-keyboard-compact\s+\.machine-terminal-quick-keys[^{]*\{[^}]*display:\s*none/,
    );
    expect(cssWithoutComments).toMatch(
      /\.machine-terminal-shell-root\.is-mobile-keyboard-compact\s+\.machine-terminal-mobile-keyboard[^{]*\{[^}]*padding:\s*4px 8px/,
    );
  });

  it('positions .server-icon-seq straddling the top-center border with sidebar gap clearance', () => {
    const barRule = cssWithoutComments.match(/\.server-icon-bar\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(barRule).toContain('gap: 7px');

    const seqRule = cssWithoutComments.match(/\.server-icon-seq\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(seqRule).toContain('position: absolute');
    expect(seqRule).toContain('top: -6px');
    expect(seqRule).toContain('left: 50%');
    expect(seqRule).toContain('transform: translateX(-50%)');
    expect(seqRule).toContain('pointer-events: none');

    expect(cssWithoutComments).toMatch(/\.server-icon-active\s+\.server-icon-seq\s*\{[^}]*border-color:/);
    expect(cssWithoutComments).toMatch(/\.layout\s+\.server-icon-seq\s*\{/);
    expect(cssWithoutComments).toMatch(/\.layout\s+\.server-icon-active\s+\.server-icon-seq\s*\{/);
    expect(cssWithoutComments).toMatch(/\.server-icon\.server-icon-server\.server-icon-has-account-badge\s*\{[^}]*height:\s*59px/);
    expect(cssWithoutComments).toMatch(/\.server-icon-account-badge\s*\{[^}]*top:\s*8px/);
    expect(cssWithoutComments).toMatch(/\.server-icon\s*>\s*\.share-state-indicator\s*\{[^}]*width:\s*12px/);
  });

  it('keeps cross-machine collab cards bounded and wraps jump pill cleanly on 390px mobile viewports', () => {
    const collabCardRule = cssWithoutComments.match(/\.chat-collab-card\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(collabCardRule).toContain('width: 100%');
    expect(collabCardRule).toContain('max-width: 100%');
    expect(collabCardRule).toContain('min-width: 0');
    expect(collabCardRule).toContain('box-sizing: border-box');
    expect(collabCardRule).toContain('overflow-wrap: anywhere');

    const jumpBtnRule = cssWithoutComments.match(/\.chat-collab-card-jump\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(jumpBtnRule).toContain('min-width: 0');
    expect(jumpBtnRule).toContain('max-width: 100%');

    const mobileBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(\s*max-width:\s*640px\s*\)/);
    const collabMobileBlock = mobileBlocks.find((b) => b.includes('.chat-collab-card-jump'));
    expect(collabMobileBlock).toBeDefined();
    expect(extractDirectStyleRule(collabMobileBlock!, /\.chat-collab-card-jump/)).toContain('flex: 1 1 100%');
    const mobileJumpLabel = extractDirectStyleRule(collabMobileBlock!, /\.chat-collab-card-jump-label/);
    expect(mobileJumpLabel).toContain('white-space: normal');
    expect(mobileJumpLabel).toContain('overflow-wrap: anywhere');
  });

  it('scopes inline chat card typography to Aa --imcodes-chat-font-size and --imcodes-chat-font-family inside .chat-view:not(.chat-view-preview)', () => {
    expect(cssWithoutComments).toMatch(/\.chat-view:not\(\.chat-view-preview\)\s+\[class\*="task-pair-"\][\s\S]*?font-family:\s*var\(--imcodes-chat-font-family,/);
    expect(cssWithoutComments).toMatch(/\.chat-view:not\(\.chat-view-preview\)\s+\.task-pair-event-card\s+\.task-pair-chip-task\s+strong\s*\{[^}]*font-size:\s*var\(--imcodes-chat-font-size,\s*14px\);[^}]*font-weight:\s*700;/s);
    expect(cssWithoutComments).toMatch(/\.chat-view:not\(\.chat-view-preview\)\s+\.chat-collab-card-body\s*\{[^}]*font-size:\s*var\(--imcodes-chat-font-size,\s*14px\);/s);
    expect(cssWithoutComments).toMatch(/\.chat-view:not\(\.chat-view-preview\)\s+:is\(\.chat-collab-card,\s*\.delegation-reply-card,\s*\.peer-audit-result-card,\s*\.task-pair-event-card,\s*\.ask-question-timeline-card\)\s+\.chat-rich-text\s*\{[^}]*font-size:\s*inherit;/s);
    expect(cssWithoutComments).toMatch(/\.chat-view:not\(\.chat-view-preview\)\s+:is\(\.chat-collab-card,\s*\.delegation-reply-card,\s*\.peer-audit-result-card,\s*\.task-pair-event-card,\s*\.ask-question-timeline-card\)\s+:is\(\.chat-heading,\s*h1,\s*h2,\s*h3,\s*h4,\s*h5,\s*h6\)\s*\{[^}]*font-size:\s*inherit;/s);
    expect(cssWithoutComments).toMatch(/\.chat-view:not\(\.chat-view-preview\)\s+:is\(\.chat-collab-card,\s*\.delegation-reply-card,\s*\.peer-audit-result-card,\s*\.task-pair-event-card,\s*\.ask-question-timeline-card\)\s+:is\(\.chat-table,\s*\.chat-table th,\s*\.chat-table td\)\s*\{[^}]*font-size:\s*inherit;/s);
    expect(cssWithoutComments).toMatch(/\.chat-view:not\(\.chat-view-preview\)\s+\.ask-question-timeline-card\s+\.ask-question-timeline-question[\s\S]*?font-size:\s*var\(--imcodes-chat-font-size,\s*14px\);/);
  });

  it('keeps WorkspaceSessionPickerModal server switcher tabs horizontally scrollable and dialog bounded on mobile', () => {
    const dialogRule = cssWithoutComments.match(/\.workspace-picker-dialog\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(dialogRule).toContain('max-height: min(100%, 640px)');
    expect(dialogRule).toContain('overflow: hidden');
    expect(dialogRule).toContain('box-sizing: border-box');

    const tabsRule = cssWithoutComments.match(/\.workspace-picker-tabs\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(tabsRule).toContain('overflow-x: auto');
    expect(tabsRule).toContain('max-width: 100%');
    expect(tabsRule).toContain('min-width: 0');
    expect(tabsRule).toContain('flex-shrink: 0');

    const tabRule = cssWithoutComments.match(/\.workspace-picker-tab\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(tabRule).toContain('flex: 0 0 auto');
    expect(tabRule).toContain('white-space: nowrap');
  });

  it('keeps QuickInputPanel tabs horizontally scrollable on mobile and styles grouped compact Skills grid cards', () => {
    const tabsRule = cssWithoutComments.match(/\.qp-tabs\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(tabsRule).toContain('overflow-x: auto');
    expect(cssWithoutComments).toMatch(/\.qp-skill-panel\s*\{[^}]*display:\s*flex/);
    const skillItemsRule = cssWithoutComments.match(/\.qp-skill-items\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(skillItemsRule).toContain('overflow: auto');
    expect(skillItemsRule).toContain('display: block');
    expect(skillItemsRule).toContain('min-height: 0');
    expect(skillItemsRule).toContain('-webkit-overflow-scrolling: touch');
    expect(skillItemsRule).toContain('touch-action: pan-y');
    const marketBodyRule = cssWithoutComments.match(/\.qp-skill-market-body\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(marketBodyRule).toContain('display: block');
    expect(marketBodyRule).toContain('min-height: 0');
    expect(marketBodyRule).toContain('overflow-y: auto');
    expect(marketBodyRule).toContain('-webkit-overflow-scrolling: touch');
    expect(marketBodyRule).toContain('touch-action: pan-y');
    expect(cssWithoutComments).toMatch(/\.qp-skill-group-grid\s*\{[^}]*repeat\(\s*5/);
    expect(cssWithoutComments).toMatch(/\.qp-skill-item\s*\{[^}]*display:\s*flex/);
    const skillTitleRule = cssWithoutComments.match(/\.qp-skill-title\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(skillTitleRule).toContain('text-overflow: ellipsis');
    expect(skillTitleRule).toMatch(/line-height:\s*1\.35/);
    expect(skillTitleRule).toMatch(/padding-block:\s*1px/);

    const tabletBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(\s*max-width:\s*960px\s*\)/);
    const skillTabletBlock = tabletBlocks.find((b) => b.includes('.qp-skill-group-grid'));
    expect(skillTabletBlock).toBeDefined();
    expect(extractDirectStyleRule(skillTabletBlock!, /\.qp-skill-group-grid/)).toContain('repeat(4');

    const mobileBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(\s*max-width:\s*640px\s*\)/);
    const qpMobileBlock = mobileBlocks.find((b) => b.includes('.qp-tabs'));
    expect(qpMobileBlock).toBeDefined();
    expect(extractDirectStyleRule(qpMobileBlock!, /\.qp-tabs/)).toContain('overflow-x: auto');
    const skillMobileBlock = mobileBlocks.find((b) => b.includes('.qp-skill-group-grid'));
    expect(skillMobileBlock).toBeDefined();
    expect(skillMobileBlock).not.toContain('.qp-skill-subtabs');
    expect(extractDirectStyleRule(skillMobileBlock!, /\.qp-skill-group-grid/)).toContain('repeat(3');
    expect(skillMobileBlock).toMatch(/\.qp-pill\.qp-alias-item\.qp-skill-item[\s\S]*min-height:\s*28px/);
    expect(skillMobileBlock).not.toMatch(/\.qp-skill-npx-source[^{]*\{[^}]*display:\s*none/);
    const mobileSubtitleRule = extractDirectStyleRule(skillMobileBlock!, /\.qp-skill-npx-source/) ?? '';
    expect(mobileSubtitleRule).toContain('-webkit-line-clamp: 2');
    expect(mobileSubtitleRule).toContain('white-space: normal');
    expect(mobileSubtitleRule).toContain('overflow-wrap: anywhere');
    expect(mobileSubtitleRule).not.toMatch(/display:\s*none/);
    const npxMetaRule = cssWithoutComments.match(/\.qp-skill-npx-meta\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(npxMetaRule).toContain('flex: 1 1 auto');
    expect(npxMetaRule).toContain('min-width: 0');
    expect(skillMobileBlock).toMatch(/\.qp-skill-group-dir[\s\S]*display:\s*none/);
    expect(skillMobileBlock).toMatch(/\.qp-skill-scope-badge[\s\S]*display:\s*none/);
  });

  it('scopes aggregated workbench per-server accent styles solely to .tab-server-badge without whole-tab tinting', () => {
    const lightCssWithoutComments = readStylesheetWithImports(resolve(import.meta.dirname, '../src/styles-light.css'))
      .replace(/\/\*[\s\S]*?\*\//g, '');
    expect(cssWithoutComments).not.toMatch(/\.tab(?:\.brain)?\[data-server-color-slot\]/);
    expect(lightCssWithoutComments).not.toMatch(/\.tab(?:\.brain)?\[data-server-color-slot\]/);
    expect(cssWithoutComments).not.toMatch(/\.tab-workspace-offline\s*\{\s*opacity:/);
    expect(cssWithoutComments).toMatch(/\.tab-workspace-offline\s+\.tab-top-left-badges\s*>\s*:not\(\.tab-server-badge\)[\s\S]*?opacity:\s*0\.72/);

    expect(cssWithoutComments).toMatch(/\.tab-bar\.is-workspace-aggregate\s+\.tab-server-badge\[data-server-color-slot\][^{]*\{[^}]*color:\s*var\(--agg-server-badge-fg[^}]*rgba\(var\(--agg-server-rgb\),\s*0\.44\)/);
    expect(cssWithoutComments).toMatch(/html\.pro-unlocked\s+\.layout\s+\.tab-bar\.is-workspace-aggregate\s+\.tab\.active\s+\.tab-server-badge\[data-server-color-slot\][^{]*\{[^}]*color:\s*var\(--agg-server-active-fg[^}]*rgba\(var\(--agg-server-rgb\),\s*0\.56\)/);
    expect(cssWithoutComments).toMatch(/\.tab-bar\.is-workspace-aggregate\s+\.tab-server-badge\[data-server-color-slot\]\.is-offline[^{]*\{[^}]*rgba\(var\(--agg-server-rgb\),\s*0\.28\)[^}]*border-color:\s*rgba\(var\(--agg-server-rgb\),\s*0\.65\)/);
    expect(cssWithoutComments).toMatch(/html\.pro-unlocked\s+\.layout\.layout-mobile\s+\.tab-bar\.is-workspace-aggregate\s+\.tab\.active\s+\.tab-server-badge\[data-server-color-slot\]\.is-offline[^{]*\{[^}]*color:\s*var\(--agg-server-active-fg[^}]*rgba\(var\(--agg-server-rgb\),\s*0\.36\)/);

    expect(lightCssWithoutComments).toMatch(/html\[data-theme="light"\]\s+\.tab-bar\.is-workspace-aggregate\s+\.tab-server-badge\[data-server-color-slot\][^{]*\{[^}]*background:\s*rgba\(var\(--agg-server-rgb\),\s*0\.20\)/);
    expect(lightCssWithoutComments).toMatch(/html\[data-theme="light"\]\.pro-unlocked\s+\.layout\s+\.tab-bar\.is-workspace-aggregate\s+\.tab\.active\s+\.tab-server-badge\[data-server-color-slot\][^{]*\{[^}]*background:\s*rgba\(var\(--agg-server-rgb\),\s*0\.26\)[^}]*border-color:\s*rgb\(var\(--agg-server-rgb\)\)/);
    expect(lightCssWithoutComments).toMatch(/html\[data-theme="light"\]\s+\.tab-bar\.is-workspace-aggregate\s+\.tab-server-badge\[data-server-color-slot\]\.is-offline[^{]*\{[^}]*background:\s*rgba\(var\(--agg-server-rgb\),\s*0\.12\)/);
    expect(lightCssWithoutComments).toMatch(/html\[data-theme="light"\]\.pro-unlocked\s+\.layout\.layout-mobile\s+\.tab-bar\.is-workspace-aggregate\s+\.tab\.active\s+\.tab-server-badge\[data-server-color-slot\]\.is-offline[^{]*\{[^}]*background:\s*rgba\(var\(--agg-server-rgb\),\s*0\.16\)/);
  });

  it('keeps login-card unclipped, adds toolbar styling, and prevents .login-card .btn from crushing inline-row inputs', () => {
    const loginCard = cssWithoutComments.match(/\.login-card\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(loginCard).toContain('overflow: visible');
    expect(loginCard).toContain('flex-shrink: 0');
    expect(cssWithoutComments).toMatch(/\.login-card-toolbar\s*\{[^}]*justify-content:\s*flex-end/);
    expect(cssWithoutComments).toMatch(/\.login-card\s+\.login-inline-row\s*\{[^}]*display:\s*flex/);
    expect(cssWithoutComments).toMatch(/\.login-card\s+\.login-inline-row\s*>\s*\.input[^{]*\{[^}]*min-width:\s*0/);
    expect(cssWithoutComments).toMatch(/\.login-card\s+\.login-inline-row\s*>\s*\.btn[\s\S]*width:\s*auto/);
    expect(cssWithoutComments).toMatch(/\.login-github-bottom-row\s*\{[^}]*justify-content:\s*center/);
    expect(cssWithoutComments).toMatch(/\.login-card\s+\.btn\.login-github-bottom-btn\s*\{[^}]*width:\s*auto/);

    const lightCss = readStylesheetWithImports(resolve(__dirname, '../src/styles-light.css'));
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.lang-switcher\s*\{/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.login-card\s+\.btn\.login-github-bottom-btn\s*\{/);
  });

  it('stacks session agent card and one-click install control cleanly without horizontal overflow', () => {
    const rowRule = cssWithoutComments.match(/\.session-agent-card-row\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(rowRule).toContain('display: flex');
    expect(rowRule).toContain('flex-direction: column');
    expect(rowRule).toContain('min-width: 0');

    const cardRule = cssWithoutComments.match(/\.session-agent-card\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(cardRule).toContain('width: 100%');
    expect(cardRule).toContain('min-width: 0');

    const installRule = cssWithoutComments.match(/\.session-agent-install-control\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(installRule).toContain('width: 100%');
    expect(installRule).toContain('max-width: none');
    expect(installRule).toContain('height: 24px');

    expect(cssWithoutComments).toMatch(/\.session-agent-header\s*\{[^}]*display:\s*flex[^}]*justify-content:\s*space-between/);
    expect(cssWithoutComments).toMatch(/\.session-agent-refresh-btn\s*\{/);
  });

  it('strictly scopes every selector branch in styles-light.css under html[data-theme="light"] with zero :root or @keyframes dark-mode leakage', () => {
    const clean = readStylesheetWithImports(resolve(__dirname, '../src/styles-light.css'))
      .replace(/\/\*[\s\S]*?\*\//g, '');

    const splitTopLevelCommas = (sel: string): string[] => {
      const branches: string[] = [];
      let paren = 0;
      let bracket = 0;
      let cur = '';
      for (const ch of sel) {
        if (ch === '(') paren++;
        else if (ch === ')') paren = Math.max(0, paren - 1);
        else if (ch === '[') bracket++;
        else if (ch === ']') bracket = Math.max(0, bracket - 1);
        if (ch === ',' && paren === 0 && bracket === 0) {
          if (cur.trim()) branches.push(cur.trim());
          cur = '';
        } else {
          cur += ch;
        }
      }
      if (cur.trim()) branches.push(cur.trim());
      return branches;
    };

    const unscoped: string[] = [];
    const forbiddenAtRules: string[] = [];
    const inspectCssBlock = (blockText: string) => {
      let i = 0;
      while (i < blockText.length) {
        const open = blockText.indexOf('{', i);
        if (open === -1) break;
        const prelude = blockText.slice(i, open).trim();
        let depth = 1;
        let j = open + 1;
        while (j < blockText.length && depth > 0) {
          if (blockText[j] === '{') depth++;
          else if (blockText[j] === '}') depth--;
          j++;
        }
        const body = blockText.slice(open + 1, j - 1);
        if (prelude.startsWith('@media') || prelude.startsWith('@supports')) {
          inspectCssBlock(body);
        } else if (prelude.startsWith('@')) {
          forbiddenAtRules.push(prelude);
        } else if (prelude) {
          for (const branch of splitTopLevelCommas(prelude)) {
            if (!branch.startsWith('html[data-theme="light"]')) {
              unscoped.push(branch);
            }
          }
        }
        i = j;
      }
    };

    inspectCssBlock(clean);
    expect(forbiddenAtRules).toEqual([]);
    expect(unscoped).toEqual([]);
  });

  it('styles task-pair decision error retry button and light-mode disabled settings primary buttons with high contrast', () => {
    const css = readStylesheetWithImports(resolve(__dirname, '../src/styles.css'));
    const lightCss = readStylesheetWithImports(resolve(__dirname, '../src/styles-light.css'));
    const settingsTsx = readFileSync(resolve(__dirname, '../src/pages/SettingsPage.tsx'), 'utf8');

    // Dark Mode at-rest styles for non-KB/non-2-image widgets stay untouched; Light overrides live in styles-light.css.
    expect(css).not.toContain('.task-pair-card-decision-error button,');
    expect(css).not.toContain('.settings-btn-primary:disabled');
    expect(lightCss).toContain('html[data-theme="light"] .task-pair-card-decision-error button,');
    expect(lightCss).toContain('html[data-theme="light"] .settings-btn-primary:disabled,');
    expect(lightCss).toContain('html[data-theme="light"] .settings-legal-link');
    expect(lightCss).toContain('html[data-theme="light"] .session-usage-weekly-authorize');
    expect(lightCss).toContain('html[data-theme="light"] .session-live-status-inline');
    expect(lightCss).toContain('html[data-theme="light"] .chat-user.chat-user-origin-user .chat-user-media-overflow-btn');
    expect(settingsTsx).toMatch(/class="settings-btn-primary settings-submit-btn"\s+style=\{\{\s*opacity:/);

    // Light Liquid Glass & Mobile Multiline Composer contracts
    expect(lightCss).toContain('html[data-theme="light"]:not(.native-ios-mac):not(.native-mac-desktop):not([data-native-platform="ios"])');
    const lightBackdropMatches = lightCss.match(
      /html\[data-theme="light"\]:not\(\.native-ios-mac\):not\(\.native-mac-desktop\):not\(\[data-native-platform="ios"\]\)[\s\S]*?backdrop-filter:\s*var\(--lg-backdrop\)/g,
    );
    expect(lightBackdropMatches).toHaveLength(2);
    const chromeBackdropBlock = lightBackdropMatches![0];
    expect(chromeBackdropBlock).toContain('.controls-wrapper::after');
    expect(chromeBackdropBlock).toContain('.controls-composer');
    expect(chromeBackdropBlock).toContain('.voice-hold-hud');
    for (const nestedChild of [
      '.mobile-sidebar-toggle',
      '.mobile-server-btn',
      '.mobile-shared-return-btn',
      '.mobile-server-actions .view-toggle',
      '.mobile-remote-desktop-group .daemon-remote-desktop-btn',
      '.mobile-remote-desktop-group .controlled-nodes-quick-trigger',
      '.tab:not(.incognito)',
      '.shortcut-btn',
      '.controls .btn-attachment-mobile-stacked',
      '.message-pins-summary',
      '.chat-session-usage-btn',
      '.chat-tts-control-group',
      '.chat-panel-toggle',
      '.chat-sdk-agents-toggle',
      '.layout .chat-titlebar > .task-pair-status-panel.is-collapsed',
    ]) {
      expect(chromeBackdropBlock).not.toContain(nestedChild);
    }
    expect(lightCss).toMatch(/html\[data-theme="light"\]\[data-native-platform="ios"\][\s\S]*?backdrop-filter:\s*none\s*!important/);
    expect(lightCss).toContain('html[data-theme="light"] .layout .controls-mobile-multiline .controls-composer:not(.controls-composer-mobile-expanded)');
    expect(lightCss).toContain('html[data-theme="light"] .voice-hold-hud-zone-cancel .voice-hold-hud-atmosphere');
    expect(lightCss).toContain('html[data-theme="light"] .voice-hold-hud-zone-edit .voice-hold-hud-atmosphere');
    expect(lightCss).not.toMatch(/\.voice-hold-hud-zone-cancel\s+\.voice-hold-hud-atmosphere\s*\{\s*background:\s*rgba\(/);
    expect(css).toContain('.remote-desktop-combo-bar .remote-desktop-combo-dpad:is(:active, .is-key-pressed):not([aria-disabled="true"])');
    expect(css).toContain('.remote-desktop-computer-keyboard-row button:is(:active, .is-key-pressed):not(:disabled)');
    expect(css).toContain('.remote-desktop-virtual-mouse button:is(:active, .is-key-pressed):not(:disabled)');
    const reducedMotionIdx = css.lastIndexOf('@media (prefers-reduced-motion: reduce)');
    expect(reducedMotionIdx).toBeGreaterThan(css.indexOf('.remote-desktop-virtual-mouse button:is(:active, .is-key-pressed):not(:disabled)'));
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-combo-quick-keys button:is(:active, .is-key-pressed):not(:disabled)');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-combo-modifiers button:is(:active, .is-key-pressed):not(:disabled)');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-combo-bar .remote-desktop-combo-dpad:is(:active, .is-key-pressed):not([aria-disabled="true"])');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-computer-keyboard-row button:is(:active, .is-key-pressed):not(:disabled)');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-virtual-mouse button:is(:active, .is-key-pressed):not(:disabled)');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-computer-keyboard-row button.has-upper.is-swiping');

    // Split multi-image height <= 120px & Light parity real-device fixes
    expect(css).toContain('.chat-user.chat-user-origin-user .chat-user-message-fold.has-split-layout.has-multi-images .chat-user-media-pane:not(.is-expanded)');
    expect(lightCss).toContain('html[data-theme="light"][data-native-platform="ios"] .layout .shortcut-btn.shortcut-btn-auto.shortcut-btn-auto-active::after');
    expect(lightCss).toContain('html[data-theme="light"].pro-unlocked .layout .message-pins-summary');
    expect(lightCss).toContain('html[data-theme="light"] .chat-remote-desktop-icon');
    expect(lightCss).toContain('html[data-theme="light"] .composer-upload-transport-connecting');
    expect(lightCss).toContain('html[data-theme="light"] .composer-upload-transport-direct');
    expect(lightCss).toContain('html[data-theme="light"] .download-transfer-progress > span');

    // Fixed-overlay ancestors must apply backdrop-filter on pseudo-elements (not on wrappers themselves)
    // and Light virtual mouse handle must override styles.css's !important dark radial-gradient.
    expect(lightCss).toContain('.controls-wrapper::after');
    expect(lightCss).toContain('.chat-titlebar::before');
    expect(lightCss).toContain('.tab-bar::after');
    expect(lightCss).toContain('html[data-theme="light"] .chat-titlebar:has(> .task-pair-status-panel.is-mobile.is-fullscreen:not(.is-collapsed))');
    expect(lightCss).toContain('html[data-theme="light"] .chat-titlebar:has(> .task-pair-status-panel:not(.is-collapsed):not(.is-fullscreen))');
    expect(lightCss).toContain('html[data-theme="light"] .chat-titlebar:has(.message-pins-panel, .chat-tts-settings-popover, .font-prefs-popover)');
    expect(lightCss).toContain('html[data-theme="light"] .chat-view-wrap:has(> .chat-main > .chat-titlebar > .task-pair-status-panel:not(.is-collapsed):not(.is-fullscreen)) > .chat-top-actions');
    expect(lightCss).toContain('html[data-theme="light"] .chat-view-wrap:has(> .chat-main > .chat-titlebar > .task-pair-status-panel.is-mobile.is-fullscreen:not(.is-collapsed)) > .chat-top-actions');
    expect(lightCss).toContain('html[data-theme="light"] .tab-bar:has(.tab-context-menu)');
    expect(lightCss).toContain('.floating-panel:not(.remote-desktop-floating-shell)::before');
    expect(lightCss).toContain('.supervision-task-console::before');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-virtual-mouse-handle {');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-virtual-mouse-handle:is(:active, .is-key-pressed):not(:disabled)');
    expect(css).toContain('.remote-desktop-virtual-mouse-handle:is(:active, .is-key-pressed):not(:disabled)');
  });

  it('keeps high-frequency animations on lightweight GPU transform/opacity and pauses continuous iOS ambient loops', () => {
    const css = readStylesheetWithImports(resolve(__dirname, '../src/styles.css'));
    const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');

    const scanSweepKeyframe = cssWithoutComments.match(/@keyframes\s+scan-sweep\s*\{[^\n]+\}/)?.[0] ?? '';
    expect(scanSweepKeyframe).toContain('translate3d(');
    expect(scanSweepKeyframe).not.toMatch(/\bleft\s*:/);

    const tabBusyKeyframe = cssWithoutComments.match(/@keyframes\s+tab-busy-marquee\s*\{[^\n]+\}/)?.[0] ?? '';
    expect(tabBusyKeyframe).toContain('opacity');
    expect(tabBusyKeyframe).not.toContain('background-position');

    const autoScanKeyframe = cssWithoutComments.match(/@keyframes\s+shortcut-btn-auto-scan\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(autoScanKeyframe).toContain('opacity');
    expect(autoScanKeyframe).not.toContain('background-position');

    const stopScanKeyframe = cssWithoutComments.match(/@keyframes\s+shortcut-btn-stop-scan\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(stopScanKeyframe).toContain('opacity');
    expect(stopScanKeyframe).not.toContain('background-position');
    const baseStopBeforeRule = cssWithoutComments.match(/\.shortcut-btn-stop::before\s*\{[^}]*\}/)?.[0] ?? '';
    expect(baseStopBeforeRule).not.toMatch(/\banimation\s*:/);

    const previewPulseKeyframe = cssWithoutComments.match(/@keyframes\s+chatImagePreviewPulse\s*\{[^\n]+\}/)?.[0] ?? '';
    expect(previewPulseKeyframe).toContain('opacity');
    expect(previewPulseKeyframe).not.toContain('background-position');

    const toolCoreKeyframe = cssWithoutComments.match(/@keyframes\s+chat-tool-activity-core\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(toolCoreKeyframe).toContain('opacity');
    expect(toolCoreKeyframe).not.toContain('box-shadow');

    const consoleFlowKeyframe = cssWithoutComments.match(/@keyframes\s+supervision-console-flow\s*\{[^\n]+\}/)?.[0] ?? '';
    expect(consoleFlowKeyframe).toContain('opacity');
    expect(consoleFlowKeyframe).not.toContain('background-position');

    const remotePulseKeyframe = cssWithoutComments.match(/@keyframes\s+remote-desktop-connection-pulse\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(remotePulseKeyframe).toContain('transform');
    expect(remotePulseKeyframe).not.toContain('box-shadow');

    expect(cssWithoutComments).not.toMatch(/html\[data-native-platform="ios"\]\s+\.session-live-status-inline\.running\s+\.session-live-status-emoji\.gear[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).not.toMatch(/html\[data-native-platform="ios"\]\s+\.session-live-status-inline\.idle\s+\.session-live-status-emoji\.sleep[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).toMatch(/html\[data-native-platform="ios"\]\s+\.controls-target-bubble::after[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).not.toMatch(/html\[data-native-platform="ios"\]\s+\.shortcut-btn-stop-pending[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).not.toMatch(/html\[data-native-platform="ios"\]\s+\.shortcut-btn-execution-clones\.is-busy[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).toMatch(/html\[data-native-platform="ios"\]\s+\.queue-append-success-toast::after[\s\S]*?animation:\s*none/);
    const uploadSignalRule = cssWithoutComments.match(/([^}]*)\{\s*animation:\s*composer-upload-signal\s+1\.1s\s+ease-in-out\s+infinite;\s*\}/);
    expect(uploadSignalRule).not.toBeNull();
    const uploadSignalSelectors = uploadSignalRule![1]
      .split(',')
      .map((sel) => sel.trim())
      .filter(Boolean);
    expect(uploadSignalSelectors).toEqual([
      '.composer-upload-transport-connecting .composer-upload-transport-signal',
      '.composer-upload-transport-falling_back .composer-upload-transport-signal',
      '.composer-upload-transport-recovering .composer-upload-transport-signal',
    ]);
    const iosPauseRule = cssWithoutComments.match(/html\[data-native-platform="ios"\]\s+\.controls-queued-hint::after[\s\S]*?\{\s*animation:\s*none\s*!important;\s*\}/)?.[0] ?? '';
    for (const sel of uploadSignalSelectors) {
      expect(iosPauseRule).not.toContain(`html[data-native-platform="ios"] ${sel}`);
    }
    expect(cssWithoutComments).not.toMatch(/html\[data-native-platform="ios"\]\s+\.quick-sdk-install-progress-bar\.is-indeterminate[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).not.toMatch(/html\[data-native-platform="ios"\]\s+\.controlled-nodes-kicker-signal[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).not.toMatch(/html\[data-native-platform="ios"\]\s+\.download-transfer-progress\.indeterminate\s*>\s*span[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).not.toMatch(/html\[data-native-platform="ios"\]\s+(?:\.layout\s+)?\.controls-wrapper-running\s+\.controls-wrapper-sweep::before[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).not.toMatch(/html\.pro-unlocked\[data-native-platform="ios"\]\s+\.layout\s+\.controls-wrapper-running\s+\.controls-wrapper-sweep::before[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).not.toMatch(/html\[data-native-platform="ios"\]\s+\.layout\s+\.global-task-mode-entry-btn[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).not.toMatch(/html\[data-native-platform="ios"\]\s+\.layout\s+\.global-task-mode-entry-btn\.is-attention[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).not.toMatch(/html\[data-native-platform="ios"\]\s+\.chat-supervision-heartbeat-glyph[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).not.toMatch(/html\[data-native-platform="ios"\]\s+(?:\.layout\s+)?\.subcard-running-pulse::after[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).not.toMatch(/html\[data-native-platform="ios"\]\s+(?:\.layout\s+)?\.tab\.busy::after[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).not.toMatch(/html\.pro-unlocked\[data-native-platform="ios"\]\s+\.layout\s+\.subcard-running-pulse::after[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).not.toMatch(/html\[data-native-platform="ios"\]\s+body\s+\.global-task-mode-entry-btn\.is-attention[\s\S]*?animation:\s*none/);
    expect(cssWithoutComments).toMatch(/html\[data-native-platform="ios"\]\s+\.view-toggle\.mobile-cloud-docs-marquee-btn::before[\s\S]*?animation:\s*none/);
  });

  it('enforces light-mode rounded capsule tabs, crisp inner badges, uniform card borders, bottom dock separation, and visible resize handles', () => {
    const lightCss = readStylesheetWithImports(resolve(__dirname, '../src/styles-light.css'))
      .replace(/\/\*[\s\S]*?\*\//g, '');

    // 1. Crisp rectangular 4-corner-uniform light tabs with full-background active tint (zero purple top bar)
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.tab-bar::after[\s\S]*?border-radius:\s*inherit/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.tab,[\s\S]*?border-radius:\s*6px;[\s\S]*?border-bottom-width:\s*1px;/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.tab\.active,[\s\S]*?background-color:\s*#fcfeff;[\s\S]*?background-image:\s*linear-gradient\(180deg,\s*#dff2fe 0%,\s*#cfe8fe 100%\);[\s\S]*?border-radius:\s*6px;[\s\S]*?font-weight:\s*700;/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.tab\.brain\.active,[\s\S]*?background-color:\s*#fcfeff;[\s\S]*?background-image:\s*linear-gradient\(180deg,\s*#dff2fe 0%,\s*#cfe8fe 100%\);[\s\S]*?border-radius:\s*6px;[\s\S]*?font-weight:\s*700;/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.tab\.brain\.active::before,[\s\S]*?display:\s*none;/);
    expect(lightCss).not.toContain('inset 0 2px 0 #7c3aed');
    expect(lightCss).not.toContain('inset 0 2px 0 #0284c7');
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.tab-rename-input[\s\S]*?border-radius:\s*6px;/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.tab-top-left-badges,[\s\S]*?top:\s*3px;\s*left:\s*6px;/);

    // 2. Uniform 1px borders + rounded corner clipping on chat cards (no thick miter-cut side borders)
    for (const sel of [
      '\\.chat-collab-card',
      '\\.task-pair-event-card',
      '\\.chat-cron-run',
      '\\.chat-pinned-last-sent',
      '\\.chat-file-change',
      '\\.chat-memory-context',
      '\\.chat-user\\.chat-user-origin-user',
    ]) {
      expect(lightCss).toMatch(new RegExp(`html\\[data-theme="light"\\][^\\{]*${sel}[^\\{]*\\{[^\\}]*border-radius:\\s*(?:10px|12px);[^\\}]*overflow:\\s*hidden;`));
    }

    // 3. Controls-wrapper & usage footer clear hairline top separator + backdrop-filter strictly on ::after
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.controls-wrapper,[\s\S]*?border-top:\s*1px solid rgba\(15,\s*23,\s*42,\s*0\.14\);/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.session-usage-footer,[\s\S]*?border-top:\s*1px solid rgba\(15,\s*23,\s*42,\s*0\.12\);/);
    expect(lightCss).not.toMatch(/\.controls-wrapper\s*\{[^}]*backdrop-filter:/);

    // 4. Visible light-mode resize handles & grip pills
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.sidebar-pinned-resize-handle,[\s\S]*?border-top:\s*1px solid rgba\(15,\s*23,\s*42,\s*0\.12\)/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.sidebar-pinned-resize-handle::before,[\s\S]*?background:\s*rgba\(15,\s*23,\s*42,\s*0\.36\)/);
    expect(lightCss).toContain('html[data-theme="light"] .sidebar-resize-handle::after');
    expect(lightCss).toContain('html[data-theme="light"] .fb-resize-handle::after');
    expect(lightCss).toContain('html[data-theme="light"] .subcard-resize-handle::after');
    expect(lightCss).toContain('html[data-theme="light"] .zoom-text-resize-handle.is-bottom::after');
    expect(lightCss).toContain('html[data-theme="light"] .mini-chat-resize-n::after');

    // 5. FileBrowser Files / Changes active tab & badge differentiation (IMG_2398)
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.fb-panel-tabs\s*\{[^}]*background:\s*#e9eff7/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.fb-panel-tab\.active\s*\{[^}]*border-bottom:\s*3px solid #0284c7/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.fb-panel-tab\.active\s+\.fb-panel-tab-badge\s*\{[^}]*background:\s*#0369a1;[^}]*color:\s*#ffffff;/);

    // 6. Subsession window & subcard colored accent borders in light mode (IMG_2399)
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.subsession-window,[\s\S]*?border-width:\s*2px;\s*border-color:\s*var\(--subsession-accent-color/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.subsession-window\s+\.subsession-header,[\s\S]*?color-mix\(in srgb,\s*var\(--subsession-accent-color/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.tab-bar:not\(\.is-workspace-aggregate\)\s+\.tab,[\s\S]*?padding:\s*18px 13px 4px;/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\.pro-unlocked\s+\.layout\s+\.tab-bar\.is-workspace-aggregate\s+\.tab[\s\S]*?padding:\s*0;/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\.pro-unlocked\s+\.layout\.layout-mobile\s+\.tab\.incognito\.active,[\s\S]*?border-style:\s*dashed;[\s\S]*?border-width:\s*1px;/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\.pro-unlocked\s+\.layout\.layout-mobile\s+\.tab\.brain\.incognito\.active\s*\{[\s\S]*?border-style:\s*dashed;[\s\S]*?border-width:\s*1px;/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.chat-user\.chat-user-cron-run,[\s\S]*?background:\s*transparent;\s*background-image:\s*none;/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.subcard,[\s\S]*?border-radius:\s*10px;\s*overflow:\s*visible;/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.subcard-header,[\s\S]*?border-radius:\s*9px 9px 0 0;[\s\S]*?box-shadow:\s*inset 0 3px 0 0 var\(--subsession-accent-color/);

    // 7. VoiceStreamingRobot Pro crown & non-Pro waves + login Pro crown contrast in light mode (IMG_2401)
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.voice-streaming-robot-cursor\.is-pro\s+\.voice-robot-crown path\s*\{[^}]*fill:\s*#fbbf24;[^}]*stroke:\s*#92400e;[^}]*stroke-width:\s*1\.05px;/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.voice-streaming-robot-cursor\.is-pro\s+\.voice-robot-crown rect\s*\{[^}]*fill:\s*#b45309;/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.voice-streaming-robot-cursor\.is-pro\s+\.voice-robot-wave-bar\s*\{[^}]*fill:\s*#b45309;/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.voice-streaming-robot-cursor\.is-pro\s+\.voice-streaming-robot-svg\s*>\s*rect\s*\{[^}]*stroke:\s*#b45309;/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.voice-streaming-robot-cursor:not\(\.is-pro\)\s+\.voice-robot-wave-bar\s*\{[^}]*fill:\s*#0284c7;/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.login-brand-pro-crown path\s*\{[^}]*stroke:\s*#92400e;/);
  });

  it('styles all Remote Desktop chrome, stage, file transfer, and workspace surfaces for Light Liquid Glass without dark-preservation traps', () => {
    const lightCss = readStylesheetWithImports(resolve(__dirname, '../src/styles-light.css'));

    expect(lightCss).toContain('--light-canvas: #f4f6f9;');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-floating-shell::before');
    expect(lightCss).toContain('html[data-theme="light"]:not(.native-ios-mac):not(.native-mac-desktop):not([data-native-platform="ios"]) .chat-titlebar::before,\nhtml[data-theme="light"]:not(.native-ios-mac):not(.native-mac-desktop):not([data-native-platform="ios"]) .floating-panel:not(.remote-desktop-floating-shell)::before,\nhtml[data-theme="light"]:not(.native-ios-mac):not(.native-mac-desktop):not([data-native-platform="ios"]) .remote-desktop-floating-shell::before');
    expect(lightCss).toContain('html[data-theme="light"][data-native-platform="ios"] .remote-desktop-floating-shell::before');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-floating-shell .floating-panel-safe-area');
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.remote-desktop-stage video,\s*html\[data-theme="light"\]\s+\.remote-desktop-wall-picture video[\s\S]*?background:\s*transparent;/);
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-stage-placeholder {\n  background-color: #eef3f9;');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-stage {');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-header,');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-toolbar button[aria-pressed="true"]');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-mode-switch button:last-child[aria-pressed="true"]');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-toolbar button:disabled,\nhtml[data-theme="light"] .remote-desktop-display-tabs button:disabled,\nhtml[data-theme="light"] .remote-desktop-resolution-menu button:disabled,\nhtml[data-theme="light"] .remote-desktop-quality-mode:disabled {\n  opacity: 1;');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-toolbar button:disabled:not([aria-pressed="true"]):not([aria-expanded="true"]):not([aria-selected="true"]):not(.has-active):not(.has-warning),');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-file-drawer button:where(:not([class*="fb-"]))');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-file-drawer.is-mobile .remote-desktop-mobile-action-btn:disabled');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-file-direction-actions button:disabled');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-resolution-menu small');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-resolution-menu button[aria-checked="true"]:disabled small');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-resolution-menu button:disabled:not([aria-checked="true"]) small');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-workspace-tabbar');
    expect(lightCss).toContain('html[data-theme="light"] .remote-desktop-wall-tile');
    expect(lightCss).toContain('html[data-theme="light"] .fb-macos-fda-prompt');

    // Old forced dark overrides must never return
    expect(lightCss).not.toContain('Remote Desktop Dark Stage & HUD Toolbar Preservation');
    expect(lightCss).not.toContain('background: #07101c !important;');
    expect(lightCss).not.toContain('background: rgba(15, 23, 42, 0.88) !important;');
  });

  it('gives .controls-task-pair-status-badge distinct semantic colors across all statuses, unknown fallback, and selected rows in dark and light themes', { timeout: 30000 }, async () => {
    const css = readStylesheetWithImports(resolve(__dirname, '../src/styles.css'));
    const lightCss = readStylesheetWithImports(resolve(__dirname, '../src/styles-light.css'));

    const allStatuses = Array.from(new Set<string>([
      ...TASK_PAIR_STATUSES,
      ...TASK_PAIR_WAIT_KINDS,
      TASK_PAIR_STATUS_FAILED,
      'waiting_for_dependencies',
    ]));

    for (const status of allStatuses) {
      expect(css).toContain(`.controls-task-pair-status-badge[data-task-pair-status="${status}"]`);
    }
    expect(lightCss).toContain('html[data-theme="light"] .controls-task-pair-status-badge');
    expect(lightCss).toContain('html[data-theme="light"] .controls-task-pair-status-badge[data-task-pair-status="waiting_dependencies"]');
    expect(lightCss).toContain('html[data-theme="light"] .controls-task-pair-status-badge[data-task-pair-status="waiting_for_dependencies"]');

    const browserType = (require('playwright') as typeof import('playwright')).chromium;
    if (!existsSync(browserType.executablePath())) {
      return;
    }

    const browser = await browserType.launch({ headless: true });
    try {
      const renderStatuses = [...allStatuses, 'unknown_custom_status'];
      const rowsHtml = renderStatuses
        .map((st, idx) => `<button type="button" class="controls-task-pair-option" aria-selected="${idx === 0 ? 'true' : 'false'}"><span class="controls-task-pair-status-badge" data-task-pair-status="${st}">${st}</span><span class="controls-task-pair-title">Task ${st}</span></button>`)
        .join('');
      const selectedPausedHtml = `<button type="button" class="controls-task-pair-option" aria-selected="true"><span class="controls-task-pair-status-badge" data-task-pair-status="paused" data-selected-check="paused">paused</span><span class="controls-task-pair-title">Paused Selected</span></button>`;

      for (const theme of ['dark', 'light'] as const) {
        const page = await browser.newPage({ viewport: { width: 420, height: 800 } });
        const themeAttr = theme === 'light' ? ' data-theme="light"' : '';
        await page.setContent(`<!doctype html><html${themeAttr}><head><style>${css}\n${lightCss}</style></head><body><div class="controls-task-pair-picker">${rowsHtml}${selectedPausedHtml}</div></body></html>`);

        const styles = await page.evaluate(() => {
          const parseRgba = (raw: string): [number, number, number, number] => {
            const m = raw.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
            if (!m) return [0, 0, 0, 1];
            return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
          };
          const relLum = (r: number, g: number, b: number) => {
            const ch = [r, g, b].map((v) => {
              const s = v / 255;
              return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
            });
            return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
          };
          const contrast = (fg: [number, number, number], bg: [number, number, number]) => {
            const l1 = relLum(...fg);
            const l2 = relLum(...bg);
            return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
          };

          const out: Record<string, { color: string; bg: string; border: string; lightContrast: number }> = {};
          for (const el of Array.from(document.querySelectorAll('.controls-task-pair-status-badge')) as HTMLElement[]) {
            const key = el.dataset.selectedCheck ? `selected:${el.dataset.selectedCheck}` : (el.dataset.taskPairStatus ?? '');
            const cs = getComputedStyle(el);
            const fg = parseRgba(cs.color);
            const bg = parseRgba(cs.backgroundColor);
            // Composite against light surface (#f8fafc) for light-mode AA check
            const effBg: [number, number, number] = [
              Math.round(bg[0] * bg[3] + 248 * (1 - bg[3])),
              Math.round(bg[1] * bg[3] + 250 * (1 - bg[3])),
              Math.round(bg[2] * bg[3] + 252 * (1 - bg[3])),
            ];
            out[key] = {
              color: cs.color,
              bg: cs.backgroundColor,
              border: cs.borderColor,
              lightContrast: contrast([fg[0], fg[1], fg[2]], effBg),
            };
          }
          return out;
        });

        // Distinct semantic colors across categories
        const distinctColors = new Set([
          styles.working!.color,
          styles.in_audit!.color,
          styles.awaiting_audit!.color,
          styles.rework!.color,
          styles.passed!.color,
          styles.paused!.color,
          styles.cancelled!.color,
        ]);
        expect(distinctColors.size, `[${theme}] expected >= 6 distinct semantic text colors`).toBeGreaterThanOrEqual(6);

        // Waiting variants share the neutral slate group and differ from working
        expect(styles.paused!.color).toBe(styles.queued!.color);
        expect(styles.waiting_dependencies!.color).toBe(styles.paused!.color);
        expect(styles.waiting_for_dependencies!.color).toBe(styles.paused!.color);
        expect(styles.paused!.color).not.toBe(styles.working!.color);
        expect(styles.resuming!.color).toBe(styles.working!.color);
        expect(styles.failed!.color).toBe(styles.cancelled!.color);

        // Unknown status falls back safely and selected row keeps badge styling intact
        expect(styles.unknown_custom_status!.color).toBeTruthy();
        expect(styles['selected:paused']!.color).toBe(styles.paused!.color);
        expect(styles['selected:paused']!.bg).toBe(styles.paused!.bg);

        if (theme === 'light') {
          for (const st of renderStatuses) {
            expect(styles[st]!.lightContrast, `light contrast for ${st}`).toBeGreaterThanOrEqual(4.5);
          }
        }

        await page.close();
      }
    } finally {
      await browser.close();
    }
  });

  it('disables ambient infinite animations on native iOS in both dark and light themes without altering browser animations', async () => {
    const lightCss = readStylesheetWithImports(resolve(__dirname, '../src/styles-light.css'));
    const remoteWallCss = readFileSync(resolve(__dirname, '../src/components/remote-desktop-workspace.css'), 'utf8');
    const iosBlockMatch = css.match(/\/\* Pause ambient\/decorative idle infinite animations on native iOS[\s\S]*?animation:\s*none\s*!important;/);
    expect(iosBlockMatch).toBeTruthy();

    const transientSpinnerAllowlist = new Set([
      '.spinner',
      '.daemon-upgrading-spinner',
      '.quick-sdk-refresh-btn.is-loading .quick-sdk-refresh-icon',
      '.voice-hold-starting-spinner',
      '.controls-composer-voice-holding .controls-input',
      '.btn-voice.btn-voice-inline-active::before',
      '.btn-voice-active',
      '.voice-active-service-dot',
      '.voice-model-loading-dot',
      '.voice-status-dot-active',
      '.voice-recognizing-dots i',
      '.voice-overlay-mic-active',
      '.session-file-drop-overlay',
      '.cloud-docs-fab-busy-dot',
      '.cloud-docs-mini-chat-status.busy .cloud-docs-mini-chat-status-dot',
      '.chat-tts-autoread-btn.is-speaking',
      '.chat-tool-state-dot',
      '.chat-local-image-preview-loading',
      '.repo-tab-live-dot',
      '.repo-status-dot.is-pulsing',
      'body .pinch-task-mode-indicator.is-armed .pinch-task-mode-indicator-dot',
      '.pinch-task-mode-indicator.is-armed .pinch-task-mode-indicator-dot',
      '.controlled-nodes-refresh-icon.is-spinning',
      '.chat-sync-btn.spinning',
      '.chat-user-status-pending',
      '.chat-refreshing-spinner',
      '.session-agent-refresh-btn.is-refreshing .session-agent-refresh-icon',
      '.fb-changes-refresh.is-refreshing .fb-changes-refresh-icon',
      '.fb-loading-spinner',
      '.fb-icon-spin',
      '.repo-refresh-btn.is-refreshing svg',
      '.repo-tab-spinner',
      '.repo-job-spinner',
      '.cron-execution-spinner',
      '.gt-brief-hud-spinner',
      // Active status icons (>=20fps)
      '.session-live-status-inline.running .session-live-status-emoji.gear',
      '.session-live-status-inline.thinking .session-live-status-emoji.thought',
      '.session-live-status-inline.tool .session-live-status-emoji.tool',
      '.session-live-status-inline.waiting .session-live-status-emoji.wait',
      '.session-live-status-inline.idle .session-live-status-emoji.sleep',
      // Active progress bars, running strips, status indicators, and audit/supervision marquee
      // (all refactored to pure GPU transform/opacity keyframes with containment isolation)
      '.controls-queued-pill::after',
      '.controls-queued-item-status-sending',
      '.shortcut-btn-auto-active::before',
      '.shortcut-btn-auto-active::after',
      '.shortcut-btn-auto-active .shortcut-btn-auto-dot',
      '.supervision-task-console-task.activity-running',
      '.supervision-task-console-task.activity-audit-running',
      '.supervision-task-console-task.activity-needs_input',
      '.supervision-heartbeat-badge.is-sending',
      '.chat-execution-status-chip.waiting .chat-execution-status-glyph',
      '.chat-supervision-heartbeat-glyph',
      '.chat-thinking-dots',
      '.chat-tool-activity.is-running::before',
      '.chat-tool-activity.is-running .chat-tool-activity-core',
      '.chat-tool-peek.is-running .chat-tool-peek-dot',
      '.chat-tool-peek-pending-bar::after',
      '.badge-connecting',
      '.connecting-dot',
      '.controlled-nodes-kicker-signal',
      '.server-icon-return-hint',
      '.server-return-hint:not(.mobile-server-menu-server)',
      '.mobile-server-menu-server.server-return-hint::before',
      '.mobile-server-btn.mobile-server-btn-return-hint',
      '.remote-desktop-connection-dots li.is-current .remote-desktop-connection-dot',
      '.remote-desktop-wall-state.is-connecting .remote-desktop-wall-status-dot',
      '.remote-desktop-wall-state.is-reconnecting .remote-desktop-wall-status-dot',
      '.discussions-progress-segment.is-active',
      '.discussions-progress-node.is-active',
      '.discussions-progress-node.is-active .discussions-progress-node-label',
      '.discussions-progress-node.is-active .discussions-progress-node-dot',
      '.ask-question-timeline-card-interactive::after',
      '.global-task-mode-entry-btn::after',
      'html.native-ios-mac .global-task-mode-entry-btn::after',
      '.task-pair-status-dot.is-running',
      '.shortcut-btn-stop-pending',
      '.layout .shortcut-btn-stop-pending',
      '.shortcut-btn-execution-clones.is-busy',
      '.composer-upload-transport-connecting .composer-upload-transport-signal',
      '.composer-upload-transport-falling_back .composer-upload-transport-signal',
      '.composer-upload-transport-recovering .composer-upload-transport-signal',
      '.quick-sdk-install-progress-bar.is-indeterminate',
      '.download-transfer-progress.indeterminate > span',
      '.pc-app-update-progress-fill.is-indeterminate',
      '.subcard-running-pulse::after',
      '.tab.busy::after',
      '.controls-wrapper-running .controls-wrapper-sweep::before',
      '.layout .controls-wrapper-running .controls-wrapper-sweep::before',
      '.layout .subcard-running-pulse::after',
      '.layout .tab.busy::after',
      'html.pro-unlocked .layout .subcard-running-pulse::after',
      'html.pro-unlocked .layout .tab.busy::after',
    ]);

    const briefHudCss = readFileSync(resolve(__dirname, '../src/components/global-task-mode-brief.css'), 'utf8');
    const iosCssCombined = `${css}\n${remoteWallCss}\n${briefHudCss}`;
    const collectInfiniteSelectors = (source: string): string[] => {
      const clean = source.replace(/\/\*[\s\S]*?\*\//g, '');
      const found: string[] = [];
      const matcher = /\binfinite\b/g;
      for (let match = matcher.exec(clean); match; match = matcher.exec(clean)) {
        // Walk backwards to find the `{` that opens this rule body, ignoring nested `@media` braces.
        let depth = 0;
        let openIdx = -1;
        for (let i = match.index; i >= 0; i -= 1) {
          const ch = clean[i];
          if (ch === '}') depth += 1;
          else if (ch === '{') {
            if (depth === 0) {
              openIdx = i;
              break;
            }
            depth -= 1;
          }
        }
        if (openIdx === -1) continue;
        let startIdx = Math.max(clean.lastIndexOf('}', openIdx), clean.lastIndexOf('{', openIdx - 1));
        const selPart = clean.slice(startIdx + 1, openIdx).trim();
        for (const s of selPart.split(',')) {
          const trimmed = s.replace(/\s+/g, ' ').trim();
          if (trimmed) found.push(trimmed);
        }
      }
      return found;
    };

    const infiniteSelectors = [
      ...collectInfiniteSelectors(css),
      ...collectInfiniteSelectors(remoteWallCss),
    ];
    expect(infiniteSelectors.length).toBeGreaterThan(50);
    const iosClean = iosCssCombined.replace(/\/\*[\s\S]*?\*\//g, '');
    const missingOverrides: string[] = [];
    for (const sel of infiniteSelectors) {
      if (transientSpinnerAllowlist.has(sel)) continue;
      const escaped = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`html\\[data-native-platform="ios"\\][^}]*${escaped}[^{]*\\{[^}]*animation:\\s*none`);
      // Also match multi-selector rule lists ending with the declaration
      const listRe = new RegExp(`html\\[data-native-platform="ios"\\][\\s\\S]*?${escaped}[\\s\\S]*?animation:\\s*none`);
      if (!re.test(iosClean) && !iosClean.includes(`html[data-native-platform="ios"] ${sel}`) && !listRe.test(iosClean)) {
        missingOverrides.push(sel);
      }
    }
    expect(missingOverrides).toEqual([]);

    // Every @keyframes referenced by any infinite animation (or animation-name) MUST be
    // pure GPU-composited (transform/opacity only) — never box-shadow, border-color, filter,
    // background-position, or layout properties that trigger full-DOM touch-rect scans.
    const compositedProps = new Set(['transform', 'opacity', '-webkit-transform', 'translate', 'scale', 'rotate']);
    const infiniteKeyframeNames = new Set<string>();
    for (const match of iosClean.matchAll(/\binfinite\b/g)) {
      const start = Math.max(iosClean.lastIndexOf('{', match.index), iosClean.lastIndexOf(';', match.index)) + 1;
      const end = iosClean.indexOf(';', match.index);
      const decl = iosClean.slice(start, end === -1 ? iosClean.length : end).trim();
      const nameMatch = decl.match(/animation(?:-name)?\s*:\s*([a-zA-Z0-9_-]+)/);
      if (nameMatch?.[1] && nameMatch[1] !== 'none') infiniteKeyframeNames.add(nameMatch[1]);
    }
    for (const match of iosClean.matchAll(/animation-name\s*:\s*([a-zA-Z0-9_-]+)/g)) {
      if (match[1] && match[1] !== 'none') infiniteKeyframeNames.add(match[1]);
    }
    const nonCompositedKeyframes: string[] = [];
    for (const match of iosClean.matchAll(/@keyframes\s+([a-zA-Z0-9_-]+)\s*\{/g)) {
      const name = match[1]!;
      if (!infiniteKeyframeNames.has(name)) continue;
      const open = match.index + match[0].length - 1;
      const close = findBalancedClosingBrace(iosClean, open);
      if (close === undefined) continue;
      const body = iosClean.slice(open + 1, close);
      const badProps = new Set<string>();
      for (const propMatch of body.matchAll(/(?:^|[;{\s])([a-zA-Z-]+)\s*:/g)) {
        const prop = propMatch[1]!.toLowerCase();
        if (!prop.startsWith('@') && prop !== 'from' && prop !== 'to' && !compositedProps.has(prop)) {
          badProps.add(prop);
        }
      }
      if (badProps.size > 0) nonCompositedKeyframes.push(`${name}: [${[...badProps].join(', ')}]`);
    }
    expect(nonCompositedKeyframes).toEqual([]);

    // Containment isolation for chat items and active status indicators / progress strips
    expect(iosClean).toMatch(/\.chat-virtual-item\s*\{[^}]*contain:\s*layout\s+style/);
    expect(iosClean).toMatch(/\.tab\.busy::after\s*\{[^}]*contain:\s*layout\s+style\s+paint/);
    expect(iosClean).toMatch(/\.subcard-running-pulse::after\s*\{[^}]*contain:\s*layout\s+style\s+paint/);
    expect(iosClean).toMatch(/\.pc-app-update-progress\s*\{[^}]*contain:\s*layout\s+style\s+paint/);
    expect(iosClean).toMatch(/\.task-pair-status-dot\.is-running\s*\{[^}]*contain:\s*layout\s+style/);
    expect(iosClean).toMatch(/\.ask-question-timeline-card-interactive::after\s*\{[^}]*contain:\s*layout\s+style/);
    expect(iosClean).toMatch(/\.global-task-mode-entry-btn::after[\s\S]*?\{[^}]*contain:\s*layout\s+style/);

    // Global window touchstart listener in mobile-navigation-gestures stays passive to avoid
    // forcing WebKit global non-passive touch-rect scanning on idle frames.
    const navGesturesSrc = readFileSync(resolve(__dirname, '../src/mobile-navigation-gestures.ts'), 'utf8');
    expect(navGesturesSrc).toMatch(/touchStartOpts:\s*AddEventListenerOptions\s*=\s*\{\s*passive:\s*true,\s*capture:\s*true\s*\}/);
    expect(navGesturesSrc).toContain("win.addEventListener('touchstart', handleTouchStart, touchStartOpts);");

    const browserType = (require('playwright') as typeof import('playwright')).chromium;
    if (!existsSync(browserType.executablePath())) {
      return;
    }

    const browser = await browserType.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 420, height: 800 } });
      const htmlBody = `
        <div class="layout">
          <div class="tab busy"></div>
          <div class="controls-wrapper controls-wrapper-running">
            <div class="controls-wrapper-sweep" aria-hidden="true"></div>
            <div class="controls-composer-voice-ready"></div>
            <div class="controls-composer-voice-holding"><textarea class="controls-input"></textarea></div>
            <button type="button" class="controls-queued-pill">2 queued</button>
            <button class="btn-voice btn-voice-inline-active"></button>
            <button class="btn-voice-active"></button>
            <button class="shortcut-btn shortcut-btn-auto shortcut-btn-auto-supervised shortcut-btn-auto-active"><span class="shortcut-btn-auto-dot"></span><span class="shortcut-btn-auto-label">Auto</span></button>
          </div>
          <div class="subcard subcard-running-pulse"></div>
          <button id="tm-normal" class="global-task-mode-entry-btn"></button>
          <button id="tm-attention" class="global-task-mode-entry-btn is-attention"></button>
          <div class="discussions-pulse"></div>
          <div class="discussions-progress-segment is-active"></div>
          <div class="discussions-progress-node is-active"><span class="discussions-progress-node-dot"></span><span class="discussions-progress-node-label">Node</span></div>
          <div class="cloud-docs-fab busy"><span class="cloud-docs-fab-aura"></span><span class="cloud-docs-fab-busy-dot"></span></div>
          <span class="cloud-docs-mini-chat-status busy"><span class="cloud-docs-mini-chat-status-dot"></span></span>
          <button class="desktop-cloud-docs-btn"></button>
          <div class="voice-status-dot voice-status-dot-active"></div>
          <span class="voice-active-service-dot"></span>
          <span class="voice-model-loading-dot"></span>
          <span class="voice-recognizing-dots"><i></i></span>
          <button class="voice-overlay-mic-active"></button>
          <button class="chat-tts-autoread-btn is-speaking"></button>
          <span class="chat-tool-state-dot"></span>
          <span class="chat-local-image-preview-loading"></span>
          <span class="repo-tab-live-dot"></span>
          <span class="repo-status-dot is-pulsing"></span>
          <div class="pinch-task-mode-indicator is-armed"><span class="pinch-task-mode-indicator-dot"></span></div>
          <div class="ask-question-timeline-card-interactive"></div>
          <div class="chat-tool-activity is-running"><span class="chat-tool-activity-core"></span></div>
          <div class="remote-desktop-wall-state is-connecting"><span class="remote-desktop-wall-status-dot"></span></div>
          <ol class="remote-desktop-connection-dots"><li class="is-current"><span class="remote-desktop-connection-dot"></span></li></ol>
          <div class="pc-app-update-progress"><div class="pc-app-update-progress-fill is-indeterminate"></div></div>
          <div class="spinner"></div>
          <div class="session-usage-footer">
            <div class="session-usage-stats">
              <span class="session-live-status-inline running">
                <img class="session-live-status-emoji robot session-live-status-robot-avatar" />
                <span class="session-live-status-emoji gear">⚙️</span>
              </span>
              <span class="session-live-status-inline thinking"><span class="session-live-status-emoji thought">💭</span></span>
              <span class="session-live-status-inline tool"><span class="session-live-status-emoji tool">🔍</span></span>
              <span class="session-live-status-inline waiting"><span class="session-live-status-emoji wait">⏳</span></span>
              <span class="session-live-status-inline idle"><span class="session-live-status-emoji sleep">💤</span></span>
            </div>
          </div>
        </div>
      `;

      const sampleAnimations = async () => page.evaluate(() => {
        const anim = (selector: string, pseudo?: string) => {
          const el = document.querySelector(selector);
          return el ? getComputedStyle(el, pseudo).animationName : null;
        };
        const styleOf = (selector: string) => {
          const el = document.querySelector(selector);
          if (!el) return null;
          const cs = getComputedStyle(el);
          return {
            animationName: cs.animationName,
            animationTimingFunction: cs.animationTimingFunction,
            filter: cs.filter,
            overflow: cs.overflow,
            paddingTop: cs.paddingTop,
            paddingLeft: cs.paddingLeft,
            lineHeight: cs.lineHeight,
            transform: cs.transform,
          };
        };
        return {
          voiceReadyAfter: anim('.controls-composer-voice-ready', '::after'),
          taskModeNormal: anim('#tm-normal', '::after'),
          taskModeAttention: anim('#tm-attention', '::after'),
          discussionsPulse: anim('.discussions-pulse'),
          discussionsSegment: anim('.discussions-progress-segment.is-active'),
          discussionsNode: anim('.discussions-progress-node.is-active'),
          discussionsNodeDot: anim('.discussions-progress-node.is-active .discussions-progress-node-dot'),
          discussionsNodeLabel: anim('.discussions-progress-node.is-active .discussions-progress-node-label'),
          cloudDocsAura: anim('.cloud-docs-fab-aura'),
          cloudDocsDesktopBefore: anim('.desktop-cloud-docs-btn', '::before'),
          cloudDocsBusyDot: anim('.cloud-docs-fab-busy-dot'),
          cloudDocsMiniChatBusyDot: anim('.cloud-docs-mini-chat-status.busy .cloud-docs-mini-chat-status-dot'),
          voiceHoldingInput: anim('.controls-composer-voice-holding .controls-input'),
          voiceInlineActiveBefore: anim('.btn-voice.btn-voice-inline-active', '::before'),
          voiceBtnActive: anim('.btn-voice-active'),
          voiceActiveServiceDot: anim('.voice-active-service-dot'),
          voiceModelLoadingDot: anim('.voice-model-loading-dot'),
          voiceStatusDotActive: anim('.voice-status-dot-active'),
          voiceRecognizingDot: anim('.voice-recognizing-dots i'),
          voiceOverlayMicActive: anim('.voice-overlay-mic-active'),
          ttsSpeaking: anim('.chat-tts-autoread-btn.is-speaking'),
          chatToolStateDot: anim('.chat-tool-state-dot'),
          chatImagePreviewLoading: anim('.chat-local-image-preview-loading'),
          repoTabLiveDot: anim('.repo-tab-live-dot'),
          repoStatusDotPulsing: anim('.repo-status-dot.is-pulsing'),
          pinchArmedDot: anim('.pinch-task-mode-indicator.is-armed .pinch-task-mode-indicator-dot'),
          askQuestionCardAfter: anim('.ask-question-timeline-card-interactive', '::after'),
          pcAppUpdateIndeterminate: anim('.pc-app-update-progress-fill.is-indeterminate'),
          queuedPillAfter: anim('.controls-queued-pill', '::after'),
          remoteConnectionDot: anim('.remote-desktop-connection-dots li.is-current .remote-desktop-connection-dot'),
          remoteWallDot: anim('.remote-desktop-wall-status-dot'),
          spinner: anim('.spinner'),
          autoOrbitBefore: anim('.shortcut-btn-auto-active', '::before'),
          autoScanAfter: anim('.shortcut-btn-auto-active', '::after'),
          autoDot: anim('.shortcut-btn-auto-active .shortcut-btn-auto-dot'),
          controlsRunningBefore: anim('.controls-wrapper-running .controls-wrapper-sweep', '::before'),
          tabBusyAfter: anim('.tab.busy', '::after'),
          subcardRunningAfter: anim('.subcard-running-pulse', '::after'),
          toolActivityBefore: anim('.chat-tool-activity.is-running', '::before'),
          toolActivityCore: anim('.chat-tool-activity.is-running .chat-tool-activity-core'),
          liveGear: styleOf('.session-live-status-inline.running .session-live-status-emoji.gear'),
          liveThought: styleOf('.session-live-status-inline.thinking .session-live-status-emoji.thought'),
          liveTool: styleOf('.session-live-status-inline.tool .session-live-status-emoji.tool'),
          liveWait: styleOf('.session-live-status-inline.waiting .session-live-status-emoji.wait'),
          liveSleep: styleOf('.session-live-status-inline.idle .session-live-status-emoji.sleep'),
          liveRobot: styleOf('.session-live-status-emoji.robot.session-live-status-robot-avatar'),
          liveInline: styleOf('.session-live-status-inline.running'),
        };
      });

      // Desktop/web browser (no data-native-platform="ios") preserves animations
      await page.setContent(`<!doctype html><html><head><style>${css}\n${lightCss}\n${remoteWallCss}</style></head><body>${htmlBody}</body></html>`);
      const browserAnim = await sampleAnimations();
      expect(browserAnim.voiceReadyAfter).not.toBe('none');
      expect(browserAnim.controlsRunningBefore).not.toBe('none');
      expect(browserAnim.tabBusyAfter).not.toBe('none');
      expect(browserAnim.subcardRunningAfter).not.toBe('none');
      expect(browserAnim.taskModeNormal).not.toBe('none');
      expect(browserAnim.taskModeAttention).not.toBe('none');
      expect(browserAnim.queuedPillAfter).not.toBe('none');
      expect(browserAnim.remoteConnectionDot).not.toBe('none');
      expect(browserAnim.remoteWallDot).not.toBe('none');
      expect(browserAnim.voiceStatusDotActive).not.toBe('none');
      expect(browserAnim.voiceModelLoadingDot).not.toBe('none');
      expect(browserAnim.cloudDocsBusyDot).not.toBe('none');
      expect(browserAnim.ttsSpeaking).not.toBe('none');

      // Native iOS dark & light (including pro-unlocked): purely decorative ambient idle animations
      // stay stopped, while all meaningful status indicators stay smoothly animated on GPU layers
      for (const attrs of [
        'data-native-platform="ios"',
        'data-native-platform="ios" class="pro-unlocked"',
        'data-native-platform="ios" data-theme="light"',
        'data-native-platform="ios" data-theme="light" class="pro-unlocked"',
      ]) {
        await page.setContent(`<!doctype html><html ${attrs}><head><style>${css}\n${lightCss}\n${remoteWallCss}</style></head><body>${htmlBody}</body></html>`);
        const iosAnim = await sampleAnimations();
        const ambientKeys = [
          'voiceReadyAfter',
          'discussionsPulse',
          'cloudDocsAura',
          'cloudDocsDesktopBefore',
        ] as const;
        for (const key of ambientKeys) {
          expect(iosAnim[key], `[${attrs}] ambient animation "${key}" should be disabled`).toBe('none');
        }
        const activeKeys = [
          'spinner',
          'autoOrbitBefore',
          'autoScanAfter',
          'autoDot',
          'controlsRunningBefore',
          'tabBusyAfter',
          'subcardRunningAfter',
          'toolActivityBefore',
          'toolActivityCore',
          'taskModeNormal',
          'taskModeAttention',
          'discussionsSegment',
          'discussionsNode',
          'discussionsNodeDot',
          'discussionsNodeLabel',
          'cloudDocsBusyDot',
          'cloudDocsMiniChatBusyDot',
          'voiceHoldingInput',
          'voiceInlineActiveBefore',
          'voiceBtnActive',
          'voiceActiveServiceDot',
          'voiceModelLoadingDot',
          'voiceStatusDotActive',
          'voiceRecognizingDot',
          'voiceOverlayMicActive',
          'ttsSpeaking',
          'chatToolStateDot',
          'chatImagePreviewLoading',
          'repoTabLiveDot',
          'repoStatusDotPulsing',
          'pinchArmedDot',
          'askQuestionCardAfter',
          'pcAppUpdateIndeterminate',
          'queuedPillAfter',
          'remoteConnectionDot',
          'remoteWallDot',
        ] as const;
        for (const key of activeKeys) {
          expect(iosAnim[key], `[${attrs}] active indicator "${key}" should remain animated`).not.toBe('none');
        }
        for (const statusKey of ['liveGear', 'liveThought', 'liveTool', 'liveWait', 'liveSleep'] as const) {
          const st = iosAnim[statusKey]!;
          expect(st.animationName, `[${attrs}] ${statusKey} keeps smooth animation`).not.toBe('none');
          expect(st.animationTimingFunction, `[${attrs}] ${statusKey} must not step-throttle`).not.toContain('steps(');
          expect(st.filter, `[${attrs}] ${statusKey} avoids tight filter clipping`).toBe('none');
          expect(st.overflow, `[${attrs}] ${statusKey} allows unclipped motion`).toBe('visible');
        }
        expect(iosAnim.liveGear!.paddingLeft).toBe('2px');
        expect(iosAnim.liveTool!.paddingLeft).toBe('2px');
        expect(iosAnim.liveInline!.overflow).toBe('visible');
        expect(iosAnim.liveRobot!.transform).not.toContain('1.125');
      }

      // Reduced motion: restored status pulses MUST stop cleanly on native iOS
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.setContent(`<!doctype html><html data-native-platform="ios"><head><style>${css}\n${lightCss}\n${remoteWallCss}</style></head><body>${htmlBody}</body></html>`);
      const reducedAnim = await sampleAnimations();
      for (const key of [
        'discussionsSegment',
        'discussionsNode',
        'discussionsNodeDot',
        'discussionsNodeLabel',
        'queuedPillAfter',
        'remoteConnectionDot',
        'remoteWallDot',
        'voiceActiveServiceDot',
        'voiceModelLoadingDot',
        'voiceStatusDotActive',
        'voiceRecognizingDot',
        'voiceOverlayMicActive',
        'voiceHoldingInput',
        'voiceInlineActiveBefore',
        'voiceBtnActive',
        'cloudDocsBusyDot',
        'cloudDocsMiniChatBusyDot',
        'ttsSpeaking',
        'chatToolStateDot',
        'chatImagePreviewLoading',
        'repoTabLiveDot',
        'repoStatusDotPulsing',
        'pinchArmedDot',
        'askQuestionCardAfter',
        'taskModeNormal',
        'taskModeAttention',
        'pcAppUpdateIndeterminate',
      ] as const) {
        expect(reducedAnim[key], `[reduced-motion] "${key}" must be stopped`).toBe('none');
      }

      await page.close();
    } finally {
      await browser.close();
    }
  });

  it('enhances active session tab highlight contrast across dark, brain, Pro, incognito, and light themes without altering --nd-pill-selected', () => {
    const darkCss = readStylesheetWithImports(resolve(__dirname, '../src/styles.css'))
      .replace(/\/\*[\s\S]*?\*\//g, '');
    const lightCss = readStylesheetWithImports(resolve(__dirname, '../src/styles-light.css'))
      .replace(/\/\*[\s\S]*?\*\//g, '');

    // Shared pill variable stays unchanged for unrelated components
    expect(darkCss).toContain('--nd-pill-selected: linear-gradient(160deg, #4a4e55, #343940);');

    // Dark regular & brain active tabs have distinct tinted backgrounds, strong borders, bottom accent bar, and pinned/alert vars
    expect(darkCss).toMatch(/\.layout\s+\.tab\.active,\s*\.layout\.layout-mobile\s+\.tab\.active\s*\{[^}]*rgba\(14,\s*165,\s*233,\s*0\.34\)[^}]*--tab-active-crown:[^}]*var\(--tab-pinned-edge,[^}]*--tab-active-inner:/);
    expect(darkCss).toMatch(/\.layout\s+\.tab\.active::before,\s*\.layout\.layout-mobile\s+\.tab\.active::before\s*\{[^}]*display:\s*block;[^}]*bottom:\s*0;[^}]*height:\s*2px;/);
    expect(darkCss).toMatch(/\.layout\s+\.tab\.active:not\(\.incognito\),\s*\.layout\.layout-mobile\s+\.tab\.active:not\(\.incognito\)\s*\{[^}]*border:\s*1px solid rgba\(56,\s*189,\s*248,\s*0\.88\);/);

    expect(darkCss).toMatch(/\.layout\s+\.tab\.brain\.active,\s*\.layout\.layout-mobile\s+\.tab\.brain\.active\s*\{[^}]*rgba\(167,\s*139,\s*250,\s*0\.36\)[^}]*--tab-active-crown:[^}]*var\(--tab-pinned-edge,[^}]*--tab-active-inner:/);
    expect(darkCss).toMatch(/\.layout\s+\.tab\.brain\.active::before,\s*\.layout\.layout-mobile\s+\.tab\.brain\.active::before\s*\{[^}]*display:\s*block;[^}]*bottom:\s*0;[^}]*height:\s*2px;/);
    expect(darkCss).toMatch(/\.layout\s+\.tab\.brain\.active:not\(\.incognito\),\s*\.layout\.layout-mobile\s+\.tab\.brain\.active:not\(\.incognito\)\s*\{[^}]*border:\s*1px solid rgba\(192,\s*132,\s*252,\s*0\.90\);/);

    // Dark incognito active keeps dashed border semantics
    expect(darkCss).toMatch(/\.layout\s+\.tab\.incognito\.active,\s*\.layout\.layout-mobile\s+\.tab\.incognito\.active\s*\{[^}]*border-style:\s*dashed;[^}]*border-width:\s*1px;/);

    // Dark .session-tab-seq distinguishes active regular vs active brain vs Pro
    expect(darkCss).toMatch(/\.layout\s+\.tab\.active\s+\.session-tab-seq\s*\{[^}]*background:\s*rgba\(8,\s*51,\s*68,\s*0\.96\);[^}]*border-color:\s*rgba\(103,\s*232,\s*249,\s*0\.92\);/);
    expect(darkCss).toMatch(/\.layout\s+\.tab\.brain\.active\s+\.session-tab-seq\s*\{[^}]*background:\s*rgba\(59,\s*7,\s*100,\s*0\.94\);[^}]*border-color:\s*rgba\(216,\s*180,\s*254,\s*0\.92\);/);

    // Dark Pro active tab uses gold tint + bottom accent bar + dashed incognito preservation
    expect(darkCss).toMatch(/html\.pro-unlocked\s+\.layout\s+\.tab\.active,\s*html\.pro-unlocked\s+\.layout\.layout-mobile\s+\.tab\.active\s*\{[^}]*rgba\(245,\s*196,\s*81,\s*0\.28\)[^}]*border-color:\s*var\(--pro-gold-border-strong\)/);
    expect(darkCss).toMatch(/html\.pro-unlocked\s+\.layout\s+\.tab\.active::before,\s*html\.pro-unlocked\s+\.layout\.layout-mobile\s+\.tab\.active::before\s*\{[^}]*rgba\(251,\s*191,\s*36,\s*0\.96\)/);
    expect(darkCss).toMatch(/html\.pro-unlocked\s+\.layout\s+\.tab\.active\s+\.session-tab-seq\s*\{[^}]*background:\s*rgba\(68,\s*46,\s*14,\s*0\.96\);/);
    expect(darkCss).toMatch(/html\.pro-unlocked\s+\.layout\s+\.tab\.brain\.active,\s*html\.pro-unlocked\s+\.layout\.layout-mobile\s+\.tab\.brain\.active\s*\{[^}]*rgba\(167,\s*139,\s*250,\s*0\.36\)[^}]*border-color:\s*var\(--pro-gold-border-strong\)/);
    expect(darkCss).toMatch(/html\.pro-unlocked\s+\.layout\s+\.tab\.incognito\.active,\s*html\.pro-unlocked\s+\.layout\.layout-mobile\s+\.tab\.incognito\.active\s*\{[^}]*border-style:\s*dashed;[^}]*border-color:\s*var\(--pro-gold-border-strong\);/);

    // Light active tabs add crisp bottom accent line (inset 0 -2.5px 0) and stronger borders without top-bar regressions
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.tab\.active,[\s\S]*?border:\s*1px solid rgba\(2,\s*132,\s*199,\s*0\.88\);[\s\S]*?color:\s*#082f49;[\s\S]*?inset 0 -2\.5px 0 #0284c7/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.tab\.brain\.active,[\s\S]*?border:\s*1px solid rgba\(2,\s*132,\s*199,\s*0\.90\);[\s\S]*?color:\s*#082f49;[\s\S]*?inset 0 -2\.5px 0 #0284c7/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\.pro-unlocked\s+\.layout\s+\.tab\.active:not\(\.brain\):not\(\.incognito\),[\s\S]*?inset 0 -2\.5px 0 #b45309/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\.pro-unlocked\s+\.layout\s+\.tab\.active:not\(\.brain\)\s+\.session-tab-seq\s*\{[^}]*background:\s*#b45309;/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.tab\.incognito\.active,[\s\S]*?border-style:\s*dashed;[\s\S]*?inset 0 -2\.5px 0 #6d28d9/);
  });

  it('positions all inline pickers above the fullscreen expanded mobile composer within visual viewport bounds', () => {
    const css = readStylesheetWithImports(resolve(__dirname, '../src/styles.css'));
    const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const mobileBlocks = extractBalancedAtRuleBlocks(cssWithoutComments, /@media\s*\(max-width:\s*640px\)/).join('\n');
    const rule = mobileBlocks.match(/\.controls-wrapper-mobile-expanded\s+\.controls\s+:is\(\s*([\s\S]*?)\)\s*\{([^}]*)\}/);
    expect(rule).not.toBeNull();
    const selectors = rule![1];
    const body = rule![2];
    for (const cls of [
      '.at-picker',
      '.controls-slash-picker',
      '.controls-alias-picker',
      '.controls-machine-picker',
      '.controls-server-picker',
      '.controls-task-pair-picker',
      '.controls-cloud-doc-picker',
    ]) {
      expect(selectors).toContain(cls);
    }
    expect(body).toMatch(/position:\s*fixed\s*!important/);
    expect(body).toMatch(/top:\s*calc\(var\(--vvh,\s*var\(--imcodes-ui-dvh\)\)\s*-\s*54px\)\s*!important/);
    expect(body).toMatch(/transform:\s*translateY\(-100%\)\s*!important/);
    expect(body).toMatch(/max-height:\s*min\(360px,[^;]*var\(--vvh,\s*var\(--imcodes-ui-dvh\)\)[^;]*var\(--sat,\s*0px\)[^;]*\)\s*!important/);
    expect(body).toMatch(/overflow-y:\s*auto\s*!important/);
    expect(body).toMatch(/z-index:\s*calc\(var\(--mobile-fullscreen-window-z\)\s*\+\s*10\)\s*!important/);
  });

  it('anchors .deliverables-panel below .chat-titlebar and portals 720px-capped full-height panel on desktop', () => {
    const css = readStylesheetWithImports(resolve(__dirname, '../src/styles.css')).replace(/\/\*[\s\S]*?\*\//g, '');
    const lightCss = readStylesheetWithImports(resolve(__dirname, '../src/styles-light.css')).replace(/\/\*[\s\S]*?\*\//g, '');

    const barRule = css.match(/\.deliverables-bar\s*\{([^}]*)\}/);
    expect(barRule).not.toBeNull();
    expect(barRule![1]).not.toMatch(/position\s*:\s*relative/);

    const triggerRule = css.match(/\.deliverables-trigger\s*\{([^}]*)\}/);
    expect(triggerRule).not.toBeNull();
    expect(triggerRule![1]).toMatch(/position\s*:\s*relative/);
    expect(triggerRule![1]).toMatch(/overflow\s*:\s*visible/);

    const panelRule = css.match(/\.deliverables-panel\s*\{([^}]*)\}/);
    expect(panelRule).not.toBeNull();
    expect(panelRule![1]).toMatch(/position\s*:\s*absolute/);
    expect(panelRule![1]).toMatch(/top\s*:\s*calc\(100%\s*\+\s*4px\)/);
    expect(panelRule![1]).toMatch(/left\s*:\s*8px/);
    expect(panelRule![1]).toMatch(/right\s*:\s*8px/);
    expect(panelRule![1]).toMatch(/max-width\s*:\s*min\(720px,\s*calc\(100%\s*-\s*16px\)\)/);
    expect(panelRule![1]).not.toMatch(/560px/);
    expect(panelRule![1]).toMatch(/--deliverables-panel-max-h/);

    // Desktop portaled panel uses fixed positioning below titlebar with 720px cap and sits below modal/overlay layers
    const portalRule = css.match(/\.deliverables-panel\.is-desktop-portal\s*\{([^}]*)\}/);
    expect(portalRule).not.toBeNull();
    expect(portalRule![1]).toMatch(/position\s*:\s*fixed/);
    expect(portalRule![1]).toMatch(/right\s*:\s*auto/);
    expect(portalRule![1]).toMatch(/max-width\s*:\s*720px/);
    expect(portalRule![1]).toMatch(/box-sizing\s*:\s*border-box/);
    const portalZ = Number(portalRule![1].match(/z-index\s*:\s*(\d+)/)?.[1]);
    expect(portalZ).toBe(250);
    expect(portalZ).toBeLessThan(300);
    expect(portalZ).toBeLessThan(1000);
    expect(portalZ).toBeLessThan(9999);
    expect(css).toMatch(/\.deliverables-panel\.is-desktop-portal\s+\.deliverables-item-chip\s*\{[^}]*max-width:\s*320px/);

    const mobileBlocks = extractBalancedAtRuleBlocks(css, /@media\s*\(max-width:\s*640px\)/).join('\n');
    const mobilePanelRule = mobileBlocks.match(/\.deliverables-panel\s*\{([^}]*)\}/);
    expect(mobilePanelRule).not.toBeNull();
    expect(mobilePanelRule![1]).toMatch(/position\s*:\s*absolute/);
    expect(mobilePanelRule![1]).toMatch(/top\s*:\s*calc\(100%\s*\+\s*4px\)/);
    expect(mobilePanelRule![1]).not.toMatch(/position\s*:\s*fixed/);
    expect(mobilePanelRule![1]).not.toMatch(/top\s*:\s*52px/);
    expect(mobilePanelRule![1]).toMatch(/--deliverables-panel-max-h/);

    // Light mode must not override .deliverables-panel positioning back to fixed/top
    const lightPanelRule = lightCss.match(/html\[data-theme="light"\]\s+\.deliverables-panel\s*\{([^}]*)\}/);
    expect(lightPanelRule).not.toBeNull();
    expect(lightPanelRule![1]).not.toMatch(/position\s*:/);
    expect(lightPanelRule![1]).not.toMatch(/top\s*:/);

    // Header, tabs, filters, and pagination must not squash under tight heights
    for (const cls of [
      '\\.deliverables-panel-head',
      '\\.deliverables-tabs-row',
      '\\.deliverables-filters',
      '\\.deliverables-pagination',
    ]) {
      const m = css.match(new RegExp(`(?:^|\\n)${cls}\\s*\\{([^}]*)\\}`));
      expect(m, cls).not.toBeNull();
      expect(m![1], cls).toMatch(/flex-shrink\s*:\s*0/);
    }

    // Compact mode (keyboard / short viewports) keeps single-row tabs & pagination and scrolls middle body
    expect(css).toMatch(/\.deliverables-scroll-body\s*\{[^}]*flex:\s*1\s+1\s+auto;[^}]*min-height:\s*0;/);
    expect(css).toMatch(/\.deliverables-panel\.is-compact\s+\.deliverables-scroll-body\s*\{[^}]*overflow-y:\s*auto;/);
    expect(css).toMatch(/\.deliverables-panel\.is-compact\s+\.deliverables-tabs-row\s*\{[^}]*flex-wrap:\s*nowrap;/);
    expect(css).toMatch(/\.deliverables-panel\.is-compact\s+\.deliverables-pagination\s*\{[^}]*flex-wrap:\s*nowrap;/);

    // Inline capsule quote button stays compact & themed in both dark and light modes
    expect(css).toMatch(/\.deliverable-capsule-quote-btn,\s*\.deliverable-capsule-preview-btn\s*\{[^}]*flex:\s*0\s+0\s+auto;/);
    expect(lightCss).toMatch(/html\[data-theme="light"\]\s+\.deliverable-capsule-quote-btn,/);
  });

  it('isolates GPU layers on shortcut-btn-auto-active, pauses hidden off-screen mobile sidebar animations, and bounds chat-tool-activity-last-name width without disabling visible animations', () => {
    expect(cssWithoutComments).toMatch(/\.shortcut-btn-auto\s*\{[^}]*contain:\s*layout\s+style\s+paint/);
    expect(cssWithoutComments).toMatch(/\.shortcut-btn-auto-active::before\s*\{[^}]*will-change:\s*transform;[^}]*contain:\s*strict/);
    expect(cssWithoutComments).toMatch(/\.shortcut-btn-auto-active::after\s*\{[^}]*will-change:\s*opacity;[^}]*contain:\s*strict/);
    expect(cssWithoutComments).toMatch(/\.shortcut-btn-auto-active\s+\.shortcut-btn-auto-dot\s*\{[^}]*will-change:\s*transform,\s*opacity;[^}]*contain:\s*layout\s+style\s+paint/);
    expect(cssWithoutComments).toMatch(/\.mobile-sidebar-overlay:not\(\.open\)\s+\.mobile-sidebar-panel\s+\*\s*\{\s*animation-play-state:\s*paused;\s*\}/);
    expect(cssWithoutComments).toMatch(/\.chat-tool-activity-last-name\s*\{[^}]*flex:\s*0\s+1\s+auto;[^}]*min-width:\s*0;[^}]*max-width:\s*100%;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis/);
  });

  it('isolates daemon-local-clock, hides closed mobile-sidebar-overlay visibility, and eliminates overlap layers without losing visible animations', () => {
    // 1. DaemonLocalClock isolated to its own layer with contain: strict without invisible filter: blur
    const clockRule = cssWithoutComments.match(/\.daemon-local-clock\s*\{[^}]*\}/)?.[0] ?? '';
    expect(clockRule).toMatch(/contain:\s*strict/);
    expect(clockRule).toMatch(/font-variant-numeric:\s*tabular-nums/);
    expect(clockRule).toMatch(/width:\s*\d+(?:\.\d+)?em/);
    expect(clockRule).toMatch(/height:\s*\d+(?:\.\d+)?em/);
    expect(clockRule).toMatch(/transform:\s*translateZ\(0\)/);
    const clockDigitRule = cssWithoutComments.match(/\.daemon-local-clock-digit\s*\{[^}]*\}/)?.[0] ?? '';
    expect(clockDigitRule).toMatch(/animation:\s*daemon-clock-tick\s+0\.28s/);
    expect(clockDigitRule).not.toMatch(/animation:\s*none|steps\(/);
    const clockKeyframe = cssWithoutComments.match(/@keyframes\s+daemon-clock-tick\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(clockKeyframe).toContain('opacity');
    expect(clockKeyframe).toContain('transform');
    expect(clockKeyframe).not.toMatch(/filter:\s*blur/);

    // 2. Closed mobile-sidebar-overlay hides visibility after the 0.25s close transition
    const sidebarOverlayRule = cssWithoutComments.match(/\.mobile-sidebar-overlay\s*\{[^}]*\}/)?.[0] ?? '';
    expect(sidebarOverlayRule).toMatch(/visibility:\s*hidden/);
    expect(sidebarOverlayRule).toMatch(/transition:\s*background\s+0\.25s\s+ease,\s*visibility\s+0s\s+linear\s+0\.25s/);
    const sidebarOverlayOpenRule = cssWithoutComments.match(/\.mobile-sidebar-overlay\.open\s*\{[^}]*\}/)?.[0] ?? '';
    expect(sidebarOverlayOpenRule).toMatch(/visibility:\s*visible/);
    expect(sidebarOverlayOpenRule).toMatch(/transition:\s*background\s+0\.25s\s+ease,\s*visibility\s+0s/);

    // 3. chat-tool-activity, controls-wrapper / scan-sweep, and tab-wrap isolation (zero badge/menu clipping)
    const toolActivityRule = cssWithoutComments.match(/\.chat-tool-activity\s*\{[^}]*\}/)?.[0] ?? '';
    expect(toolActivityRule).toMatch(/isolation:\s*isolate/);
    expect(toolActivityRule).toMatch(/contain:\s*layout\s+style\s+paint/);
    const toolActivityRunningBefore = cssWithoutComments.match(/\.chat-tool-activity\.is-running::before\s*\{[^}]*\}/)?.[0] ?? '';
    expect(toolActivityRunningBefore).toMatch(/will-change:\s*transform/);
    expect(toolActivityRunningBefore).toMatch(/contain:\s*strict/);
    expect(toolActivityRunningBefore).toMatch(/animation:\s*chat-tool-activity-scan/);
    const toolActivityRunningCore = cssWithoutComments.match(/\.chat-tool-activity\.is-running\s+\.chat-tool-activity-core\s*\{[^}]*\}/)?.[0] ?? '';
    expect(toolActivityRunningCore).toMatch(/will-change:\s*opacity/);
    expect(toolActivityRunningCore).toMatch(/contain:\s*strict/);
    expect(toolActivityRunningCore).toMatch(/animation:\s*chat-tool-activity-core/);

    const controlsWrapperPosRule = cssWithoutComments.match(/\.controls-wrapper\s*\{[^}]*position:\s*relative[^}]*\}/)?.[0] ?? '';
    expect(controlsWrapperPosRule).toMatch(/isolation:\s*isolate/);
    // Keep overflow-x unclipped so inline popups inside narrow floating sub-session windows are never cropped.
    expect(controlsWrapperPosRule).not.toMatch(/overflow-x:\s*clip|overflow:\s*hidden|contain:\s*paint/);
    const controlsWrapperSweep = cssWithoutComments.match(/\.controls-wrapper-sweep\s*\{[^}]*\}/)?.[0] ?? '';
    expect(controlsWrapperSweep).toMatch(/top:\s*0;/);
    expect(controlsWrapperSweep).toMatch(/height:\s*2px;/);
    expect(controlsWrapperSweep).toMatch(/overflow:\s*hidden;/);
    expect(controlsWrapperSweep).toMatch(/contain:\s*strict;/);
    const controlsWrapperSweepBefore = cssWithoutComments.match(/\.controls-wrapper-sweep::before\s*\{[^}]*\}/)?.[0] ?? '';
    expect(controlsWrapperSweepBefore).toMatch(/top:\s*0;/);
    expect(controlsWrapperSweepBefore).not.toMatch(/top:\s*-1px/);
    expect(controlsWrapperSweepBefore).toMatch(/width:\s*60%;/);
    expect(controlsWrapperSweepBefore).toMatch(/transform:\s*translate3d\(-100%,\s*0,\s*0\)/);
    const scanSweepKeyframe = cssWithoutComments.match(/@keyframes\s+scan-sweep\s*\{[^\n]+\}/)?.[0] ?? '';
    expect(scanSweepKeyframe).toContain('0% { transform: translate3d(-100%, 0, 0); }');
    expect(scanSweepKeyframe).toContain('100% { transform: translate3d(267%, 0, 0); }');
    expect(scanSweepKeyframe).not.toContain('clip-path');
    expect(scanSweepKeyframe).not.toContain('scaleX(');
    expect(scanSweepKeyframe).not.toContain('opacity');

    const tabWrapRule = cssWithoutComments.match(/\.tab-wrap\s*\{[^}]*\}/)?.[0] ?? '';
    expect(tabWrapRule).toMatch(/isolation:\s*isolate/);
    const tabRule = cssWithoutComments.match(/\.tab\s*\{[^}]*\}/)?.[0] ?? '';
    expect(tabRule).toMatch(/overflow:\s*visible/);
    expect(tabRule).not.toMatch(/contain:\s*paint|overflow:\s*hidden/);
  });

  it('keeps scan-sweep at constant width/opacity while clipping to controls-wrapper-sweep and allowing inline menus to overflow in Chromium', async () => {
    const browserType = (require('playwright') as typeof import('playwright')).chromium;
    if (!existsSync(browserType.executablePath())) {
      return;
    }

    const browser = await browserType.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
      await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body>
        <div style="margin: 120px 200px; width: 320px;">
          <div class="controls-wrapper controls-wrapper-running" style="height: 60px;">
            <div class="controls-wrapper-sweep" aria-hidden="true"></div>
            <div class="menu-wrap">
              <div class="menu-dropdown menu-dropdown-p2p" style="display:block; width:360px; height:40px; right:0; bottom:calc(100% + 4px);">menu</div>
            </div>
          </div>
        </div>
      </body></html>`);

      const sampleAt = async (fraction: number) => page.evaluate((frac) => {
        const wrapper = document.querySelector('.controls-wrapper') as HTMLElement;
        const sweep = document.querySelector('.controls-wrapper-sweep') as HTMLElement;
        const menu = document.querySelector('.menu-dropdown-p2p') as HTMLElement;
        const anim = sweep.getAnimations({ subtree: true }).find((a) => (a as CSSAnimation).animationName === 'scan-sweep') as CSSAnimation;
        anim.pause();
        anim.currentTime = frac * 3000;
        const cs = getComputedStyle(sweep, '::before');
        const sweepCs = getComputedStyle(sweep);
        const wrapperCs = getComputedStyle(wrapper);
        const m = new DOMMatrixReadOnly(cs.transform);
        const w = parseFloat(cs.width);
        const sr = sweep.getBoundingClientRect();
        const wr = wrapper.getBoundingClientRect();
        const mr = menu.getBoundingClientRect();
        return {
          width: w,
          wrapperWidth: wr.width,
          sweepHeight: sr.height,
          sweepTopDelta: sr.top - wr.top,
          wrapperBorderTop: parseFloat(wrapperCs.borderTopWidth),
          sweepOverflow: sweepCs.overflow,
          opacity: parseFloat(cs.opacity),
          tx: m.m41,
          menuLeftDelta: mr.left - wr.left,
        };
      }, fraction);

      const entryMid = await sampleAt(0.13625);
      const center = await sampleAt(0.3633);
      const exitMid = await sampleAt(0.59035);
      const pauseGap = await sampleAt(0.86);

      // Dedicated 2px clipping host sits flush at the padding-box top inside .controls-wrapper (zero bleed above wrapper)
      for (const s of [entryMid, center, exitMid, pauseGap]) {
        expect(s.sweepHeight).toBe(2);
        expect(s.sweepTopDelta).toBe(s.wrapperBorderTop);
        expect(s.sweepTopDelta).toBeGreaterThanOrEqual(0);
        expect(s.sweepOverflow).toBe('hidden');
        // Constant width (60% of 320px = 192px) and constant opacity (1) across every frame
        expect(s.width).toBeCloseTo(192, 0);
        expect(s.opacity).toBeCloseTo(1, 2);
        // Inline menu (360px) extends 40px left outside 320px .controls-wrapper without clipping
        expect(s.menuLeftDelta).toBeLessThan(-30);
      }
      // Verbatim original linear X trajectory (entry midpoint -> middle -> exit midpoint -> offscreen pause)
      expect(entryMid.tx).toBeCloseTo(-96, 0);
      expect(center.tx).toBeCloseTo(64, 0);
      expect(exitMid.tx).toBeCloseTo(224, 0);
      expect(pauseGap.tx).toBeGreaterThan(320);
    } finally {
      await browser.close();
    }
  });

  it('isolates daemon-stats-inline and shrinks shortcut-btn-auto-active::before to an adaptive centered square covering all button corners', async () => {
    const inlineStatsRule = cssWithoutComments.match(/\.daemon-stats-inline\s*\{[^}]*\}/)?.[0] ?? '';
    expect(inlineStatsRule).toMatch(/contain:\s*strict/);
    expect(inlineStatsRule).toMatch(/transform:\s*translateZ\(0\)/);

    const orbitBeforeRule = cssWithoutComments.match(/\.shortcut-btn-auto-active::before\s*\{[^}]*\}/)?.[0] ?? '';
    expect(orbitBeforeRule).not.toMatch(/inset:\s*-42px/);
    expect(orbitBeforeRule).toMatch(/inset:\s*auto/);
    expect(orbitBeforeRule).toMatch(/left:\s*50%/);
    expect(orbitBeforeRule).toMatch(/top:\s*50%/);
    expect(orbitBeforeRule).toMatch(/width:\s*max\(68px,\s*128%\)/);
    expect(orbitBeforeRule).toMatch(/aspect-ratio:\s*1/);
    expect(orbitBeforeRule).toMatch(/animation:\s*shortcut-btn-auto-orbit\s+2\.15s\s+linear\s+infinite/);
    expect(orbitBeforeRule).not.toMatch(/animation:\s*none|steps\(/);

    const orbitKeyframe = cssWithoutComments.match(/@keyframes\s+shortcut-btn-auto-orbit\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(orbitKeyframe).toContain('translate(-50%, -50%) rotate(0turn)');
    expect(orbitKeyframe).toContain('translate(-50%, -50%) rotate(1turn)');

    const browserType = (require('playwright') as typeof import('playwright')).chromium;
    if (!existsSync(browserType.executablePath())) {
      return;
    }

    const browser = await browserType.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 420, height: 300 } });
      await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body>
        <button id="b50" class="shortcut-btn shortcut-btn-auto shortcut-btn-auto-supervised shortcut-btn-auto-active" style="width:50px;">审计</button>
        <button id="b53" class="shortcut-btn shortcut-btn-auto shortcut-btn-auto-supervised shortcut-btn-auto-active" style="width:53px;">Auto</button>
        <button id="b115" class="shortcut-btn shortcut-btn-auto shortcut-btn-auto-supervised shortcut-btn-auto-active" style="width:115px;">Supervised</button>
      </body></html>`);

      const results = await page.evaluate(() => ['#b50', '#b53', '#b115'].map((sel) => {
        const el = document.querySelector(sel) as HTMLElement;
        const rect = el.getBoundingClientRect();
        const cs = getComputedStyle(el, '::before');
        const diameter = parseFloat(cs.width);
        const height = parseFloat(cs.height);
        const diagonal = Math.hypot(rect.width, rect.height);
        return { sel, width: rect.width, height: rect.height, diameter, beforeHeight: height, diagonal };
      }));

      for (const r of results) {
        expect(r.diameter, `${r.sel} square`).toBeCloseTo(r.beforeHeight, 0.5);
        expect(r.diameter, `${r.sel} covers rotated diagonal`).toBeGreaterThan(r.diagonal);
      }
      // Compact 53px button stays well below the old 161px overscan box
      expect(results[1]!.diameter).toBeLessThan(80);
    } finally {
      await browser.close();
    }
  });

  it('keeps daemon-stats-inline text unclipped and toolbar buttons in-bounds across mobile/desktop widths', async () => {
    const browserType = (require('playwright') as typeof import('playwright')).chromium;
    if (!existsSync(browserType.executablePath())) {
      return;
    }

    const techDigits = (text: string) => Array.from(text).map((c) => (
      `<span class="${/\d/.test(c) ? 'daemon-local-clock-digit' : 'daemon-local-clock-separator'}">${c}</span>`
    )).join('');
    const realDesktopClockHtml = `<span class="daemon-local-clock"><span class="daemon-local-clock-date">${techDigits('2026-12-26')}</span><span class="daemon-local-clock-space" aria-hidden="true"> </span><span class="daemon-local-clock-time">${techDigits('18:35:00')}</span></span>`;
    const mobileFullHtml = '<button type="button" class="subcard-toolbar-btn"><span>▲</span><span class="subcard-toolbar-folded-count" style="margin-left:3px;font-size:10px;font-weight:700;">3</span></button><button type="button" class="subcard-toolbar-btn">Team ▾</button><button type="button" class="daemon-stats-inline daemon-stats-inline-tech daemon-stats-compact daemon-stats-trigger daemon-stats-mobile"><span class="daemon-connection-status daemon-connection-status-direct"></span><span class="daemon-stat-version daemon-stat-version-chip">11.1</span><span class="daemon-stat-cpu">⚙️42%</span> <span class="daemon-stat-mem">🧠12.4/32.0G</span> <span class="daemon-stat-load">≡1.2</span> <span class="daemon-stat-embed">●</span></button><button type="button" class="subcard-toolbar-add">+</button><button type="button" class="subcard-toolbar-btn subcard-toolbar-btn-discussions"><span>👥</span></button><button type="button" class="subcard-toolbar-btn" style="margin-left:4px;font-size:11px;"><span>🗂️</span></button><button type="button" class="subcard-toolbar-btn" style="position:relative;overflow:visible;margin-left:4px;font-size:11px;"><span>⏰</span></button>';
    const mobileInlineHtml = '<button type="button" class="subcard-toolbar-btn"><span>▲</span></button><button type="button" class="daemon-stats-inline daemon-stats-inline-tech daemon-stats-compact daemon-stats-trigger daemon-stats-mobile"><span class="daemon-connection-status daemon-connection-status-direct"></span><span class="daemon-stat-version daemon-stat-version-chip">11.1</span><span class="daemon-stat-cpu">⚙️42%</span> <span class="daemon-stat-mem">🧠12.4/32.0G</span> <span class="daemon-stat-load">≡1.2</span> <span class="daemon-stat-embed">●</span></button><span class="subcard-mobile-footer-status subcard-mobile-footer-status-inline">OK</span><button type="button" class="subcard-toolbar-add">+</button><button type="button" class="subcard-toolbar-btn subcard-toolbar-btn-discussions"><span>👥</span></button><button type="button" class="subcard-toolbar-btn" style="margin-left:4px;font-size:11px;"><span>🗂️</span></button><button type="button" class="subcard-toolbar-btn" style="position:relative;overflow:visible;margin-left:4px;font-size:11px;"><span>⏰</span></button>';
    const desktopFullHtml = `<button type="button" class="subcard-toolbar-btn">▼</button><button type="button" class="subcard-toolbar-btn">Team ▾</button><button type="button" class="subcard-toolbar-btn">⊞</button><button type="button" class="subcard-toolbar-btn">⚙</button><span class="subcard-toolbar-label">3 subs</span><button type="button" class="subcard-toolbar-btn subsession-desktop-layout-toggle"><span>⇅</span></button><button type="button" class="daemon-stats-inline daemon-stats-inline-tech daemon-stats-trigger"><span class="daemon-connection-status daemon-connection-status-direct"></span><span class="daemon-stat-version">v2026.11.1</span><span class="daemon-stat-sep"> · </span><span class="daemon-stat-cpu">CPU 42%</span><span class="daemon-stat-sep"> · </span><span class="daemon-stat-mem">Mem 12.4G</span><span class="daemon-stat-sep"> · </span><span class="daemon-stat-load">Load 1.2</span><span class="daemon-stat-sep"> · </span><span class="daemon-stat-disk">/ 45%</span><span class="daemon-stat-sep"> · </span><span class="daemon-stat-embed">●</span><span class="daemon-stat-sep"> · </span><span class="daemon-stat-uptime">5d 12h</span><span class="daemon-stat-sep"> · </span>${realDesktopClockHtml}</button><button type="button" class="subcard-toolbar-add subcard-toolbar-add-desktop">+ Sub</button><button type="button" class="subcard-toolbar-btn subcard-toolbar-btn-discussions subcard-toolbar-btn-labeled"><span>👥</span><span class="subcard-toolbar-btn-label">Team</span></button><button type="button" class="subcard-toolbar-btn subcard-toolbar-btn-labeled" style="margin-left:4px;font-size:11px;"><span>🗂️</span><span class="subcard-toolbar-btn-label">Repo</span></button><button type="button" class="subcard-toolbar-btn subcard-toolbar-btn-labeled" style="position:relative;overflow:visible;margin-left:4px;font-size:11px;"><span>⏰</span><span class="subcard-toolbar-btn-label">Cron</span></button>`;
    const desktopCompactHtml = `<button type="button" class="subcard-toolbar-btn">▲</button><button type="button" class="subcard-toolbar-btn">Team ▾</button><button type="button" class="subcard-toolbar-btn subsession-desktop-layout-toggle"><span>⇅</span></button><button type="button" class="daemon-stats-inline daemon-stats-inline-tech daemon-stats-compact daemon-stats-trigger"><span class="daemon-connection-status daemon-connection-status-direct"></span><span class="daemon-stat-version">v2026.11.1 </span><span class="daemon-stat-cpu">⚙️42%</span> <span class="daemon-stat-mem">🧠12.4/32.0G</span> <span class="daemon-stat-load">≡1.2</span> <span class="daemon-stat-disk">/ 45%</span> <span class="daemon-stat-embed">●</span> ${realDesktopClockHtml}</button><button type="button" class="subcard-toolbar-add subcard-toolbar-add-desktop">+ Sub</button><button type="button" class="subcard-toolbar-btn subcard-toolbar-btn-discussions subcard-toolbar-btn-labeled"><span>👥</span><span class="subcard-toolbar-btn-label">Team</span></button><button type="button" class="subcard-toolbar-btn subcard-toolbar-btn-labeled" style="margin-left:4px;font-size:11px;"><span>🗂️</span><span class="subcard-toolbar-btn-label">Repo</span></button><button type="button" class="subcard-toolbar-btn subcard-toolbar-btn-labeled" style="position:relative;overflow:visible;margin-left:4px;font-size:11px;"><span>⏰</span><span class="subcard-toolbar-btn-label">Cron</span></button>`;

    const scenarios = [
      ...[320, 360, 390, 421, 430, 431, 440].map((w) => ({ name: `mobile-${w}-full`, w, leftOffset: 0, barCls: 'subcard-bar subcard-bar-mobile', html: mobileFullHtml })),
      ...[320, 350, 360, 380, 381, 390, 440].map((w) => ({ name: `mobile-${w}-inline-footer`, w, leftOffset: 0, barCls: 'subcard-bar subcard-bar-mobile subcard-bar-mobile-inline-footer', html: mobileInlineHtml })),
      ...[1024, 1260, 1280, 1440].map((w) => ({ name: `desktop-${w}-full`, w, leftOffset: 0, barCls: 'subcard-bar', html: desktopFullHtml })),
      { name: 'desktop-768-compact', w: 768, leftOffset: 0, barCls: 'subcard-bar', html: desktopCompactHtml },
      { name: 'desktop-768-rail-sidebar-open', w: 768, leftOffset: 48 + 380, barCls: 'subcard-bar', html: desktopFullHtml },
      { name: 'desktop-1024-rail-sidebar-closed', w: 1024, leftOffset: 48, barCls: 'subcard-bar', html: desktopFullHtml },
      { name: 'desktop-1024-rail-sidebar-open', w: 1024, leftOffset: 48 + 380, barCls: 'subcard-bar', html: desktopFullHtml },
      { name: 'desktop-1024-rail-sidebar-open-compact', w: 1024, leftOffset: 48 + 380, barCls: 'subcard-bar', html: desktopCompactHtml },
      { name: 'desktop-1280-rail-sidebar-closed', w: 1280, leftOffset: 48, barCls: 'subcard-bar', html: desktopFullHtml },
      { name: 'desktop-1280-rail-sidebar-open', w: 1280, leftOffset: 48 + 380, barCls: 'subcard-bar', html: desktopFullHtml },
      { name: 'desktop-1280-rail-sidebar-open-compact', w: 1280, leftOffset: 48 + 380, barCls: 'subcard-bar', html: desktopCompactHtml },
      { name: 'desktop-1440-rail-sidebar-closed', w: 1440, leftOffset: 48, barCls: 'subcard-bar', html: desktopFullHtml },
      { name: 'desktop-1440-rail-sidebar-open', w: 1440, leftOffset: 48 + 380, barCls: 'subcard-bar', html: desktopFullHtml },
    ];

    const browser = await browserType.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body style="margin:0;background:#080d16;"><div id="host" class="layout" style="width:100%;max-width:100vw;overflow:hidden;display:flex;"></div></body></html>`);
      for (const sc of scenarios) {
        await page.setViewportSize({ width: sc.w, height: 800 });
        const chromeHtml = sc.leftOffset > 0
          ? `<div style="width:${sc.leftOffset}px;flex:0 0 ${sc.leftOffset}px;"></div><div class="main" style="flex:1;min-width:0;display:flex;flex-direction:column;justify-content:flex-end;"><div class="${sc.barCls}" style="width:100%;box-sizing:border-box;"><div class="subcard-toolbar" style="width:100%;box-sizing:border-box;">${sc.html}</div></div></div>`
          : `<div class="${sc.barCls}" style="width:100%;box-sizing:border-box;"><div class="subcard-toolbar" style="width:100%;box-sizing:border-box;">${sc.html}</div></div>`;
        await page.evaluate((html) => {
          (document.getElementById('host') as HTMLElement).innerHTML = html;
        }, chromeHtml);
        const r = await page.evaluate(() => {
          const tb = document.querySelector('.subcard-toolbar') as HTMLElement;
          const stats = document.querySelector('.daemon-stats-inline') as HTMLElement;
          const sRect = stats.getBoundingClientRect();
          const cs = getComputedStyle(stats);
          const padR = parseFloat(cs.paddingRight) + parseFloat(cs.borderRightWidth);
          const padB = parseFloat(cs.paddingBottom) + parseFloat(cs.borderBottomWidth);
          const range = document.createRange();
          range.selectNodeContents(stats);
          const textRect = range.getBoundingClientRect();
          const innerRight = sRect.right - padR;
          const innerBottom = sRect.bottom - padB;
          const clock = stats.querySelector('.daemon-local-clock') as HTMLElement | null;
          const clockClip = (() => {
            if (!clock) return { ok: true, detail: '' };
            const cr = clock.getBoundingClientRect();
            const parts = [clock.querySelector('.daemon-local-clock-date'), clock.querySelector('.daemon-local-clock-time')].filter(Boolean) as HTMLElement[];
            for (const part of parts) {
              const pr = part.getBoundingClientRect();
              if (pr.left < cr.left - 0.5 || pr.right > cr.right + 0.5) {
                return { ok: false, detail: `${part.className} outside clock` };
              }
              if (pr.right > innerRight + 0.5 || pr.bottom > innerBottom + 0.5) {
                return { ok: false, detail: `${part.className} outside statsInner` };
              }
            }
            return { ok: cr.right <= innerRight + 0.5 && cr.bottom <= innerBottom + 0.5, detail: `clockRight=${Math.round(cr.right)} innerRight=${Math.round(innerRight)}` };
          })();
          const buttons = Array.from(tb.querySelectorAll('button')).filter((b) => b !== stats);
          const tbRect = tb.getBoundingClientRect();
          const footer = document.querySelector('.subcard-mobile-footer-status') as HTMLElement | null;
          return {
            textClipPx: Math.round(textRect.right - innerRight),
            scrollOverflowPx: Math.round(stats.scrollWidth - stats.clientWidth),
            vClipPx: Math.round(stats.scrollHeight - stats.clientHeight),
            contain: cs.contain,
            clockClip,
            statsRight: Math.round(sRect.right),
            tbRight: Math.round(tbRect.right),
            lastBtnRight: Math.round(Math.max(...buttons.map((b) => b.getBoundingClientRect().right))),
            footerClipped: footer ? (footer.scrollWidth > footer.clientWidth + 1 || footer.getBoundingClientRect().right > tbRect.right + 0.5) : false,
            btnClipped: buttons.filter((b) => b.getBoundingClientRect().right > tbRect.right + 0.5 || b.scrollWidth > b.clientWidth + 1).map((b) => b.textContent?.trim()),
          };
        });
        expect(r.contain, `${sc.name} contain`).toBe('strict');
        expect(r.textClipPx, `${sc.name} text clip`).toBeLessThanOrEqual(0);
        expect(r.scrollOverflowPx, `${sc.name} scroll overflow`).toBeLessThanOrEqual(0);
        expect(r.vClipPx, `${sc.name} vertical clip`).toBeLessThanOrEqual(0);
        expect(r.clockClip.ok, `${sc.name} clock clip: ${r.clockClip.detail}`).toBe(true);
        expect(r.statsRight, `${sc.name} stats right`).toBeLessThanOrEqual(r.tbRight);
        expect(r.lastBtnRight, `${sc.name} last btn right`).toBeLessThanOrEqual(r.tbRight);
        expect(r.footerClipped, `${sc.name} footer clipped`).toBe(false);
        expect(r.btnClipped, `${sc.name} buttons clipped`).toEqual([]);
      }
    } finally {
      await browser.close();
    }
  }, 20_000);
});
