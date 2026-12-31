/**
 * Pure DOM helpers for rendering the 5 reusable inline reference token families
 * as atomic non-editable capsules inside the `contenteditable` composer:
 * - Cloud Doc (`cloud_doc`): `[CloudDoc: <name> | id=<docId>]`
 * - Remote Desktop / controlled node (`remote_desktop`): `[RemoteDesktop: <name> | id=<id>]`, `^^(<id>)`, `^^(<id>)-(<name>)`
 * - Server (`server_ref`): `::(<serverId>)`, `::(<serverId>)-(<name>)`
 * - Agent Skill (`skill`): `$$(<name>)`, `$$(<name>@<source>)`
 * - Alias (`alias`): `;;(<name>)`
 *
 * Security & correctness invariants:
 * - Reuses `splitInlineReferenceTokens` (strict O(n), zero duplicated regexes).
 * - Pure DOM creation (`createElement` / `createElementNS` / `textContent`):
 *   zero `innerHTML` usage with any string, eliminating XSS injection.
 * - Composer capsules contain ONLY icon + label (no copy/quote/bookmark/terminal/delete buttons).
 * - When a capsule edge has no adjacent non-empty editable text node, a single
 *   DOM-only zero-width caret anchor (`\u200B`) is placed there so iOS WebKit
 *   exposes a valid caret rect next to `contenteditable="false"`. It is stripped
 *   at every read/offset/sync/copy/cut boundary and never appears in plain text.
 */
import { isQuickCollabCouncilMarker } from '@shared/quick-collab-agents.js';
import {
  mayContainInlineReferenceToken,
  splitInlineReferenceTokens,
  type InlineReferenceTokenKind,
  type InlineReferenceTokenSegment,
} from './inline-reference-tokens.js';

export const COMPOSER_TOKEN_RAW_ATTR = 'data-composer-token-raw';
export const COMPOSER_TOKEN_KIND_ATTR = 'data-composer-token-kind';
export const COMPOSER_TOKEN_CHIP_CLASS = 'composer-token-chip';
export const COMPOSER_CARET_ANCHOR = '\u200B';
const COMPOSER_CARET_ANCHOR_RE = /\u200B/g;

/** Strip DOM-only zero-width caret anchors so callers always see clean logical text. */
export function stripComposerCaretAnchors(text: string): string {
  return text.indexOf(COMPOSER_CARET_ANCHOR) === -1
    ? text
    : text.replace(COMPOSER_CARET_ANCHOR_RE, '');
}

/**
 * Convert a logical offset (ignoring `\u200B` caret anchors) inside a DOM Text node's
 * raw `data` string into its exact DOM UTF-16 offset.
 */
export function logicalOffsetToDomTextOffset(raw: string, logicalOffset: number): number {
  if (raw.indexOf(COMPOSER_CARET_ANCHOR) === -1) {
    return Math.max(0, Math.min(logicalOffset, raw.length));
  }
  const target = Math.max(0, logicalOffset);
  let seen = 0;
  let i = 0;
  while (i < raw.length && raw[i] === COMPOSER_CARET_ANCHOR) {
    i += 1;
  }
  if (target === 0) return i;
  while (i < raw.length) {
    if (raw[i] === COMPOSER_CARET_ANCHOR) {
      i += 1;
      continue;
    }
    seen += 1;
    i += 1;
    if (seen >= target) {
      return i;
    }
  }
  return raw.length;
}

/**
 * Ensure every atomic composer token chip inside `root` has a non-empty editable
 * `Text` node on both sides (inserting a DOM-only `\u200B` caret anchor where missing)
 * so iOS WebKit always computes a valid caret rect next to `contenteditable="false"`.
 * Returns `true` if any anchor node was inserted.
 */
