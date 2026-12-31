/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest';
import { formatCloudDocCitation } from '../../shared/cloud-docs.js';
import {
  computeRightHalfUnobstructedCloudDocsGeometry,
  executeCloudDocQuote,
  extractCloudDocIdToken,
  findPairedCloudDocIdInTrailingText,
  formatCloudDocQuoteBadge,
  formatCloudDocQuoteText,
  getCloudDocQuoteKey,
  mergeCloudDocQuoteText,
  parseCloudDocQuoteTag,
  resolveCloudDocQuoteTarget,
  scanCloudDocQuoteTagAt,
  splitPlainTextByCloudDocIds,
  splitTextByCloudDocQuoteTags,
} from '../src/cloud-docs-reference.js';
import { publishCloudDocQuote, subscribeCloudDocQuotes } from '../src/cloud-docs-window.js';
import {
  DESKTOP_WINDOW_IDS,
  DESKTOP_WINDOW_KINDS,
  MutableDesktopWindowStack,
} from '../src/window-stack.js';

describe('cloud-docs-reference helpers', () => {
  it('formats cloud_doc and server_file quotes safely without triggering inline popups', () => {
    const cloudQuote = formatCloudDocQuoteText({
      kind: 'cloud_doc',
      docId: 'doc_123\n',
      name: 'Q3 [Plan] | Final\nReport.docx',
    });
    expect(cloudQuote).toBe('[CloudDoc: Q3 [Plan Final Report.docx | id=doc_123] ');
    expect(cloudQuote.endsWith(' ')).toBe(true);
    expect(/^[@;^%/]/.test(cloudQuote)).toBe(false);

    const badge = formatCloudDocQuoteBadge({
      kind: 'cloud_doc',
      docId: 'doc_123',
      name: 'Report.docx',
    });
    expect(badge).toBe('[CloudDoc: Report.docx | id=doc_123]');

    const fileQuote = formatCloudDocQuoteText({
      kind: 'server_file',
      path: '/srv/app/README.md',
      name: 'README.md',
    });
    expect(fileQuote).toBe('@/srv/app/README.md ');
    expect(formatCloudDocQuoteBadge({
      kind: 'server_file',
      path: '@/srv/app/README.md',
      name: 'README.md',
    })).toBe('@/srv/app/README.md');

    expect(getCloudDocQuoteKey({ kind: 'cloud_doc', docId: 'd1', name: 'A.docx' })).toBe('cloud_doc:d1');
    expect(getCloudDocQuoteKey({ kind: 'server_file', path: '/a.pdf', name: 'a.pdf', serverId: 's1' })).toBe('server_file:s1:/a.pdf');
  });

  it('resolves the frontmost open sub-session, falls back to focused/open sub, then main session', () => {
    const stack = new MutableDesktopWindowStack();
    stack.ensureWindow(DESKTOP_WINDOW_IDS.subSession('sub_a'), {
      kind: DESKTOP_WINDOW_KINDS.subSession,
      subId: 'sub_a',
    }, { bringToFront: true });
    stack.ensureWindow(DESKTOP_WINDOW_IDS.subSession('sub_b'), {
      kind: DESKTOP_WINDOW_KINDS.subSession,
      subId: 'sub_b',
    }, { bringToFront: true });
    stack.ensureWindow(DESKTOP_WINDOW_IDS.cloudDocs, {
      kind: DESKTOP_WINDOW_KINDS.cloudDocs,
    }, { bringToFront: true });

    const subSessions = [
      { id: 'sub_a', sessionName: 'deck_sub_a', label: 'A' },
      { id: 'sub_b', sessionName: 'deck_sub_b', label: 'B' },
    ];

    expect(resolveCloudDocQuoteTarget({
      openSubIds: new Set(['sub_a', 'sub_b']),
      stack,
      focusedSubId: 'sub_a',
      subSessions,
      activeSession: 'deck_cd_brain',
    })).toEqual({ kind: 'sub', subId: 'sub_b', sessionName: 'deck_sub_b', label: 'B' });

    // Closed/minimized sub_b must not win over open sub_a
    expect(resolveCloudDocQuoteTarget({
      openSubIds: new Set(['sub_a']),
      stack,
      focusedSubId: 'sub_a',
      subSessions,
      activeSession: 'deck_cd_brain',
    })).toEqual({ kind: 'sub', subId: 'sub_a', sessionName: 'deck_sub_a', label: 'A' });

    // Mobile/no-stack fallback uses openSubIds
    expect(resolveCloudDocQuoteTarget({
      openSubIds: new Set(['sub_b']),
      stack: null,
      focusedSubId: null,
      subSessions,
      activeSession: 'deck_cd_brain',
    })).toEqual({ kind: 'sub', subId: 'sub_b', sessionName: 'deck_sub_b', label: 'B' });

    // No open sub-sessions falls back to main session
    expect(resolveCloudDocQuoteTarget({
      openSubIds: new Set(),
      stack,
      focusedSubId: null,
      subSessions,
      activeSession: 'deck_cd_brain',
    })).toEqual({ kind: 'main', sessionName: 'deck_cd_brain' });

    expect(resolveCloudDocQuoteTarget({
      openSubIds: new Set(),
      stack,
      focusedSubId: null,
      subSessions,
      activeSession: null,
    })).toBeNull();
  });

  it('computes right-half docking geometry with bottom strictly above main session composer', () => {
    const geom1440 = computeRightHalfUnobstructedCloudDocsGeometry({
      workspaceBounds: { x: 240, y: 40, w: 1200, h: 860 },
      composerTopPx: 770,
    });
    expect(geom1440.x).toBeGreaterThanOrEqual(240 + 600);
    expect(geom1440.x + geom1440.w).toBeLessThanOrEqual(240 + 1200);
    expect(geom1440.w).toBeGreaterThanOrEqual(420);
    expect(geom1440.y).toBeGreaterThanOrEqual(40);
    expect(geom1440.y + geom1440.h).toBeLessThanOrEqual(770 - 12);

    // Tight 1024px viewport with sidebar (remaining workspace w = 784, h = 720)
    const geom1024 = computeRightHalfUnobstructedCloudDocsGeometry({
      workspaceBounds: { x: 240, y: 40, w: 784, h: 720 },
      composerTopPx: 640,
      minW: 420,
      minH: 360,
    });
    expect(geom1024.w).toBeGreaterThanOrEqual(420);
    expect(geom1024.x + geom1024.w).toBeLessThanOrEqual(240 + 784);
    expect(geom1024.y + geom1024.h).toBeLessThanOrEqual(640 - 12);
    expect(geom1024.h).toBeGreaterThanOrEqual(360);
  });

  it('desktop main-session quote exits maximize, docks Cloud Docs to right half with bottom above composer, and focuses composer', () => {
    const controlsWrapper = document.createElement('div');
    controlsWrapper.className = 'controls-wrapper';
    controlsWrapper.getBoundingClientRect = () => ({
      x: 240,
      y: 780,
      top: 780,
      bottom: 890,
      left: 240,
      right: 1440,
      width: 1200,
      height: 110,
      toJSON: () => ({}),
    });
    const inputEl = document.createElement('div');
    inputEl.textContent = 'Review';
    controlsWrapper.appendChild(inputEl);
    document.body.appendChild(controlsWrapper);

    const setDesktopCloudDocsMaximized = vi.fn();
    const requestCloudDocsGeometry = vi.fn();
    const bringSubToFront = vi.fn();
    const setShowCloudDocs = vi.fn();
    const focusComposer = vi.fn();
    const appendPendingPrefill = vi.fn();

    try {
      const dest = executeCloudDocQuote({
        target: { kind: 'cloud_doc', docId: 'doc_main', name: 'Architecture.md' },
        openSubIds: new Set(),
        stack: null,
        focusedSubId: null,
        subSessions: [],
        activeSession: 'deck_cd_brain',
        isMobile: false,
        showCloudDocs: true,
        getInputElement: (name) => (name === 'deck_cd_brain' ? inputEl : null),
        getWorkspaceBounds: () => ({ x: 240, y: 40, w: 1200, h: 860 }),
        bringSubToFront,
        setShowCloudDocs,
        setDesktopCloudDocsMaximized,
        requestCloudDocsGeometry,
        appendComposerText: (el, text) => {
          el.textContent = `${el.textContent ?? ''}${text}`;
        },
        focusComposer,
        appendPendingPrefill,
        scheduleFrame: (cb) => cb(),
      });

      expect(dest).toEqual({ kind: 'main', sessionName: 'deck_cd_brain' });
      expect(setDesktopCloudDocsMaximized).toHaveBeenCalledWith(false);
      expect(requestCloudDocsGeometry).toHaveBeenCalledTimes(1);
      const geom = requestCloudDocsGeometry.mock.calls[0][0];
      expect(geom.x).toBeGreaterThanOrEqual(240 + 600);
      expect(geom.x + geom.w).toBeLessThanOrEqual(240 + 1200);
      expect(geom.y + geom.h).toBeLessThanOrEqual(780 - 12);
      expect(setShowCloudDocs).not.toHaveBeenCalled();
      expect(bringSubToFront).not.toHaveBeenCalled();
      expect(inputEl.textContent).toBe('Review [CloudDoc: Architecture.md | id=doc_main] ');
      expect(focusComposer).toHaveBeenCalledWith(inputEl);
      expect(appendPendingPrefill).not.toHaveBeenCalled();
    } finally {
      controlsWrapper.remove();
    }
  });

  it('desktop sub-session quote raises sub-session without undocking Cloud Docs, and mobile hides Cloud Docs', () => {
    const stack = new MutableDesktopWindowStack();
    stack.ensureWindow(DESKTOP_WINDOW_IDS.subSession('sub_2'), {
      kind: DESKTOP_WINDOW_KINDS.subSession,
      subId: 'sub_2',
    }, { bringToFront: true });

    const bringSubToFront = vi.fn();
    const setShowCloudDocs = vi.fn();
    const setDesktopCloudDocsMaximized = vi.fn();
    const requestCloudDocsGeometry = vi.fn();
    let pending = '';

    const desktopSubDest = executeCloudDocQuote({
      target: { kind: 'server_file', path: '/srv/a.txt', name: 'a.txt' },
      openSubIds: new Set(['sub_2']),
      stack,
      focusedSubId: null,
      subSessions: [{ id: 'sub_2', sessionName: 'deck_sub_2', label: 'Worker' }],
      activeSession: 'deck_cd_brain',
      isMobile: false,
      showCloudDocs: true,
      getInputElement: () => null,
      getWorkspaceBounds: () => ({ x: 0, y: 0, w: 1200, h: 800 }),
      bringSubToFront,
      setShowCloudDocs,
      setDesktopCloudDocsMaximized,
      requestCloudDocsGeometry,
      appendComposerText: vi.fn(),
      focusComposer: vi.fn(),
      appendPendingPrefill: (_name, text) => {
        pending = mergeCloudDocQuoteText(pending, text);
      },
      scheduleFrame: (cb) => cb(),
    });

    expect(desktopSubDest).toEqual({ kind: 'sub', subId: 'sub_2', sessionName: 'deck_sub_2', label: 'Worker' });
    expect(bringSubToFront).toHaveBeenCalledWith('sub_2');
    expect(setDesktopCloudDocsMaximized).not.toHaveBeenCalled();
    expect(requestCloudDocsGeometry).not.toHaveBeenCalled();
    expect(setShowCloudDocs).not.toHaveBeenCalled();
    expect(pending).toBe('@/srv/a.txt ');

    executeCloudDocQuote({
      target: { kind: 'cloud_doc', docId: 'doc_m', name: 'M.docx' },
      openSubIds: new Set(),
      stack: null,
      focusedSubId: null,
      subSessions: [],
      activeSession: 'deck_cd_brain',
      isMobile: true,
      showCloudDocs: true,
      getInputElement: () => null,
      getWorkspaceBounds: () => null,
      bringSubToFront,
      setShowCloudDocs,
      setDesktopCloudDocsMaximized,
      requestCloudDocsGeometry,
      appendComposerText: vi.fn(),
      focusComposer: vi.fn(),
      appendPendingPrefill: (_name, text) => {
        pending = mergeCloudDocQuoteText(pending, text);
      },
    });
    expect(setShowCloudDocs).toHaveBeenCalledWith(false);
    expect(pending).toBe('@/srv/a.txt [CloudDoc: M.docx | id=doc_m] ');
  });

  it('handles standalone BroadcastChannel quote flow into desktop main session unmaximize and dock', () => {
    const listeners = new Map<string, Set<(ev: { data: unknown }) => void>>();
    class FakeBroadcastChannel {
      name: string;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      private ownListeners = new Set<(ev: { data: unknown }) => void>();
      constructor(name: string) {
        this.name = name;
        if (!listeners.has(name)) listeners.set(name, new Set());
      }
      addEventListener(type: string, fn: (ev: { data: unknown }) => void) {
        if (type !== 'message') return;
        this.ownListeners.add(fn);
        listeners.get(this.name)?.add(fn);
      }
      removeEventListener(type: string, fn: (ev: { data: unknown }) => void) {
        if (type !== 'message') return;
        this.ownListeners.delete(fn);
        listeners.get(this.name)?.delete(fn);
      }
      postMessage(data: unknown) {
        for (const fn of listeners.get(this.name) ?? []) {
          fn({ data });
        }
      }
      close() {
        for (const fn of this.ownListeners) {
          listeners.get(this.name)?.delete(fn);
        }
        this.ownListeners.clear();
      }
    }

    const prevBC = globalThis.BroadcastChannel;
    (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = FakeBroadcastChannel;

    const setDesktopCloudDocsMaximized = vi.fn();
    const requestCloudDocsGeometry = vi.fn();
    const receivedPrefills: string[] = [];

    const unsubscribe = subscribeCloudDocQuotes((target) => {
      executeCloudDocQuote({
        target,
        openSubIds: new Set(),
        stack: null,
        focusedSubId: null,
        subSessions: [],
        activeSession: 'deck_cd_brain',
        isMobile: false,
        showCloudDocs: true,
        getInputElement: () => null,
        getWorkspaceBounds: () => ({ x: 0, y: 0, w: 1280, h: 800 }),
        bringSubToFront: vi.fn(),
        setShowCloudDocs: vi.fn(),
        setDesktopCloudDocsMaximized,
        requestCloudDocsGeometry,
        appendComposerText: vi.fn(),
        focusComposer: vi.fn(),
        appendPendingPrefill: (_name, text) => receivedPrefills.push(text),
      });
    });

    try {
      const sent = publishCloudDocQuote({ kind: 'cloud_doc', docId: 'doc_bc', name: 'Popup.xlsx' });
      expect(sent).toBe(true);
      expect(setDesktopCloudDocsMaximized).toHaveBeenCalledWith(false);
      expect(requestCloudDocsGeometry).toHaveBeenCalledTimes(1);
      const geom = requestCloudDocsGeometry.mock.calls[0][0];
      expect(geom.x).toBeGreaterThanOrEqual(640);
      expect(geom.y + geom.h).toBeLessThanOrEqual(800 - 140);
      expect(receivedPrefills).toEqual(['[CloudDoc: Popup.xlsx | id=doc_bc] ']);
    } finally {
      unsubscribe();
      if (prevBC === undefined) delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
      else (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = prevBC;
    }
  });

  it('parses [CloudDoc: ...] quote tags, bare/prefixed cdoc IDs, and filenames paired with cdoc IDs', () => {
    expect(parseCloudDocQuoteTag('[CloudDoc: 无标题表格.xlsx | id=cdoc_503c1c6e391e458b9e56]')).toEqual({
      name: '无标题表格.xlsx',
      docId: 'cdoc_503c1c6e391e458b9e56',
    });
    expect(parseCloudDocQuoteTag('[CloudDoc: empty | id=]')).toBeNull();

    expect(extractCloudDocIdToken('cdoc_503c1c6e391e458b9e56')).toEqual({
      docId: 'cdoc_503c1c6e391e458b9e56',
      raw: 'cdoc_503c1c6e391e458b9e56',
    });
    expect(extractCloudDocIdToken('id=cdoc_503c1c6e391e458b9e56')).toEqual({
      docId: 'cdoc_503c1c6e391e458b9e56',
      raw: 'id=cdoc_503c1c6e391e458b9e56',
    });
    expect(extractCloudDocIdToken('cdoc_abc')).toBeNull();
    expect(extractCloudDocIdToken('local.xlsx')).toBeNull();

    expect(findPairedCloudDocIdInTrailingText('（id=cdoc_503c1c6e391e458b9e56，版本 v2）')).toBe('cdoc_503c1c6e391e458b9e56');
    expect(findPairedCloudDocIdInTrailingText(' (cdoc_503c1c6e391e458b9e56)')).toBe('cdoc_503c1c6e391e458b9e56');
    expect(findPairedCloudDocIdInTrailingText('\n(id=cdoc_503c1c6e391e458b9e56)')).toBeNull();
    expect(findPairedCloudDocIdInTrailingText('，这是普通说明文字')).toBeNull();

    expect(
      splitTextByCloudDocQuoteTags('请看 [CloudDoc: 无标题表格.xlsx | id=cdoc_503c1c6e391e458b9e56] 内容'),
    ).toMatchObject([
      { type: 'text', value: '请看 ' },
      { type: 'cloud_doc', value: '[CloudDoc: 无标题表格.xlsx | id=cdoc_503c1c6e391e458b9e56]', label: '无标题表格.xlsx', docId: 'cdoc_503c1c6e391e458b9e56', kind: 'quote' },
      { type: 'text', value: ' 内容' },
    ]);

    expect(
      splitPlainTextByCloudDocIds('已改名为 芝加哥机房配件箱设备清单.xlsx（id=cdoc_503c1c6e391e458b9e56，版本 v2）完成'),
    ).toMatchObject([
      { type: 'text', value: '已改名为 ' },
      { type: 'cloud_doc', value: '芝加哥机房配件箱设备清单.xlsx', docId: 'cdoc_503c1c6e391e458b9e56', label: '芝加哥机房配件箱设备清单.xlsx', kind: 'paired_file' },
      { type: 'text', value: '（' },
      { type: 'cloud_doc', value: 'id=cdoc_503c1c6e391e458b9e56', docId: 'cdoc_503c1c6e391e458b9e56', label: 'id=cdoc_503c1c6e391e458b9e56', kind: 'id' },
      { type: 'text', value: '，版本 v2）完成' },
    ]);

    // Unpaired ordinary filenames stay plain text
    expect(splitPlainTextByCloudDocIds('请检查 budget.xlsx 与 notes.docx')).toEqual([
      { type: 'text', value: '请检查 budget.xlsx 与 notes.docx', start: 0, end: 28 },
    ]);
  });

  it('round-trips shared formatCloudDocCitation output through parseCloudDocQuoteTag and splitTextByCloudDocQuoteTags for extreme names', () => {
    const cases: Array<{ rawName: string; docId: string; expectedName: string }> = [
      { rawName: '冬日傍晚的一杯热茶.xlsx', docId: 'cdoc_e9d1465bcd3b44d988ee', expectedName: '冬日傍晚的一杯热茶.xlsx' },
      { rawName: 'Q4 Report (Final) v2.docx', docId: 'cdoc_abc12345', expectedName: 'Q4 Report (Final) v2.docx' },
      { rawName: 'Sales | 2026 ] Sheet\r\n\t.xlsx', docId: 'cdoc_edge_999', expectedName: 'Sales 2026 Sheet .xlsx' },
      { rawName: '   ', docId: 'cdoc_empty_name', expectedName: 'Untitled' },
    ];

    for (const item of cases) {
      const citation = formatCloudDocCitation(item.rawName, item.docId);
      expect(parseCloudDocQuoteTag(citation)).toEqual({
        docId: item.docId,
        name: item.expectedName,
      });
      const segments = splitTextByCloudDocQuoteTags(`第 2 轮已重命名为 ${citation} 并补充数据。`);
      expect(segments).toMatchObject([
        { type: 'text', value: '第 2 轮已重命名为 ' },
        { type: 'cloud_doc', docId: item.docId, label: item.expectedName, kind: 'quote', value: citation },
        { type: 'text', value: ' 并补充数据。' },
      ]);
    }
  });

  it('scans unclosed and whitespace-padded [CloudDoc: tags linearly without backtracking', () => {
    const trailing = '[CloudDoc: ok.md | id=cdoc_ok1]';
    const unclosedSpaces = `[CloudDoc:${' '.repeat(4000)} tail`;
    const startedAt = performance.now();
    const unclosedSegs = splitTextByCloudDocQuoteTags(unclosedSpaces);
    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs).toBeLessThan(200);
    expect(unclosedSegs).toEqual([
      { type: 'text', value: unclosedSpaces, start: 0, end: unclosedSpaces.length },
    ]);

    const nameWithSpacesThenValid = `[CloudDoc: x${' '.repeat(4000)} ${trailing}`;
    const validSegs = splitTextByCloudDocQuoteTags(nameWithSpacesThenValid);
    expect(validSegs).toEqual([
      {
        type: 'text',
        value: `[CloudDoc: x${' '.repeat(4000)} `,
        start: 0,
        end: `[CloudDoc: x${' '.repeat(4000)} `.length,
      },
      {
        type: 'cloud_doc',
        value: trailing,
        start: `[CloudDoc: x${' '.repeat(4000)} `.length,
        end: nameWithSpacesThenValid.length,
        docId: 'cdoc_ok1',
        label: 'ok.md',
        kind: 'quote',
      },
    ]);

    // Filename with `[` and `;;(alias)` and trailing spaces before `|`
    const trickyName = 'R&D [Draft ;;(prod) 方案.docx';
    const trickyTag = `[CloudDoc: ${trickyName}   | id=cdoc_tricky1]`;
    expect(scanCloudDocQuoteTagAt(trickyTag, 0)).toEqual({
      matched: true,
      end: trickyTag.length,
      docId: 'cdoc_tricky1',
      name: trickyName,
      nextScanFrom: trickyTag.length,
    });
    expect(parseCloudDocQuoteTag(trickyTag)).toEqual({
      docId: 'cdoc_tricky1',
      name: trickyName,
    });
    expect(splitTextByCloudDocQuoteTags(`看 ${trickyTag} 和 ;;(prod)`)).toMatchObject([
      { type: 'text', value: '看 ' },
      { type: 'cloud_doc', docId: 'cdoc_tricky1', label: trickyName, value: trickyTag, kind: 'quote' },
      { type: 'text', value: ' 和 ;;(prod)' },
    ]);

    // Trailing whitespace past the 300-char name cap before `|` still matches
    const longName = 'a'.repeat(295);
    const paddedLong = `[CloudDoc: ${longName}${' '.repeat(12)}| id=cdoc_long1]`;
    expect(parseCloudDocQuoteTag(paddedLong)).toEqual({
      docId: 'cdoc_long1',
      name: longName,
    });

    // Valid filenames literally containing `[CloudDoc:` (middle or start) round-trip intact
    const embeddedPrefixCases = [
      { rawName: 'ref [CloudDoc: inner.md', docId: 'cdoc_outer1' },
      { rawName: '[CloudDoc: leading.md', docId: 'cdoc_lead1' },
    ];
    for (const tc of embeddedPrefixCases) {
      const citation = formatCloudDocCitation(tc.rawName, tc.docId);
      expect(parseCloudDocQuoteTag(citation)).toEqual({
        docId: tc.docId,
        name: tc.rawName,
      });
      expect(splitTextByCloudDocQuoteTags(`看 ${citation} 结束`)).toEqual([
        { type: 'text', value: '看 ', start: 0, end: 2 },
        {
          type: 'cloud_doc',
          value: citation,
          start: 2,
          end: 2 + citation.length,
          docId: tc.docId,
          label: tc.rawName,
          kind: 'quote',
        },
        { type: 'text', value: ' 结束', start: 2 + citation.length, end: 2 + citation.length + 3 },
      ]);
    }

    // Overlong unclosed outer `[CloudDoc:` still falls back to a valid nested `[CloudDoc:]`
    const overlongOuter = `[CloudDoc: ${'a'.repeat(305)} ${trailing}`;
    expect(splitTextByCloudDocQuoteTags(overlongOuter)).toEqual([
      { type: 'text', value: `[CloudDoc: ${'a'.repeat(305)} `, start: 0, end: overlongOuter.length - trailing.length },
      {
        type: 'cloud_doc',
        value: trailing,
        start: overlongOuter.length - trailing.length,
        end: overlongOuter.length,
        docId: 'cdoc_ok1',
        label: 'ok.md',
        kind: 'quote',
      },
    ]);

    // Repeated unclosed prefixes + huge whitespace run stays linear and matches canonical regex semantics
    const repeatedPureWs = `${'[CloudDoc: '.repeat(100)}${' '.repeat(4000)}${trailing}`;
    const repPureStart = performance.now();
    const repPureSegs = splitTextByCloudDocQuoteTags(repeatedPureWs);
    expect(performance.now() - repPureStart).toBeLessThan(200);
    expect(repPureSegs).toHaveLength(2);
    expect(repPureSegs[1]).toMatchObject({
      type: 'cloud_doc',
      docId: 'cdoc_ok1',
      label: '[CloudDoc: ok.md',
      start: 99 * '[CloudDoc: '.length,
      end: repeatedPureWs.length,
    });

    const repeatedUnclosed = `${'[CloudDoc: '.repeat(100)}x${' '.repeat(4000)}${trailing}`;
    const repStart = performance.now();
    const repSegs = splitTextByCloudDocQuoteTags(repeatedUnclosed);
    expect(performance.now() - repStart).toBeLessThan(200);
    expect(repSegs).toHaveLength(2);
    expect(repSegs[1]).toMatchObject({ type: 'cloud_doc', docId: 'cdoc_ok1', label: 'ok.md', value: trailing });

    // Unclosed outer prefix followed by a valid tag whose name has long leading whitespace
    for (const padLen of [512, 1200]) {
      const paddedValid = `[CloudDoc:${' '.repeat(padLen)}ok.md | id=cdoc_pad${padLen}]`;
      expect(parseCloudDocQuoteTag(paddedValid)).toEqual({
        docId: `cdoc_pad${padLen}`,
        name: 'ok.md',
      });
      const withOuter = `[CloudDoc: x ${paddedValid}`;
      const startMs = performance.now();
      const segs = splitTextByCloudDocQuoteTags(withOuter);
      expect(performance.now() - startMs).toBeLessThan(200);
      expect(segs).toEqual([
        { type: 'text', value: '[CloudDoc: x ', start: 0, end: '[CloudDoc: x '.length },
        {
          type: 'cloud_doc',
          value: paddedValid,
          start: '[CloudDoc: x '.length,
          end: withOuter.length,
          docId: `cdoc_pad${padLen}`,
          label: 'ok.md',
          kind: 'quote',
        },
      ]);

      // Multiple unclosed candidates before long-leading-whitespace valid tag
      const multiOuter = `[CloudDoc: a [CloudDoc: b ${paddedValid}`;
      const multiSegs = splitTextByCloudDocQuoteTags(multiOuter);
      expect(multiSegs).toEqual([
        { type: 'text', value: '[CloudDoc: a [CloudDoc: b ', start: 0, end: '[CloudDoc: a [CloudDoc: b '.length },
        {
          type: 'cloud_doc',
          value: paddedValid,
          start: '[CloudDoc: a [CloudDoc: b '.length,
          end: multiOuter.length,
          docId: `cdoc_pad${padLen}`,
          label: 'ok.md',
          kind: 'quote',
        },
      ]);

      // Same shape without closing `]` stays plain text in linear time
      const multiUnclosed = `[CloudDoc: a [CloudDoc: b [CloudDoc:${' '.repeat(padLen)}ok.md | id=cdoc_pad${padLen}`;
      const unclosedStart = performance.now();
      expect(splitTextByCloudDocQuoteTags(multiUnclosed)).toEqual([
        { type: 'text', value: multiUnclosed, start: 0, end: multiUnclosed.length },
      ]);
      expect(performance.now() - unclosedStart).toBeLessThan(200);
    }

    // 100 repeated unclosed prefixes before a long-leading-whitespace valid tag stays linear
    const manyBeforePadded = `${'[CloudDoc: x '.repeat(100)}[CloudDoc:${' '.repeat(2000)}ok.md | id=cdoc_many1]`;
    const manyStart = performance.now();
    const manySegs = splitTextByCloudDocQuoteTags(manyBeforePadded);
    expect(performance.now() - manyStart).toBeLessThan(200);
    expect(manySegs).toHaveLength(2);
    expect(manySegs[1]).toMatchObject({ type: 'cloud_doc', docId: 'cdoc_many1', label: 'ok.md' });
  });

  it('preserves exact semantics for repeated prefixes, missing pipe, >300-char padded names, and nested prefix names', () => {
    // 1. Repeated prefixes before a valid tag
    const repeatedThenValid = `${'[CloudDoc: '.repeat(10_000)}[CloudDoc: a.pdf | id=cdoc_1]`;
    const t0 = performance.now();
    const segs1 = splitTextByCloudDocQuoteTags(repeatedThenValid);
    expect(performance.now() - t0).toBeLessThan(50);
    expect(segs1).toHaveLength(2);
    expect(segs1[1]).toMatchObject({
      type: 'cloud_doc',
      docId: 'cdoc_1',
      label: `${'[CloudDoc: '.repeat(26)}a.pdf`,
    });

    // 2. Completely without any `|`
    const noPipe = '[CloudDoc: '.repeat(10_000);
    const t1 = performance.now();
    expect(splitTextByCloudDocQuoteTags(noPipe)).toEqual([
      { type: 'text', value: noPipe, start: 0, end: noPipe.length },
    ]);
    expect(performance.now() - t1).toBeLessThan(50);

    // 3. Exact 300-char name with trailing whitespace before `|` matches; 301-char name fails
    const name300 = 'a'.repeat(300);
    const padded300 = `[CloudDoc: ${name300}${' '.repeat(50)}| id=cdoc_2]`;
    expect(splitTextByCloudDocQuoteTags(padded300)).toEqual([
      {
        type: 'cloud_doc',
        value: padded300,
        start: 0,
        end: padded300.length,
        docId: 'cdoc_2',
        label: name300,
        kind: 'quote',
      },
    ]);
    const padded301 = `[CloudDoc: ${'a'.repeat(301)}${' '.repeat(50)}| id=cdoc_2]`;
    expect(splitTextByCloudDocQuoteTags(padded301)).toEqual([
      { type: 'text', value: padded301, start: 0, end: padded301.length },
    ]);

    // 4. Nested `[CloudDoc: ` inside name followed immediately by `| id=cdoc_3]`
    const nestedName = '[CloudDoc: prefix [CloudDoc: inner | id=cdoc_3]';
    expect(splitTextByCloudDocQuoteTags(nestedName)).toEqual([
      {
        type: 'cloud_doc',
        value: nestedName,
        start: 0,
        end: nestedName.length,
        docId: 'cdoc_3',
        label: 'prefix [CloudDoc: inner',
        kind: 'quote',
      },
    ]);
  });

  it('keeps uncached scanCloudDocQuoteTagAt linear on short tags before huge tails (no-pipe and valid no-newline)', () => {
    const count = 20_000;
    const prefix = '[CloudDoc: x] ';
    const noPipeText = `${prefix.repeat(count)}${'z'.repeat(32 * count)}`;
    const tNoPipe = performance.now();
    let misses = 0;
    for (let i = 0; i < count; i += 1) {
      const res = scanCloudDocQuoteTagAt(noPipeText.slice(i * prefix.length), 0);
      if (!res.matched) misses += 1;
    }
    const noPipeMs = performance.now() - tNoPipe;
    expect(misses).toBe(count);
    // Linear path stays well under 400ms even under V8 coverage instrumentation; quadratic rescan takes multiple seconds.
    expect(noPipeMs).toBeLessThan(400);

    const validTag = '[CloudDoc: a.pdf | id=cdoc_1] ';
    const validNoNewlineText = validTag.repeat(count);
    const tValid = performance.now();
    let hits = 0;
    for (let i = 0; i < count; i += 1) {
      const res = scanCloudDocQuoteTagAt(validNoNewlineText.slice(i * validTag.length), 0);
      if (res.matched && res.docId === 'cdoc_1') hits += 1;
    }
    const validMs = performance.now() - tValid;
    expect(hits).toBe(count);
    expect(validMs).toBeLessThan(400);
  });
});
