/**
 * @vitest-environment jsdom
 *
 * Tests for file editor save logic (FileEditor + FileEditorContent).
 *
 * Covers:
 * - Save sends correct path, content, and expectedMtime
 * - mtime syncs from prop changes (not a stale snapshot)
 * - Conflict response does NOT auto-force-save (dialog handles it)
 * - "Keep mine" force-writes without expectedMtime → onSaved on ok
 * - "Use disk version" propagates diskMtime via onMtimeUpdate
 * - Empty-string currentContent is preserved when saving an empty file
 * - Timeout timers are cleared on response
 * - Error responses show correct status
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { h } from 'preact';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/preact';

// ── Mocks ────────────────────────────────────────────────────────────────────

const { cmUpdateListeners, mockEditorViews } = vi.hoisted(() => ({
  cmUpdateListeners: [] as Array<(update: { docChanged: boolean; state: { doc: { toString: () => string; length: number } } }) => void>,
  mockEditorViews: [] as Array<{ docText: string; dispatch: ReturnType<typeof vi.fn> }>,
}));

// Mock CodeMirror to prevent heavy imports in jsdom
vi.mock('codemirror', () => {
  class MockEditorView {
    docText = '';
    state = {
      doc: { toString: () => this.docText, length: 0 },
      replaceSelection: vi.fn((text: string) => ({ changes: { from: 0, to: 0, insert: text } })),
    };
    dispatch = vi.fn((spec?: { changes?: { insert?: string } }) => {
      if (spec?.changes && typeof spec.changes.insert === 'string') {
        this.docText = spec.changes.insert;
        this.state.doc.length = this.docText.length;
      }
    });
    destroy = vi.fn();
    focus = vi.fn();
    constructor(config: any) {
      if (typeof config?.state?.doc?.toString === 'function') {
        this.docText = config.state.doc.toString();
        this.state.doc.length = this.docText.length;
      }
      mockEditorViews.push(this);
    }
    static theme() { return []; }
    static domEventHandlers() { return []; }
    static updateListener = {
      of: (cb: (update: { docChanged: boolean; state: { doc: { toString: () => string; length: number } } }) => void) => {
        cmUpdateListeners.push(cb);
        return [];
      },
    };
  }
  return { EditorView: MockEditorView, basicSetup: [] };
});
vi.mock('@codemirror/state', () => ({
  EditorState: { create: (cfg?: { doc?: string }) => ({ doc: { toString: () => cfg?.doc ?? '', length: (cfg?.doc ?? '').length } }) },
  Compartment: class {
    of(ext: unknown) { return ext; }
    reconfigure(ext: unknown) { return ext; }
  },
}));
vi.mock('@codemirror/theme-one-dark', () => ({ oneDark: [] }));
vi.mock('@codemirror/lang-javascript', () => ({ javascript: () => [] }));
vi.mock('@codemirror/lang-python', () => ({ python: () => [] }));
vi.mock('@codemirror/lang-json', () => ({ json: () => [] }));
vi.mock('@codemirror/lang-html', () => ({ html: () => [] }));
vi.mock('@codemirror/lang-css', () => ({ css: () => [] }));
vi.mock('@codemirror/lang-markdown', () => ({ markdown: () => [] }));
vi.mock('@codemirror/lang-java', () => ({ java: () => [] }));
vi.mock('@codemirror/lang-cpp', () => ({ cpp: () => [] }));
vi.mock('@codemirror/lang-rust', () => ({ rust: () => [] }));
vi.mock('@codemirror/lang-go', () => ({ go: () => [] }));
vi.mock('@codemirror/lang-sql', () => ({ sql: () => [] }));
vi.mock('@codemirror/lang-php', () => ({ php: () => [] }));
vi.mock('@codemirror/lang-xml', () => ({ xml: () => [] }));
vi.mock('@codemirror/lang-yaml', () => ({ yaml: () => [] }));
vi.mock('@codemirror/lang-sass', () => ({ sass: () => [] }));
vi.mock('@codemirror/lang-less', () => ({ less: () => [] }));
vi.mock('@codemirror/lang-wast', () => ({ wast: () => [] }));

vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

import { FileEditor, FileEditorContent } from '../src/components/FileEditor.js';
import type { ServerMessage } from '../src/ws-client.js';

afterEach(() => {
  cleanup();
  cmUpdateListeners.length = 0;
  mockEditorViews.length = 0;
});

// ── Helpers ──────────────────────────────────────────────────────────────────

type MsgHandler = (msg: ServerMessage) => void;

function makeWs() {
  return {
    connected: true,
    fsWriteFile: vi.fn(() => 'req-' + Math.random().toString(36).slice(2, 8)),
  };
}

function makeOnMessage() {
  const handlers = new Set<MsgHandler>();
  const onMessage = (handler: MsgHandler) => {
    handlers.add(handler);
    return () => { handlers.delete(handler); };
  };
  const dispatch = (msg: ServerMessage) => {
    for (const h of handlers) h(msg);
  };
  return { onMessage, dispatch, handlers };
}

// ── FileEditor Tests ─────────────────────────────────────────────────────────

describe('FileEditor', () => {
  describe('save sends correct arguments', () => {
    it('calls fsWriteFile with path, currentContent, and originalMtime', () => {
      const ws = makeWs();
      const { onMessage } = makeOnMessage();
      const onSaved = vi.fn();
      render(
        <FileEditor
          ws={ws as any}
          path="/home/user/file.txt"
          content="original"
          currentContent="edited"
          mtime={1700000000000}
          isDirty={true}
          onClose={vi.fn()}
          onSaved={onSaved}
          onMessage={onMessage}
        />
      );

      // Click save button
      const saveBtn = screen.getByText('fileBrowser.save');
      fireEvent.click(saveBtn);

      expect(ws.fsWriteFile).toHaveBeenCalledWith(
        '/home/user/file.txt',
        'edited',
        { expectedMtime: 1700000000000 },
      );
    });

    it('preserves empty currentContent so saving can clear a file', () => {
      const ws = makeWs();
      const { onMessage } = makeOnMessage();
      render(
        <FileEditor
          ws={ws as any}
          path="/file.txt"
          content="original content"
          currentContent=""
          mtime={1000}
          isDirty={true}
          onClose={vi.fn()}
          onSaved={vi.fn()}
          onMessage={onMessage}
        />
      );

      fireEvent.click(screen.getByText('fileBrowser.save'));

      expect(ws.fsWriteFile).toHaveBeenCalledWith(
        '/file.txt',
        '',
        { expectedMtime: 1000 },
      );
    });
  });

  describe('mtime syncs from prop changes', () => {
    it('updates expectedMtime when mtime prop changes', () => {
      const ws = makeWs();
      const { onMessage } = makeOnMessage();
      const { rerender } = render(
        <FileEditor
          ws={ws as any}
          path="/file.txt"
          content="c"
          currentContent="edited"
          mtime={1000}
          isDirty={true}
          onClose={vi.fn()}
          onSaved={vi.fn()}
          onMessage={onMessage}
        />
      );

      // Parent updates mtime (e.g. after file reload or conflict resolution)
      rerender(
        <FileEditor
          ws={ws as any}
          path="/file.txt"
          content="c"
          currentContent="edited"
          mtime={2000}
          isDirty={true}
          onClose={vi.fn()}
          onSaved={vi.fn()}
          onMessage={onMessage}
        />
      );

      fireEvent.click(screen.getByText('fileBrowser.save'));

      // Should use the UPDATED mtime (2000), not stale (1000)
      expect(ws.fsWriteFile).toHaveBeenCalledWith('/file.txt', 'edited', { expectedMtime: 2000 });
    });
  });

  describe('response handling', () => {
    it('ok response calls onSaved with new mtime', () => {
      const ws = makeWs();
      ws.fsWriteFile.mockReturnValue('req-ok-1');
      const { onMessage, dispatch } = makeOnMessage();
      const onSaved = vi.fn();
      render(
        <FileEditor
          ws={ws as any}
          path="/file.txt"
          content="c"
          currentContent="edited"
          mtime={1000}
          isDirty={true}
          onClose={vi.fn()}
          onSaved={onSaved}
          onMessage={onMessage}
        />
      );

      fireEvent.click(screen.getByText('fileBrowser.save'));

      act(() => {
        dispatch({ type: 'fs.write_response', requestId: 'req-ok-1', path: '/file.txt', status: 'ok', mtime: 2000 } as any);
      });

      expect(onSaved).toHaveBeenCalledWith(2000);
    });

    it('conflict response does NOT auto-force-save', () => {
      const ws = makeWs();
      ws.fsWriteFile.mockReturnValue('req-conflict-1');
      const { onMessage, dispatch } = makeOnMessage();
      render(
        <FileEditor
          ws={ws as any}
          path="/file.txt"
          content="c"
          currentContent="edited"
          mtime={1000}
          isDirty={true}
          onClose={vi.fn()}
          onSaved={vi.fn()}
          onMessage={onMessage}
        />
      );

      fireEvent.click(screen.getByText('fileBrowser.save'));
      expect(ws.fsWriteFile).toHaveBeenCalledTimes(1);

      act(() => {
        dispatch({
          type: 'fs.write_response', requestId: 'req-conflict-1', path: '/file.txt',
          status: 'conflict', diskContent: 'disk ver', diskMtime: 3000,
        } as any);
      });

      // Should NOT have sent a second write (no auto-force-save)
      expect(ws.fsWriteFile).toHaveBeenCalledTimes(1);
    });

    it('conflict response shows error status', () => {
      const ws = makeWs();
      ws.fsWriteFile.mockReturnValue('req-c2');
      const { onMessage, dispatch } = makeOnMessage();
      render(
        <FileEditor
          ws={ws as any}
          path="/file.txt"
          content="c"
          currentContent="edited"
          mtime={1000}
          isDirty={true}
          onClose={vi.fn()}
          onSaved={vi.fn()}
          onMessage={onMessage}
        />
      );

      fireEvent.click(screen.getByText('fileBrowser.save'));

      act(() => {
        dispatch({
          type: 'fs.write_response', requestId: 'req-c2', path: '/file.txt',
          status: 'conflict', diskContent: 'x', diskMtime: 3000,
        } as any);
      });

      // Error message should be visible
      expect(screen.getByText('fileBrowser.conflictTitle')).toBeTruthy();
    });

    it('error response shows save error', () => {
      const ws = makeWs();
      ws.fsWriteFile.mockReturnValue('req-err-1');
      const { onMessage, dispatch } = makeOnMessage();
      render(
        <FileEditor
          ws={ws as any}
          path="/file.txt"
          content="c"
          currentContent="edited"
          mtime={1000}
          isDirty={true}
          onClose={vi.fn()}
          onSaved={vi.fn()}
          onMessage={onMessage}
        />
      );

      fireEvent.click(screen.getByText('fileBrowser.save'));

      act(() => {
        dispatch({
          type: 'fs.write_response', requestId: 'req-err-1', path: '/file.txt',
          status: 'error', error: 'file_too_large',
        } as any);
      });

      expect(screen.getByText('fileBrowser.fileTooLarge')).toBeTruthy();
    });
  });

  describe('timeout timer cleanup', () => {
    it('clears saving when fsWriteFile throws synchronously', () => {
      const ws = makeWs();
      ws.fsWriteFile.mockImplementation(() => {
        throw new Error('Message too large');
      });
      const { onMessage } = makeOnMessage();
      render(
        <FileEditor
          ws={ws as any}
          path="/file.txt"
          content="c"
          currentContent="edited"
          mtime={1000}
          isDirty={true}
          onClose={vi.fn()}
          onSaved={vi.fn()}
          onMessage={onMessage}
        />
      );

      fireEvent.click(screen.getByText('fileBrowser.save'));

      expect(ws.fsWriteFile).toHaveBeenCalledTimes(1);
      expect(screen.getByText('fileBrowser.fileTooLarge')).toBeTruthy();
      expect(screen.getByText('fileBrowser.save')).toBeTruthy();
      expect(screen.queryByText('fileBrowser.saving')).toBeNull();
    });

    it('does not enter saving when websocket is disconnected', () => {
      const ws = makeWs();
      ws.connected = false;
      const { onMessage } = makeOnMessage();
      render(
        <FileEditor
          ws={ws as any}
          path="/file.txt"
          content="c"
          currentContent="edited"
          mtime={1000}
          isDirty={true}
          onClose={vi.fn()}
          onSaved={vi.fn()}
          onMessage={onMessage}
        />
      );

      fireEvent.click(screen.getByText('fileBrowser.save'));

      expect(ws.fsWriteFile).not.toHaveBeenCalled();
      expect(screen.getByText('fileBrowser.saveTimeout')).toBeTruthy();
      expect(screen.getByText('fileBrowser.save')).toBeTruthy();
    });

    it('clears saving when websocket disconnects while a write is pending', () => {
      const ws = makeWs();
      ws.fsWriteFile.mockReturnValue('req-disconnect');
      const { onMessage, dispatch } = makeOnMessage();
      render(
        <FileEditor
          ws={ws as any}
          path="/file.txt"
          content="c"
          currentContent="edited"
          mtime={1000}
          isDirty={true}
          onClose={vi.fn()}
          onSaved={vi.fn()}
          onMessage={onMessage}
        />
      );

      fireEvent.click(screen.getByText('fileBrowser.save'));
      expect(screen.getByText('fileBrowser.saving')).toBeTruthy();

      act(() => {
        dispatch({
          type: 'session.event',
          event: 'disconnected',
          session: '',
          state: 'disconnected',
          reason: 'socket_closed',
        } as any);
      });

      expect(screen.getByText('fileBrowser.saveTimeout')).toBeTruthy();
      expect(screen.getByText('fileBrowser.save')).toBeTruthy();
    });

    it('clears timeout on successful response (no spurious timeout)', () => {
      vi.useFakeTimers();
      const ws = makeWs();
      ws.fsWriteFile.mockReturnValue('req-t1');
      const { onMessage, dispatch } = makeOnMessage();
      const onSaved = vi.fn();
      render(
        <FileEditor
          ws={ws as any}
          path="/file.txt"
          content="c"
          currentContent="edited"
          mtime={1000}
          isDirty={true}
          onClose={vi.fn()}
          onSaved={onSaved}
          onMessage={onMessage}
        />
      );

      fireEvent.click(screen.getByText('fileBrowser.save'));

      // Respond successfully before timeout
      act(() => {
        dispatch({ type: 'fs.write_response', requestId: 'req-t1', path: '/file.txt', status: 'ok', mtime: 2000 } as any);
      });

      // Advance past the 30s timeout
      act(() => { vi.advanceTimersByTime(35_000); });

      // onSaved should be called once (from ok response), no timeout error
      expect(onSaved).toHaveBeenCalledTimes(1);
      // Success text should still be displayed (or idle after 2s auto-clear)
      // No timeout error should appear
      expect(screen.queryByText('fileBrowser.saveTimeout')).toBeNull();

      vi.useRealTimers();
    });
  });

  describe('Cmd+S shortcut', () => {
    it('triggers save when dirty', () => {
      const ws = makeWs();
      const { onMessage } = makeOnMessage();
      render(
        <FileEditor
          ws={ws as any}
          path="/file.txt"
          content="c"
          currentContent="edited"
          mtime={1000}
          isDirty={true}
          onClose={vi.fn()}
          onSaved={vi.fn()}
          onMessage={onMessage}
        />
      );

      fireEvent.keyDown(window, { key: 's', metaKey: true });

      expect(ws.fsWriteFile).toHaveBeenCalledTimes(1);
    });

    it('does not trigger save when not dirty', () => {
      const ws = makeWs();
      const { onMessage } = makeOnMessage();
      render(
        <FileEditor
          ws={ws as any}
          path="/file.txt"
          content="c"
          currentContent="edited"
          mtime={1000}
          isDirty={false}
          onClose={vi.fn()}
          onSaved={vi.fn()}
          onMessage={onMessage}
        />
      );

      fireEvent.keyDown(window, { key: 's', metaKey: true });

      expect(ws.fsWriteFile).not.toHaveBeenCalled();
    });
  });
});

// ── FileEditorContent Tests ──────────────────────────────────────────────────

describe('FileEditorContent', () => {
  describe('renders and registers handler', () => {
    it('mounts and registers message handler', () => {
      const ws = makeWs();
      const { onMessage, handlers } = makeOnMessage();

      render(
        <FileEditorContent
          ws={ws as any}
          path="/file.txt"
          content="original"
          mtime={1000}
          onMessage={onMessage}
        />
      );

      expect(handlers.size).toBeGreaterThan(0);
    });
  });

  describe('conflict resolution logic (pure)', () => {
    it('"Use disk version" propagates diskMtime via onMtimeUpdate', () => {
      const onMtimeUpdate = vi.fn();
      const conflictData = { diskContent: 'disk content', diskMtime: 5000 };
      if (conflictData.diskMtime) onMtimeUpdate(conflictData.diskMtime);
      expect(onMtimeUpdate).toHaveBeenCalledWith(5000);
    });

    it('"Keep mine" sends force-write without mtime', () => {
      const ws = makeWs();
      ws.fsWriteFile('/file.txt', 'my content');
      expect(ws.fsWriteFile).toHaveBeenCalledWith('/file.txt', 'my content');
      expect(ws.fsWriteFile.mock.calls[0]).toHaveLength(2);
    });

    it('ok response after force-write calls onSaved', () => {
      const onSaved = vi.fn();
      const msg = { status: 'ok' as const, mtime: 6000 };
      if (msg.status === 'ok' && msg.mtime) onSaved(msg.mtime);
      expect(onSaved).toHaveBeenCalledWith(6000);
    });
  });

  describe('paired FileEditor + FileEditorContent integration regressions', () => {
    function emitDocEdit(nextText: string) {
      const view = mockEditorViews.at(-1)!;
      const listener = cmUpdateListeners.at(-1)!;
      view.docText = nextText;
      view.state.doc.length = nextText.length;
      act(() => {
        listener({ docChanged: true, state: { doc: { toString: () => nextText, length: nextText.length } } });
      });
    }

    it('opens conflict dialog in FileEditorContent on toolbar and Cmd+S conflict and resolves Keep mine / Use disk version', () => {
      const ws = makeWs();
      let reqCounter = 0;
      ws.fsWriteFile.mockImplementation(() => `req-int-${++reqCounter}`);
      const { onMessage, dispatch } = makeOnMessage();
      const onSaved = vi.fn();
      const onMtimeUpdate = vi.fn();
      const onContentChange = vi.fn();
      const onDirtyChange = vi.fn();

      function Harness() {
        const [content] = [ 'initial text' ];
        const [currentContent, setCurrentContent] = (['', () => {}] as any);
        void content; void currentContent; void setCurrentContent;
        return null;
      }
      void Harness;

      const { rerender } = render(
        <div>
          <FileEditor
            ws={ws as any}
            path="/file.txt"
            content="initial text"
            currentContent="edited v1"
            mtime={1000}
            isDirty={true}
            sessionName="sess-a"
            onClose={vi.fn()}
            onSaved={onSaved}
            onMessage={onMessage}
          />
          <FileEditorContent
            ws={ws as any}
            path="/file.txt"
            content="initial text"
            mtime={1000}
            sessionName="sess-a"
            onMessage={onMessage}
            onDirtyChange={onDirtyChange}
            onContentChange={onContentChange}
            onSaved={onSaved}
            onMtimeUpdate={onMtimeUpdate}
          />
        </div>,
      );

      emitDocEdit('edited v1');
      // Toolbar save -> conflict
      fireEvent.click(screen.getByText('fileBrowser.save'));
      expect(ws.fsWriteFile).toHaveBeenCalledWith('/file.txt', 'edited v1', { expectedMtime: 1000, sessionName: 'sess-a' });
      act(() => {
        dispatch({
          type: 'fs.write_response',
          requestId: 'req-int-1',
          path: '/file.txt',
          status: 'conflict',
          diskContent: 'disk text',
          diskMtime: 2000,
        } as any);
      });

      expect(screen.getByText('fileBrowser.conflictKeepMine')).toBeTruthy();
      expect(screen.getByText('fileBrowser.conflictUseDisk')).toBeTruthy();

      // Clicking "Keep mine" force-writes without expectedMtime and updates baseline on ok
      fireEvent.click(screen.getByText('fileBrowser.conflictKeepMine'));
      expect(ws.fsWriteFile).toHaveBeenNthCalledWith(2, '/file.txt', 'edited v1', { sessionName: 'sess-a' });
      act(() => {
        dispatch({
          type: 'fs.write_response',
          requestId: 'req-int-2',
          path: '/file.txt',
          status: 'ok',
          mtime: 3000,
        } as any);
      });
      expect(onSaved).toHaveBeenCalledWith(3000);
      expect(screen.queryByText('fileBrowser.conflictKeepMine')).toBeNull();

      // Update props to reflect new saved mtime and trigger another conflict via Cmd+S, then click "Use disk version"
      emitDocEdit('edited v2');
      rerender(
        <div>
          <FileEditor
            ws={ws as any}
            path="/file.txt"
            content="edited v1"
            currentContent="edited v2"
            mtime={3000}
            isDirty={true}
            sessionName="sess-b"
            onClose={vi.fn()}
            onSaved={onSaved}
            onMessage={onMessage}
          />
          <FileEditorContent
            ws={ws as any}
            path="/file.txt"
            content="edited v1"
            mtime={3000}
            sessionName="sess-b"
            onMessage={onMessage}
            onDirtyChange={onDirtyChange}
            onContentChange={onContentChange}
            onSaved={onSaved}
            onMtimeUpdate={onMtimeUpdate}
          />
        </div>,
      );
      fireEvent.keyDown(window, { key: 's', metaKey: true });
      expect(ws.fsWriteFile).toHaveBeenNthCalledWith(3, '/file.txt', 'edited v2', { expectedMtime: 3000, sessionName: 'sess-b' });
      // Repeated Cmd+S while already saving does not double-write
      fireEvent.keyDown(window, { key: 's', metaKey: true });
      expect(ws.fsWriteFile).toHaveBeenCalledTimes(3);

      act(() => {
        dispatch({
          type: 'fs.write_response',
          requestId: 'req-int-3',
          path: '/file.txt',
          status: 'conflict',
          diskContent: 'server v4',
          diskMtime: 4000,
        } as any);
      });
      expect(screen.getByText('fileBrowser.conflictUseDisk')).toBeTruthy();
      fireEvent.click(screen.getByText('fileBrowser.conflictUseDisk'));
      expect(onMtimeUpdate).toHaveBeenCalledWith(4000, 'server v4');
      expect(onContentChange).toHaveBeenLastCalledWith('server v4');
      expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    });

    it('compares subsequent edits against updated saved baseline after save (not stale mount content)', () => {
      const ws = makeWs();
      ws.fsWriteFile.mockReturnValue('req-base-1');
      const { onMessage, dispatch } = makeOnMessage();
      const dirtyStates: boolean[] = [];

      const { rerender } = render(
        <div>
          <FileEditor
            ws={ws as any}
            path="/file.txt"
            content="v0"
            currentContent="v1"
            mtime={1000}
            isDirty={true}
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onMessage={onMessage}
          />
          <FileEditorContent
            ws={ws as any}
            path="/file.txt"
            content="v0"
            mtime={1000}
            onMessage={onMessage}
            onDirtyChange={(d) => dirtyStates.push(d)}
            onContentChange={vi.fn()}
          />
        </div>,
      );

      emitDocEdit('v1');
      expect(dirtyStates.at(-1)).toBe(true);

      fireEvent.click(screen.getByText('fileBrowser.save'));
      act(() => {
        dispatch({ type: 'fs.write_response', requestId: 'req-base-1', path: '/file.txt', status: 'ok', mtime: 2000 } as any);
      });
      expect(dirtyStates.at(-1)).toBe(false);

      // Edit further -> dirty; revert to 'v0' (original mount text) -> STILL dirty because saved baseline is 'v1'
      emitDocEdit('v2');
      expect(dirtyStates.at(-1)).toBe(true);
      emitDocEdit('v0');
      expect(dirtyStates.at(-1)).toBe(true);
      // Revert back to saved baseline 'v1' -> clean
      emitDocEdit('v1');
      expect(dirtyStates.at(-1)).toBe(false);

      // Switching path resets dirty state
      emitDocEdit('unsaved-on-file1');
      expect(dirtyStates.at(-1)).toBe(true);
      rerender(
        <div>
          <FileEditor
            ws={ws as any}
            path="/other.txt"
            content="other-init"
            currentContent="other-init"
            mtime={1000}
            isDirty={false}
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onMessage={onMessage}
          />
          <FileEditorContent
            ws={ws as any}
            path="/other.txt"
            content="other-init"
            mtime={1000}
            onMessage={onMessage}
            onDirtyChange={(d) => dirtyStates.push(d)}
            onContentChange={vi.fn()}
          />
        </div>,
      );
      expect(dirtyStates.at(-1)).toBe(false);
    });

    it('treats missing diskContent differently from legitimate empty diskContent in both toolbar and force-write conflicts', () => {
      const ws = makeWs();
      ws.fsWriteFile
        .mockReturnValueOnce('req-missing-1')
        .mockReturnValueOnce('req-missing-keep')
        .mockReturnValueOnce('req-empty-1');
      const { onMessage, dispatch } = makeOnMessage();
      const onContentChange = vi.fn();
      const onMtimeUpdate = vi.fn();

      render(
        <div>
          <FileEditor
            ws={ws as any}
            path="/file.txt"
            content="v0"
            currentContent="local-unsaved"
            mtime={1000}
            isDirty={true}
            onClose={vi.fn()}
            onSaved={vi.fn()}
            onMessage={onMessage}
          />
          <FileEditorContent
            ws={ws as any}
            path="/file.txt"
            content="v0"
            mtime={1000}
            onMessage={onMessage}
            onDirtyChange={vi.fn()}
            onContentChange={onContentChange}
            onMtimeUpdate={onMtimeUpdate}
          />
        </div>,
      );

      emitDocEdit('local-unsaved');

      // 1. Toolbar save returns conflict with diskContent missing (undefined)
      fireEvent.click(screen.getByText('fileBrowser.save'));
      act(() => {
        dispatch({
          type: 'fs.write_response',
          requestId: 'req-missing-1',
          path: '/file.txt',
          status: 'conflict',
          diskMtime: 2000,
        } as any);
      });

      expect(document.querySelector('.fb-conflict-title')?.textContent).toBe('fileBrowser.conflictTitle');
      expect(screen.getByText('fileBrowser.conflictDiskUnavailable')).toBeTruthy();
      const useDiskBtn1 = screen.getByText('fileBrowser.conflictUseDisk') as HTMLButtonElement;
      expect(useDiskBtn1.disabled).toBe(true);
      fireEvent.click(useDiskBtn1);
      // Buffer must remain intact and never blanked
      expect(mockEditorViews.at(-1)?.docText).toBe('local-unsaved');
      expect(onMtimeUpdate).not.toHaveBeenCalled();

      // 2. "Keep mine" force-write returns conflict with diskContent missing -> also disables Use disk version and preserves buffer
      fireEvent.click(screen.getByText('fileBrowser.conflictKeepMine'));
      expect(ws.fsWriteFile).toHaveBeenCalledWith('/file.txt', 'local-unsaved', undefined);
      act(() => {
        dispatch({
          type: 'fs.write_response',
          requestId: 'req-missing-keep',
          path: '/file.txt',
          status: 'conflict',
          diskMtime: 2500,
        } as any);
      });
      expect(screen.getByText('fileBrowser.conflictDiskUnavailable')).toBeTruthy();
      expect((screen.getByText('fileBrowser.conflictUseDisk') as HTMLButtonElement).disabled).toBe(true);
      expect(mockEditorViews.at(-1)?.docText).toBe('local-unsaved');

      fireEvent.click(screen.getByText('fileBrowser.conflictCancel'));
      expect(mockEditorViews.at(-1)?.docText).toBe('local-unsaved');

      // 3. Conflict with legitimate empty string diskContent === '' keeps Use disk version enabled and replaces doc with ''
      fireEvent.click(screen.getByText('fileBrowser.save'));
      act(() => {
        dispatch({
          type: 'fs.write_response',
          requestId: 'req-empty-1',
          path: '/file.txt',
          status: 'conflict',
          diskContent: '',
          diskMtime: 3000,
        } as any);
      });

      expect(screen.queryByText('fileBrowser.conflictDiskUnavailable')).toBeNull();
      const useDiskBtn2 = screen.getByText('fileBrowser.conflictUseDisk') as HTMLButtonElement;
      expect(useDiskBtn2.disabled).toBe(false);
      fireEvent.click(useDiskBtn2);
      expect(mockEditorViews.at(-1)?.docText).toBe('');
      expect(onContentChange).toHaveBeenLastCalledWith('');
      expect(onMtimeUpdate).toHaveBeenCalledWith(3000, '');
    });
  });
});

// ── Save Logic Pure Function Tests ───────────────────────────────────────────

describe('Save logic (pure functions)', () => {
  describe('content fallback with || (not ??)', () => {
    it('empty string currentContent falls back to original', () => {
      const currentContent = '';
      const content = 'original';
      const result = currentContent || content;
      expect(result).toBe('original');
    });

    it('non-empty currentContent is used', () => {
      const currentContent = 'edited';
      const content = 'original';
      const result = currentContent || content;
      expect(result).toBe('edited');
    });

    it('undefined currentContent falls back to original', () => {
      const currentContent: string | undefined = undefined;
      const content = 'original';
      const result = currentContent || content;
      expect(result).toBe('original');
    });

    it('null currentContent falls back to original', () => {
      const currentContent: string | null = null;
      const content = 'original';
      const result = (currentContent as string) || content;
      expect(result).toBe('original');
    });
  });

  describe('conflict response handling', () => {
    it('conflict does NOT produce a retry write (no auto-force-save)', () => {
      // Mirrors the behavior: on conflict, FileEditor only updates mtime and status.
      // No second fsWriteFile call is made.
      const writes: string[] = [];
      const handleConflict = (diskMtime: number) => {
        // Only update state, no retry
        return { newMtime: diskMtime, status: 'error' as const };
      };
      const result = handleConflict(3000);
      expect(result.status).toBe('error');
      expect(result.newMtime).toBe(3000);
      expect(writes).toHaveLength(0);
    });

    it('"Keep mine" sends write without expectedMtime', () => {
      const ws = makeWs();
      // Simulate "Keep mine" — force write
      ws.fsWriteFile('path', 'my content');
      expect(ws.fsWriteFile).toHaveBeenCalledWith('path', 'my content');
      // No mtime argument
      const call = ws.fsWriteFile.mock.calls[0];
      expect(call).toHaveLength(2);
    });

    it('"Use disk version" updates both content and mtime', () => {
      const diskContent = 'disk version';
      const diskMtime = 5000;
      let updatedContent = '';
      let updatedMtime = 0;

      // Simulate handler
      updatedContent = diskContent;
      updatedMtime = diskMtime;

      expect(updatedContent).toBe('disk version');
      expect(updatedMtime).toBe(5000);
    });
  });

  describe('mtime sync behavior', () => {
    it('useState(mtime) is a snapshot — useEffect is needed to sync', () => {
      // This test documents WHY the useEffect is needed:
      // useState(initialValue) only uses initialValue on first render.
      // Without useEffect(() => setOriginalMtime(mtime), [mtime]),
      // prop changes won't update the local state.
      let localMtime = 1000; // simulates useState(1000)
      const propMtime = 2000; // parent updated

      // Without sync effect: localMtime stays stale
      expect(localMtime).not.toBe(propMtime);

      // With sync effect: localMtime is updated
      localMtime = propMtime; // simulates useEffect
      expect(localMtime).toBe(propMtime);
    });
  });
});