export function ensureComposerTokenCaretAnchors(root: HTMLElement): boolean {
  const doc = root.ownerDocument ?? document;
  const chips = root.querySelectorAll(`[${COMPOSER_TOKEN_RAW_ATTR}]`);
  let inserted = false;
  for (let i = 0; i < chips.length; i += 1) {
    const chip = chips[i]!;
    const parent = chip.parentNode;
    if (!parent) continue;
    const prev = chip.previousSibling;
    if (!prev || prev.nodeType !== 3 || (prev.textContent ?? '').length === 0) {
      parent.insertBefore(doc.createTextNode(COMPOSER_CARET_ANCHOR), chip);
      inserted = true;
    }
    const next = chip.nextSibling;
    if (!next || next.nodeType !== 3 || (next.textContent ?? '').length === 0) {
      parent.insertBefore(doc.createTextNode(COMPOSER_CARET_ANCHOR), next);
      inserted = true;
    }
  }
  return inserted;
}

/**
 * Return the adjacent non-empty `Text` node on `side` of an atomic chip, or `null`
 * if none exists. Maps pure `\u200B` anchor nodes to the edge beside the chip and
 * real text nodes to their logical boundary (`prev.end` / `next.start`).
 */
export function resolveAdjacentTokenTextPoint(
  chip: Node,
  side: 'before' | 'after',
): { node: Text; offset: number } | null {
  if (side === 'before') {
    const prev = chip.previousSibling;
    if (prev && prev.nodeType === 3 && (prev.textContent ?? '').length > 0) {
      const textNode = prev as Text;
      const clean = stripComposerCaretAnchors(textNode.data);
      if (clean.length === 0) {
        const afterPrevChip = isComposerTokenElement(textNode.previousSibling);
        return { node: textNode, offset: afterPrevChip ? textNode.data.length : 0 };
      }
      return { node: textNode, offset: logicalOffsetToDomTextOffset(textNode.data, clean.length) };
    }
    return null;
  }
  const next = chip.nextSibling;
  if (next && next.nodeType === 3 && (next.textContent ?? '').length > 0) {
    const textNode = next as Text;
    const clean = stripComposerCaretAnchors(textNode.data);
    if (clean.length === 0) {
      return { node: textNode, offset: textNode.data.length };
    }
    return { node: textNode, offset: logicalOffsetToDomTextOffset(textNode.data, 0) };
  }
  return null;
}

export type ComposerMachinePresence = 'online' | 'offline' | 'unknown';

