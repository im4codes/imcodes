/**
 * @vitest-environment jsdom
 */
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string) => key,
  }),
}));

import {
  COMPOSER_CARET_ANCHOR,
  COMPOSER_TOKEN_CHIP_CLASS,
  COMPOSER_TOKEN_KIND_ATTR,
  COMPOSER_TOKEN_RAW_ATTR,
  computeAtomicTokenDeletion,
  computeTokenCaretJump,
  createComposerTokenElement,
  ensureComposerTokenCaretAnchors,
  expandSelectionToTokenBoundaries,
  extractComposerSelectionRawText,
  logicalOffsetToDomTextOffset,
  needsComposerTokenDomSync,
  rangeIntersectsComposerToken,
  resolveAdjacentTokenTextPoint,
  stripComposerCaretAnchors,
  renderTextIntoComposerElement,
} from '../src/util/composer-inline-tokens.js';
import { readComposerElementText } from '../src/components/SessionControls.js';
import { splitInlineReferenceTokens, type InlineReferenceTokenSegment } from '../src/util/inline-reference-tokens.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

const ALL_FIVE_TOKENS = [
  {
    raw: '[CloudDoc: notes.md | id=cdoc_123456]',
    kind: 'cloud_doc',
    label: 'notes.md',
    chipClass: 'chat-cloud-doc-chip',
  },
  {
    raw: '^^(1234567890)-(m3-mac)',
    kind: 'remote_desktop',
    label: 'm3-mac',
    chipClass: 'chat-remote-desktop-chip',
  },
  {
    raw: '::(srv_alpha)-(prod)',
    kind: 'server_ref',
    label: 'prod',
    chipClass: 'chat-server-ref-chip',
  },
  {
    raw: '$$(remote-host-tools@local)',
    kind: 'skill',
    label: 'remote-host-tools',
    chipClass: 'chat-skill-chip',
  },
  {
    raw: ';;(my_secret_alias)',
    kind: 'alias',
    label: 'my_secret_alias',
    chipClass: 'chat-alias-ref-chip',
  },
] as const;