export interface ComposerTokenRenderOptions {
  /** Optional resolver mapping a remote desktop / machine target ID to presence state. */
  resolveMachinePresence?: (targetId: string) => ComposerMachinePresence;
  /** Convenience single-chip presence override (used by `createComposerTokenElement`). */
  machinePresence?: ComposerMachinePresence;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

type SvgPrimitiveSpec = {
  tag: 'path' | 'rect' | 'circle';
  attrs: Readonly<Record<string, string>>;
};

interface TokenVisualSpec {
  chipClass: string;
  iconClass: string;
  labelClass: string;
  svgAttrs: Readonly<Record<string, string>>;
  shapes: readonly SvgPrimitiveSpec[];
}

const TOKEN_VISUAL_SPECS: Readonly<Record<InlineReferenceTokenKind, TokenVisualSpec>> = {
  cloud_doc: {
    chipClass: 'chat-cloud-doc-chip',
    iconClass: 'chat-cloud-doc-icon',
    labelClass: 'chat-cloud-doc-label',
    svgAttrs: {
      width: '13',
      height: '13',
      viewBox: '0 0 24 24',
      fill: 'none',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    shapes: [
      {
        tag: 'path',
        attrs: {
          d: 'M5.5 3.5h7.25L16.5 7.25V19a1.5 1.5 0 0 1-1.5 1.5H5.5A1.5 1.5 0 0 1 4 19V5a1.5 1.5 0 0 1 1.5-1.5Z',
          stroke: 'currentColor',
          'stroke-width': '1.8',
          'stroke-linejoin': 'round',
        },
      },
      {
        tag: 'path',
        attrs: {
          d: 'M12.5 3.75v3.5h3.5',
          stroke: 'currentColor',
          'stroke-width': '1.6',
          'stroke-linejoin': 'round',
        },
      },
      {
        tag: 'path',
        attrs: {
          d: 'M15.7 9.8h4.2a2.1 2.1 0 0 0 .25-4.18 2.85 2.85 0 0 0-5.4-.52A2.35 2.35 0 0 0 15.7 9.8Z',
          fill: '#38bdf8',
          stroke: '#0f172a',
          'stroke-width': '1.2',
          'stroke-linejoin': 'round',
        },
      },
    ],
  },
  remote_desktop: {
    chipClass: 'chat-remote-desktop-chip',
    iconClass: 'chat-remote-desktop-icon',
    labelClass: 'chat-remote-desktop-label',
    svgAttrs: {
      width: '13',
      height: '13',
      viewBox: '0 0 24 24',
      fill: 'none',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    shapes: [
      {
        tag: 'rect',
        attrs: {
          x: '3',
          y: '4',
          width: '18',
          height: '12',
          rx: '2',
          stroke: 'currentColor',
          'stroke-width': '1.8',
        },
      },
      {
        tag: 'path',
        attrs: {
          d: 'M8 20h8M12 16v4',
          stroke: 'currentColor',
          'stroke-width': '1.8',
          'stroke-linecap': 'round',
        },
      },
    ],
  },
  server_ref: {
    chipClass: 'chat-server-ref-chip',
    iconClass: 'chat-server-ref-chip-icon',
    labelClass: 'chat-server-ref-chip-label',
    svgAttrs: {
      width: '13',
      height: '13',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.85',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    shapes: [
      { tag: 'circle', attrs: { cx: '12', cy: '12', r: '9' } },
      { tag: 'path', attrs: { d: 'M3 12h18' } },
      { tag: 'path', attrs: { d: 'M12 3a14 14 0 0 1 0 18' } },
      { tag: 'path', attrs: { d: 'M12 3a14 14 0 0 0 0 18' } },
    ],
  },
  quick_collab_ref: {
    chipClass: 'chat-quick-collab-chip',
    iconClass: 'chat-quick-collab-chip-icon',
    labelClass: 'chat-quick-collab-chip-label',
    svgAttrs: {
      width: '13',
      height: '13',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.85',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    shapes: [
      { tag: 'circle', attrs: { cx: '12', cy: '12', r: '4' } },
      { tag: 'path', attrs: { d: 'M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8' } },
    ],
  },
  skill: {
    chipClass: 'chat-skill-chip',
    iconClass: 'chat-skill-chip-icon',
    labelClass: 'chat-skill-chip-label',
    svgAttrs: {
      width: '13',
      height: '13',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.85',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    shapes: [
      { tag: 'path', attrs: { d: 'M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2Z' } },
      { tag: 'path', attrs: { d: 'M19 3.5v3' } },
      { tag: 'path', attrs: { d: 'M17.5 5h3' } },
      { tag: 'path', attrs: { d: 'M5.5 16.5v3' } },
      { tag: 'path', attrs: { d: 'M4 18h3' } },
    ],
  },
  alias: {
    chipClass: 'chat-alias-ref-chip',
    iconClass: 'chat-alias-ref-chip-icon',
    labelClass: 'chat-alias-ref-chip-label',
    svgAttrs: {
      width: '13',
      height: '13',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.85',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    shapes: [
      { tag: 'path', attrs: { d: 'M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82Z' } },
      { tag: 'circle', attrs: { cx: '7.5', cy: '7.5', r: '1.5', fill: 'currentColor', stroke: 'none' } },
    ],
  },
};

function resolvePresenceForToken(
  token: InlineReferenceTokenSegment,
  options?: ComposerTokenRenderOptions,
): ComposerMachinePresence {
  if (token.kind !== 'remote_desktop') return 'unknown';
  if (options?.machinePresence) return options.machinePresence;
  if (token.id && options?.resolveMachinePresence) {
    return options.resolveMachinePresence(token.id);
  }
  return 'unknown';
}

function createTokenIconSvg(doc: Document, spec: TokenVisualSpec): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', spec.iconClass);
  for (const [attr, value] of Object.entries(spec.svgAttrs)) {
    svg.setAttribute(attr, value);
  }
  for (const shape of spec.shapes) {
    const child = doc.createElementNS(SVG_NS, shape.tag);
    for (const [attr, value] of Object.entries(shape.attrs)) {
      child.setAttribute(attr, value);
    }
    svg.appendChild(child);
  }
  return svg;
}

/** Check whether an arbitrary DOM node is a composer inline reference token capsule. */
export function isComposerTokenElement(node: Node | null | undefined): boolean {
  if (!node || node.nodeType !== 1 /* Node.ELEMENT_NODE */) return false;
  return (node as HTMLElement).hasAttribute(COMPOSER_TOKEN_RAW_ATTR);
}

/** Find the enclosing composer token chip within `root`, if any. */
export function findClosestComposerTokenElement(
  node: Node | null | undefined,
  root: HTMLElement,
): HTMLElement | null {
  let current: Node | null | undefined = node;
  while (current && current !== root) {
    if (isComposerTokenElement(current)) return current as HTMLElement;
    current = current.parentNode;
  }
  return null;
}

/**
 * Create a pure non-editable composer capsule `<span>` for a single inline reference token.
 * Contains only the matching static SVG icon and textContent-escaped label — zero action buttons.
 */
export function createComposerTokenElement(
  doc: Document,
  token: InlineReferenceTokenSegment,
  options?: { machinePresence?: ComposerMachinePresence },
): HTMLSpanElement {
  const spec = TOKEN_VISUAL_SPECS[token.kind];
  const chip = doc.createElement('span');
  const presence = token.kind === 'remote_desktop'
    ? (options?.machinePresence ?? 'unknown')
    : null;
  chip.className = presence
    ? `${COMPOSER_TOKEN_CHIP_CLASS} ${spec.chipClass} is-${presence}`
    : `${COMPOSER_TOKEN_CHIP_CLASS} ${spec.chipClass}`;
  chip.setAttribute('contenteditable', 'false');
  chip.setAttribute(COMPOSER_TOKEN_RAW_ATTR, token.raw);
  chip.setAttribute(COMPOSER_TOKEN_KIND_ATTR, token.kind);
  chip.setAttribute('data-copy-text', token.raw);
  chip.setAttribute('title', token.raw);
  chip.setAttribute('aria-label', token.raw);

  if (token.kind === 'cloud_doc' && token.id) {
    chip.setAttribute('data-cloud-doc-id', token.id);
  } else if (token.kind === 'remote_desktop') {
    if (token.id) chip.setAttribute('data-remote-desktop-id', token.id);
    if (presence) chip.setAttribute('data-machine-presence', presence);
  } else if (token.kind === 'server_ref' && token.id) {
    chip.setAttribute('data-server-id', token.id);
  } else if (token.kind === 'quick_collab_ref' && token.id && token.sessionKey) {
    chip.setAttribute('data-quick-collab-server-id', token.id);
    chip.setAttribute('data-quick-collab-session-key', token.sessionKey);
    chip.setAttribute('data-quick-collab-alias', token.label);
    chip.setAttribute('role', 'button');
    if (isQuickCollabCouncilMarker(token.id, token.sessionKey)) {
      chip.classList.add('is-council');
    }
  } else if (token.kind === 'skill') {
    chip.setAttribute('data-skill-name', token.label);
    if (token.source) chip.setAttribute('data-skill-source', token.source);
  } else if (token.kind === 'alias') {
    chip.setAttribute('data-alias-name', token.label);
  }

  chip.appendChild(createTokenIconSvg(doc, spec));

  const labelEl = doc.createElement('span');
  labelEl.className = spec.labelClass;
  labelEl.textContent = token.label;
  chip.appendChild(labelEl);

  return chip;
}

/** Build a DocumentFragment (or append nodes) for `text` mixing plain text and token chips. */
export function appendComposerSegmentNodes(
  parent: Node,
  doc: Document,
  text: string,
  options?: ComposerTokenRenderOptions,
): void {
  if (!text) return;
  if (!mayContainInlineReferenceToken(text)) {
    parent.appendChild(doc.createTextNode(text));
    return;
  }
  const segments = splitInlineReferenceTokens(text);
  for (const seg of segments) {
    if (seg.type === 'token') {
      parent.appendChild(createComposerTokenElement(doc, seg, {
        machinePresence: resolvePresenceForToken(seg, options),
      }));
    } else if (seg.raw) {
      parent.appendChild(doc.createTextNode(seg.raw));
    }
  }
}

/**
 * Render `text` into the composer element `root`.
 * Uses a zero-overhead `root.textContent` fast path when no inline reference prefix is present.
 * Preserves `\n` characters verbatim (relying on `white-space: pre-wrap`).
 */
export function renderTextIntoComposerElement(
  root: HTMLElement,
  text: string,
  options?: ComposerTokenRenderOptions,
): void {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!normalized || !mayContainInlineReferenceToken(normalized)) {
    root.textContent = normalized;
    return;
  }
  const segments = splitInlineReferenceTokens(normalized);
  const hasToken = segments.some((seg) => seg.type === 'token');
  if (!hasToken) {
    root.textContent = normalized;
    return;
  }

  const doc = root.ownerDocument ?? document;
  while (root.firstChild) {
    root.removeChild(root.firstChild);
  }
  const frag = doc.createDocumentFragment();
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.type === 'token') {
      const prevSeg = segments[i - 1];
      if (!prevSeg || prevSeg.type === 'token' || !prevSeg.raw) {
        frag.appendChild(doc.createTextNode(COMPOSER_CARET_ANCHOR));
      }
      frag.appendChild(createComposerTokenElement(doc, seg, {
        machinePresence: resolvePresenceForToken(seg, options),
      }));
      const nextSeg = segments[i + 1];
      if (!nextSeg || (nextSeg.type !== 'token' && !nextSeg.raw)) {
        frag.appendChild(doc.createTextNode(COMPOSER_CARET_ANCHOR));
      }
    } else if (seg.raw) {
      frag.appendChild(doc.createTextNode(seg.raw));
    }
  }
  root.appendChild(frag);
}

/**
 * Determine whether the live composer DOM needs a token-chip synchronization pass
 * to match `rawText`. Returns `false` during normal plain-text typing so native
 * browser undo, caret state, and IME remain completely untouched.
 */
export function needsComposerTokenDomSync(
  root: HTMLElement,
  rawText: string,
  options?: ComposerTokenRenderOptions,
): boolean {
  const cleanRawText = stripComposerCaretAnchors(rawText);
  const expectedTokens = mayContainInlineReferenceToken(cleanRawText)
    ? splitInlineReferenceTokens(cleanRawText).filter((seg): seg is InlineReferenceTokenSegment => seg.type === 'token')
    : [];
  const domChips = Array.from(root.querySelectorAll(`[${COMPOSER_TOKEN_RAW_ATTR}]`)) as HTMLElement[];

  if (expectedTokens.length !== domChips.length) {
    return true;
  }
  if (expectedTokens.length === 0) {
    return false;
  }

  for (let i = 0; i < expectedTokens.length; i += 1) {
    const token = expectedTokens[i]!;
    const chip = domChips[i]!;
    if (chip.getAttribute(COMPOSER_TOKEN_RAW_ATTR) !== token.raw) return true;
    if (chip.getAttribute(COMPOSER_TOKEN_KIND_ATTR) !== token.kind) return true;
    if (chip.getAttribute('contenteditable') !== 'false') return true;
    if (chip.querySelector('button') !== null) return true;
    const spec = TOKEN_VISUAL_SPECS[token.kind];
    const labelEl = chip.querySelector(`.${spec.labelClass}`);
    if (!labelEl || labelEl.textContent !== token.label) return true;
    if (token.kind === 'remote_desktop') {
      const expectedPresence = resolvePresenceForToken(token, options);
      if (chip.getAttribute('data-machine-presence') !== expectedPresence) return true;
      if (!chip.classList.contains(`is-${expectedPresence}`)) return true;
    }
    // Reject corrupted nested token elements.
    if (findClosestComposerTokenElement(chip.parentNode, root) !== null) return true;
  }

  // Verify no stray plain-text node carries an un-chipped reference token (for
  // instance if a chip's raw attribute matched a stale text location).
  const isComposerBlock = (tag: string): boolean => tag === 'DIV' || tag === 'P' || tag === 'LI';
  let offset = 0;
  let pendingBlockBreak = false;
  let hasContentBeforeBlock = false;
  let tokenIdx = 0;
  let mismatch = false;

  const walk = (node: Node): void => {
    if (mismatch) return;
    if (node.nodeType === 3 /* Node.TEXT_NODE */) {
      const value = stripComposerCaretAnchors(node.textContent ?? '');
      if (pendingBlockBreak && value.length > 0) {
        offset += 1;
        pendingBlockBreak = false;
        hasContentBeforeBlock = false;
      }
      if (value.length > 0) hasContentBeforeBlock = true;
      offset += value.length;
      return;
    }
    if (node.nodeType !== 1 /* Node.ELEMENT_NODE */) return;
    const el = node as HTMLElement;
    if (el.dataset?.inlineVoiceRobot === 'true') return;
    if (el.hasAttribute(COMPOSER_TOKEN_RAW_ATTR)) {
      const raw = el.getAttribute(COMPOSER_TOKEN_RAW_ATTR) ?? '';
      if (pendingBlockBreak && raw.length > 0) {
        offset += 1;
        pendingBlockBreak = false;
        hasContentBeforeBlock = false;
      }
      if (raw.length > 0) hasContentBeforeBlock = true;
      const expected = expectedTokens[tokenIdx];
      if (!expected || expected.start !== offset || expected.raw !== raw) {
        mismatch = true;
        return;
      }
      tokenIdx += 1;
      offset += raw.length;
      return;
    }
    const tag = el.tagName;
    if (tag === 'BR') {
      if (pendingBlockBreak) {
        offset += 1;
        pendingBlockBreak = false;
      }
      let nextSibling: Node | null = el.nextSibling;
      let hasFollowing = false;
      while (nextSibling) {
        if (stripComposerCaretAnchors(nextSibling.textContent ?? '').length > 0 || isComposerTokenElement(nextSibling) || (nextSibling.nodeType === 1 && (nextSibling as HTMLElement).tagName === 'BR')) {
          hasFollowing = true;
          break;
        }
        nextSibling = nextSibling.nextSibling;
      }
      if (hasFollowing) {
        offset += 1;
        hasContentBeforeBlock = false;
      } else {
        hasContentBeforeBlock = true;
      }
      return;
    }
    const block = isComposerBlock(tag);
    if (block && (pendingBlockBreak || hasContentBeforeBlock)) {
      offset += 1;
      pendingBlockBreak = false;
      hasContentBeforeBlock = false;
    }
    el.childNodes.forEach(walk);
    if (block) {
      pendingBlockBreak = true;
      hasContentBeforeBlock = false;
    }
  };

  root.childNodes.forEach(walk);
  return mismatch || tokenIdx !== expectedTokens.length;
}