describe('composer-inline-tokens', () => {
  it('renders all 5 reference families as pure non-editable capsules with zero action buttons', () => {
    const root = document.createElement('div');
    const text = ALL_FIVE_TOKENS.map((t) => t.raw).join(' ');
    renderTextIntoComposerElement(root, text, {
      resolveMachinePresence: (id) => (id === '1234567890' ? 'online' : 'unknown'),
    });

    const chips = Array.from(root.querySelectorAll<HTMLElement>(`.${COMPOSER_TOKEN_CHIP_CLASS}`));
    expect(chips).toHaveLength(5);

    ALL_FIVE_TOKENS.forEach((spec, idx) => {
      const chip = chips[idx]!;
      expect(chip.tagName).toBe('SPAN');
      expect(chip.getAttribute('contenteditable')).toBe('false');
      expect(chip.getAttribute(COMPOSER_TOKEN_RAW_ATTR)).toBe(spec.raw);
      expect(chip.getAttribute(COMPOSER_TOKEN_KIND_ATTR)).toBe(spec.kind);
      expect(chip.getAttribute('data-copy-text')).toBe(spec.raw);
      expect(chip.getAttribute('title')).toBe(spec.raw);
      expect(chip.classList.contains(spec.chipClass)).toBe(true);
      expect(chip.textContent).toBe(spec.label);
      expect(chip.querySelector('svg')).not.toBeNull();
      expect(chip.querySelector('button')).toBeNull();
    });

    expect(chips[1]!.classList.contains('is-online')).toBe(true);
    expect(chips[1]!.getAttribute('data-machine-presence')).toBe('online');
    expect(readComposerElementText(root)).toBe(text);
    expect(readComposerElementText(root, { preserveEditingLines: true })).toBe(text);
  });

  it('escapes malicious labels via textContent with zero DOM/HTML injection (XSS safe)', () => {
    const payloads = [
      '[CloudDoc: <img src=x onerror=alert(1)> | id=cdoc_xss]',
      '^^(9876543210)-(<script>alert(1)</script>)',
      '::(srv_xss)-(<b>boom</b>)',
    ];
    const root = document.createElement('div');
    const text = payloads.join(' ');
    renderTextIntoComposerElement(root, text);

    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('b')).toBeNull();
    const chips = root.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`);
    expect(chips).toHaveLength(3);
    expect(chips[0]!.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(chips[1]!.textContent).toBe('<script>alert(1)</script>');
    expect(chips[2]!.textContent).toBe('<b>boom</b>');
    expect(readComposerElementText(root)).toBe(text);
  });

  it('uses fast plain-text path when text contains no complete tokens', () => {
    const root = document.createElement('div');
    renderTextIntoComposerElement(root, 'plain text ;;(incomplete [CloudDoc: open');
    expect(root.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`)).toHaveLength(0);
    expect(root.childNodes).toHaveLength(1);
    expect(root.firstChild?.nodeType).toBe(Node.TEXT_NODE);
    expect(readComposerElementText(root)).toBe('plain text ;;(incomplete [CloudDoc: open');
    expect(needsComposerTokenDomSync(root, 'plain text ;;(incomplete [CloudDoc: open')).toBe(false);
  });

  it('detects when DOM sync is required (un-chipped tokens, presence change, tampered chip)', () => {
    const root = document.createElement('div');
    const text = 'See ^^1234567890';
    // Plain un-chipped token
    const valid = 'See ^^(1234567890)-(m3)';
    root.textContent = valid;
    expect(needsComposerTokenDomSync(root, valid)).toBe(true);

    // Synced as offline
    renderTextIntoComposerElement(root, valid, { resolveMachinePresence: () => 'offline' });
    expect(needsComposerTokenDomSync(root, valid, { resolveMachinePresence: () => 'offline' })).toBe(false);
    // Presence flipped to online -> needs sync
    expect(needsComposerTokenDomSync(root, valid, { resolveMachinePresence: () => 'online' })).toBe(true);
    // Tampered button injected -> needs sync
    const chip = root.querySelector(`.${COMPOSER_TOKEN_CHIP_CLASS}`)!;
    chip.appendChild(document.createElement('button'));
    expect(needsComposerTokenDomSync(root, valid, { resolveMachinePresence: () => 'offline' })).toBe(true);
    // Plain text has no mismatch
    root.textContent = text;
    expect(needsComposerTokenDomSync(root, text)).toBe(false);
  });

  it('deletes adjacent capsules atomically one by one without spaces', () => {
    const t1 = '[CloudDoc: a.md | id=cdoc_1]';
    const t2 = ';;(k1)';
    const t3 = '^^(1234567890)-(m3)';
    let text = `${t1}${t2}${t3}`;
    let caret = text.length;

    const d1 = computeAtomicTokenDeletion(text, caret, caret, 'backward');
    expect(d1).toEqual({ nextText: `${t1}${t2}`, nextCaret: t1.length + t2.length });
    text = d1!.nextText;
    caret = d1!.nextCaret;

    const d2 = computeAtomicTokenDeletion(text, caret, caret, 'backward');
    expect(d2).toEqual({ nextText: t1, nextCaret: t1.length });
    text = d2!.nextText;
    caret = d2!.nextCaret;

    const d3 = computeAtomicTokenDeletion(text, caret, caret, 'backward');
    expect(d3).toEqual({ nextText: '', nextCaret: 0 });
  });

  it('handles forward Delete, inside-token deletions, and partial range selections atomically', () => {
    const doc = '[CloudDoc: report.md | id=cdoc_99]';
    const text = `hi ${doc} end`;
    const docStart = 3;
    const docEnd = docStart + doc.length;

    // Forward Delete at start of chip
    expect(computeAtomicTokenDeletion(text, docStart, docStart, 'forward')).toEqual({
      nextText: 'hi  end',
      nextCaret: docStart,
    });
    // Backspace at end of chip
    expect(computeAtomicTokenDeletion(text, docEnd, docEnd, 'backward')).toEqual({
      nextText: 'hi  end',
      nextCaret: docStart,
    });
    // Normal Backspace right after space (not touching chip)
    expect(computeAtomicTokenDeletion(text, docEnd + 1, docEnd + 1, 'backward')).toBeNull();
    // Normal Delete right before space (not touching chip)
    expect(computeAtomicTokenDeletion(text, 2, 2, 'forward')).toBeNull();
    // Selection partially cutting into the chip expands to cover the whole chip
    expect(computeAtomicTokenDeletion(text, 1, docStart + 5, 'backward')).toEqual({
      nextText: 'h end',
      nextCaret: 1,
    });
    expect(expandSelectionToTokenBoundaries(text, docStart + 2, docEnd + 2)).toEqual({
      start: docStart,
      end: docEnd + 2,
      includesToken: true,
    });
  });

  it('computes ArrowLeft / ArrowRight jumps cleanly across tokens', () => {
    const alias = ';;(deploy_key)';
    const text = `a${alias}b`;
    expect(computeTokenCaretJump(text, 1, 'right')).toBe(1 + alias.length);
    expect(computeTokenCaretJump(text, 1 + alias.length, 'left')).toBe(1);
    expect(computeTokenCaretJump(text, 1, 'left')).toBeNull();
    expect(computeTokenCaretJump(text, 1 + alias.length, 'right')).toBeNull();
  });

  it('preserves multiline text and raw clipboard extraction across tokens', () => {
    const t1 = '[CloudDoc: spec.md | id=cdoc_42]';
    const t2 = ';;(api_tok)';
    const text = `line1 ${t1}\n${t2} line2`;
    const root = document.createElement('div');
    renderTextIntoComposerElement(root, text);

    expect(readComposerElementText(root, { preserveEditingLines: true })).toBe(text);

    // Select entire contents and verify raw marker extraction
    const range = document.createRange();
    range.selectNodeContents(root);
    expect(rangeIntersectsComposerToken(root, range)).toBe(true);
    const extracted = extractComposerSelectionRawText(
      root,
      range,
      (r) => readComposerElementText(r, { preserveEditingLines: true }),
      (r, targetNode, targetOffset) => {
        // Minimal structural offset check matching SessionControls logic
        let off = 0;
        const walk = (n: Node): boolean => {
          if (n === targetNode) {
            if (n.nodeType === Node.TEXT_NODE) {
              off += Math.min(targetOffset, (n.textContent ?? '').length);
              return true;
            }
            for (let i = 0; i < Math.min(targetOffset, n.childNodes.length); i += 1) {
              const child = n.childNodes[i]!;
              if (child.nodeType === Node.TEXT_NODE) off += (child.textContent ?? '').length;
              else if (child.nodeType === Node.ELEMENT_NODE) {
                off += ((child as HTMLElement).getAttribute(COMPOSER_TOKEN_RAW_ATTR) ?? '').length;
              }
            }
            return true;
          }
          if (n.nodeType === Node.TEXT_NODE) {
            off += (n.textContent ?? '').length;
            return false;
          }
          if (n.nodeType === Node.ELEMENT_NODE) {
            const raw = (n as HTMLElement).getAttribute(COMPOSER_TOKEN_RAW_ATTR);
            if (raw !== null) {
              off += raw.length;
              return false;
            }
            for (let i = 0; i < n.childNodes.length; i += 1) {
              if (walk(n.childNodes[i]!)) return true;
            }
          }
          return false;
        };
        walk(r);
        return off;
      },
    );
    expect(extracted).toBe(text);
  });

  it('expands partial DOM ranges starting or ending inside a chip label to full canonical markers', () => {
    const alias = ';;(deploy_key)';
    const text = `pre ${alias} post`;
    const root = document.createElement('div');
    renderTextIntoComposerElement(root, text);

    const chip = root.querySelector(`.${COMPOSER_TOKEN_CHIP_CLASS}`)!;
    const labelText = chip.querySelector('.chat-alias-ref-chip-label')!.firstChild!;
    const postText = root.lastChild!;

    // Start strictly inside chip label, extend into trailing text
    const r = document.createRange();
    r.setStart(labelText, 2);
    r.setEnd(postText, 3);
    const extracted = extractComposerSelectionRawText(
      root,
      r,
      (el) => readComposerElementText(el, { preserveEditingLines: true }),
      (el, targetNode, targetOffset, chipBias = 'end') => {
        let off = 0;
        let stopped = false;
        const walk = (n: Node) => {
          if (stopped) return;
          if (n.nodeType === Node.TEXT_NODE) {
            const full = n.textContent ?? '';
            off += (n === targetNode ? full.slice(0, targetOffset) : full).length;
            if (n === targetNode) stopped = true;
            return;
          }
          if (n.nodeType === Node.ELEMENT_NODE) {
            const elem = n as HTMLElement;
            const raw = elem.getAttribute(COMPOSER_TOKEN_RAW_ATTR);
            if (raw !== null) {
              if (targetNode === elem && targetOffset === 0) {
                stopped = true;
                return;
              }
              if (targetNode === elem && targetOffset >= elem.childNodes.length) {
                off += raw.length;
                stopped = true;
                return;
              }
              if (targetNode === elem || elem.contains(targetNode)) {
                if (chipBias === 'end') off += raw.length;
                stopped = true;
                return;
              }
              off += raw.length;
              return;
            }
            for (let i = 0; i < elem.childNodes.length; i += 1) {
              walk(elem.childNodes[i]!);
              if (stopped) return;
            }
          }
        };
        walk(el);
        return off;
      },
    );
    expect(extracted).toBe(`${alias} po`);
  });

  it('handles creating single chips directly for every token kind and stays O(n) for dozens of chips', () => {
    const segs = splitInlineReferenceTokens(ALL_FIVE_TOKENS.map((t) => t.raw).join(' '))
      .filter((s): s is InlineReferenceTokenSegment => s.type === 'token');
    for (const seg of segs) {
      const el = createComposerTokenElement(document, seg, { machinePresence: 'offline' });
      expect(el.getAttribute(COMPOSER_TOKEN_RAW_ATTR)).toBe(seg.raw);
      expect(el.querySelector('button')).toBeNull();
    }

    const many = Array.from({ length: 80 }, (_, i) => `;;(alias_${i}) [CloudDoc: d${i}.md | id=cdoc_${i}]`).join(' ');
    const root = document.createElement('div');
    const t0 = performance.now();
    renderTextIntoComposerElement(root, many);
    const elapsed = performance.now() - t0;
    expect(root.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`)).toHaveLength(160);
    expect(readComposerElementText(root)).toBe(many);
    expect(elapsed).toBeLessThan(1000);
  });

  it('defines compact dark and light CSS rules for .controls-input .composer-token-chip', () => {
    const darkCss = readStylesheetWithImports(resolve(__dirname, '../src/styles.css'));
    const lightCss = readStylesheetWithImports(resolve(__dirname, '../src/styles-light.css'));
    expect(darkCss).toMatch(/\.controls-input \.composer-token-chip\s*\{[^}]*display:\s*inline-block/);
    expect(darkCss).toMatch(/\.controls-input \.composer-token-chip\s*\{[^}]*max-width:\s*min\(260px,\s*75%\)/);
    expect(darkCss).toMatch(/\.controls-input \.composer-token-chip\s*\{[^}]*user-select:\s*none/);
    expect(darkCss).toMatch(/\.controls-input \.composer-token-chip\s*\{[^}]*-webkit-user-select:\s*none/);
    expect(darkCss).toMatch(/\.controls-input \.composer-token-chip\s*\{[^}]*white-space:\s*nowrap/);
    expect(lightCss).toMatch(/html\[data-theme="light"\] \.controls-input \.composer-token-chip\.chat-cloud-doc-chip\s*\{[^}]*background-color:\s*#f0f9ff/);
  });

  it('inserts DOM-only caret anchors around naked/adjacent chips without leaking into read text or sync checks', () => {
    // 1. Plain text never receives zero-width anchors
    const plainRoot = document.createElement('div');
    renderTextIntoComposerElement(plainRoot, 'hello world');
    expect(plainRoot.textContent).toBe('hello world');
    expect(plainRoot.textContent).not.toContain(COMPOSER_CARET_ANCHOR);

    // 2. Single naked chip gets leading & trailing anchors while logical text stays clean
    const singleRoot = document.createElement('div');
    renderTextIntoComposerElement(singleRoot, ';;(pro)');
    expect(readComposerElementText(singleRoot)).toBe(';;(pro)');
    expect(readComposerElementText(singleRoot, { preserveEditingLines: true })).toBe(';;(pro)');
    expect(needsComposerTokenDomSync(singleRoot, ';;(pro)')).toBe(false);
    const singleChip = singleRoot.querySelector(`.${COMPOSER_TOKEN_CHIP_CLASS}`)!;
    const beforePt = resolveAdjacentTokenTextPoint(singleChip, 'before');
    const afterPt = resolveAdjacentTokenTextPoint(singleChip, 'after');
    expect(beforePt?.node.nodeType).toBe(Node.TEXT_NODE);
    expect(beforePt?.offset).toBe(0);
    expect(afterPt?.node.nodeType).toBe(Node.TEXT_NODE);
    expect(afterPt?.offset).toBe(1);

    // 3. Adjacent double chips get a shared anchor between them; removing it is repaired by ensureComposerTokenCaretAnchors
    const dblRoot = document.createElement('div');
    renderTextIntoComposerElement(dblRoot, '[CloudDoc: d.md | id=c1];;(pro)');
    const dblChips = dblRoot.querySelectorAll(`.${COMPOSER_TOKEN_CHIP_CLASS}`);
    expect(dblChips).toHaveLength(2);
    expect(readComposerElementText(dblRoot)).toBe('[CloudDoc: d.md | id=c1];;(pro)');
    expect(needsComposerTokenDomSync(dblRoot, '[CloudDoc: d.md | id=c1];;(pro)')).toBe(false);
    expect(ensureComposerTokenCaretAnchors(dblRoot)).toBe(false);
    dblRoot.removeChild(dblChips[1]!.previousSibling!);
    expect(ensureComposerTokenCaretAnchors(dblRoot)).toBe(true);
    const midPt = resolveAdjacentTokenTextPoint(dblChips[1]!, 'before');
    expect(midPt?.node.nodeType).toBe(Node.TEXT_NODE);
    expect(midPt?.offset).toBe(1);

    // 4. Typing inside anchor maps logical offsets cleanly past leading ZWSP
    expect(stripComposerCaretAnchors(`${COMPOSER_CARET_ANCHOR}中文hi`)).toBe('中文hi');
    expect(logicalOffsetToDomTextOffset(`${COMPOSER_CARET_ANCHOR}abc`, 0)).toBe(1);
    expect(logicalOffsetToDomTextOffset(`${COMPOSER_CARET_ANCHOR}abc`, 2)).toBe(3);
    expect(logicalOffsetToDomTextOffset(`abc${COMPOSER_CARET_ANCHOR}`, 3)).toBe(3);
  });
});