/**
 * Compute atomic token-aware deletion for Backspace/Delete and range deletions.
 * Returns `null` when the deletion does not touch any inline reference token,
 * leaving normal browser editing untouched.
 */
export function computeAtomicTokenDeletion(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  direction: 'backward' | 'forward',
): { nextText: string; nextCaret: number } | null {
  if (!text || !mayContainInlineReferenceToken(text)) return null;
  const clampedStart = Math.max(0, Math.min(selectionStart, selectionEnd, text.length));
  const clampedEnd = Math.max(clampedStart, Math.min(Math.max(selectionStart, selectionEnd), text.length));
  const tokens = splitInlineReferenceTokens(text).filter(
    (seg): seg is InlineReferenceTokenSegment => seg.type === 'token',
  );
  if (tokens.length === 0) return null;

  if (clampedStart === clampedEnd) {
    const caret = clampedStart;
    const hit = tokens.find((token) => (
      direction === 'backward'
        ? token.start < caret && caret <= token.end
        : token.start <= caret && caret < token.end
    ));
    if (!hit) return null;
    return {
      nextText: `${text.slice(0, hit.start)}${text.slice(hit.end)}`,
      nextCaret: hit.start,
    };
  }

  let deleteStart = clampedStart;
  let deleteEnd = clampedEnd;
  let touchedToken = false;
  for (const token of tokens) {
    // Expand deletion bounds whenever a selection overlaps or partially cuts into a token.
    if (token.end > deleteStart && token.start < deleteEnd) {
      touchedToken = true;
      if (token.start < deleteStart) deleteStart = token.start;
      if (token.end > deleteEnd) deleteEnd = token.end;
    }
  }
  if (!touchedToken) return null;
  return {
    nextText: `${text.slice(0, deleteStart)}${text.slice(deleteEnd)}`,
    nextCaret: deleteStart,
  };
}

/**
 * Compute the target caret offset when stepping ArrowLeft/ArrowRight across an
 * atomic token chip. Returns `null` if the caret is not immediately adjacent to
 * (or inside) a token chip in the requested direction.
 */
export function computeTokenCaretJump(
  text: string,
  offset: number,
  direction: 'left' | 'right',
): number | null {
  if (!text || !mayContainInlineReferenceToken(text)) return null;
  const caret = Math.max(0, Math.min(offset, text.length));
  const tokens = splitInlineReferenceTokens(text).filter(
    (seg): seg is InlineReferenceTokenSegment => seg.type === 'token',
  );
  for (const token of tokens) {
    if (direction === 'left' && token.start < caret && caret <= token.end) {
      return token.start;
    }
    if (direction === 'right' && token.start <= caret && caret < token.end) {
      return token.end;
    }
  }
  return null;
}

/**
 * Expand a `[start, end)` range so any partially overlapped token is included in full.
 */
export function expandSelectionToTokenBoundaries(
  text: string,
  start: number,
  end: number,
): { start: number; end: number; includesToken: boolean } {
  const normStart = Math.max(0, Math.min(start, end, text.length));
  const normEnd = Math.max(normStart, Math.min(Math.max(start, end), text.length));
  if (!text || normStart === normEnd || !mayContainInlineReferenceToken(text)) {
    return { start: normStart, end: normEnd, includesToken: false };
  }
  let expandedStart = normStart;
  let expandedEnd = normEnd;
  let includesToken = false;
  for (const seg of splitInlineReferenceTokens(text)) {
    if (seg.type !== 'token') continue;
    if (seg.end > expandedStart && seg.start < expandedEnd) {
      includesToken = true;
      if (seg.start < expandedStart) expandedStart = seg.start;
      if (seg.end > expandedEnd) expandedEnd = seg.end;
    }
  }
  return { start: expandedStart, end: expandedEnd, includesToken };
}

/** Check whether `range` intersects any composer token chip inside `root`. */
export function rangeIntersectsComposerToken(root: HTMLElement, range: Range): boolean {
  if (range.collapsed) return false;
  const chips = root.querySelectorAll(`[${COMPOSER_TOKEN_RAW_ATTR}]`);
  for (let i = 0; i < chips.length; i += 1) {
    const chip = chips[i]!;
    try {
      if (typeof range.intersectsNode === 'function') {
        if (range.intersectsNode(chip)) return true;
      } else {
        const chipRange = (root.ownerDocument ?? document).createRange();
        chipRange.selectNode(chip);
        if (
          range.compareBoundaryPoints(Range.END_TO_START, chipRange) < 0
          && range.compareBoundaryPoints(Range.START_TO_END, chipRange) > 0
        ) {
          return true;
        }
      }
    } catch {
      /* ignore cross-root range checks */
    }
  }
  return false;
}

/**
 * Extract the canonical raw text (preserving exact markers such as
 * `[CloudDoc: a.md | id=cdoc_1]` and `;;(my_key)`) for a DOM Range inside `root`.
 *
 * Non-collapsed ranges bias `start` to the chip start and `end` to the chip end
 * so selections starting, ending, or contained inside a chip expand to cover the
 * entire canonical marker rather than dropping it.
 */
export function extractComposerSelectionRawText(
  root: HTMLElement,
  range: Range,
  readText: (root: HTMLElement) => string,
  measureOffset: (root: HTMLElement, targetNode: Node, targetOffset: number, chipBias?: 'start' | 'end') => number,
): string {
  if (range.collapsed || !root.contains(range.startContainer) || !root.contains(range.endContainer)) {
    return '';
  }
  const fullText = readText(root);
  const start = measureOffset(root, range.startContainer, range.startOffset, 'start');
  const end = measureOffset(root, range.endContainer, range.endOffset, 'end');
  const expanded = expandSelectionToTokenBoundaries(fullText, start, end);
  return fullText.slice(expanded.start, expanded.end);
}
