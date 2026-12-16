/**
 * FileEditor — inline text editor for FileBrowser with save + conflict detection.
 * Uses CodeMirror 6 for syntax highlighting, line numbers, and code editing.
 * Extracted from FileBrowser to keep component weight manageable for tests.
 */
import { useState, useCallback, useEffect, useRef } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { WsClient, ServerMessage } from '../ws-client.js';
import { EditorView, basicSetup } from 'codemirror';
import { Compartment, EditorState } from '@codemirror/state';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { RESOLVED_APP_THEME, type ResolvedAppTheme } from '@shared/theme.js';
import { useAppTheme } from '../theme.js';
import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import { json } from '@codemirror/lang-json';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { markdown } from '@codemirror/lang-markdown';
import { java } from '@codemirror/lang-java';
import { cpp } from '@codemirror/lang-cpp';
import { rust } from '@codemirror/lang-rust';
import { go } from '@codemirror/lang-go';
import { sql } from '@codemirror/lang-sql';
import { php } from '@codemirror/lang-php';
import { xml } from '@codemirror/lang-xml';
import { yaml } from '@codemirror/lang-yaml';
import { sass } from '@codemirror/lang-sass';
import { less } from '@codemirror/lang-less';
import { wast } from '@codemirror/lang-wast';
import { oneDark } from '@codemirror/theme-one-dark';
import { FS_GENERIC_ERROR_CODES } from '@shared/fs-error-codes.js';

export interface FileEditorProps {
  ws: WsClient;
  path: string;
  content: string;
  mtime: number | undefined;
  onClose: () => void;
  /** Called after successful save with new mtime */
  onSaved: (newMtime: number) => void;
  /** Called with exact acknowledged payload path/content/mtime so parents do not drop post-save-request edits */
  onSaveAck?: (ack: { path: string; content: string; mtime?: number }) => void;
  /** Subscribe to WS messages — returns unsubscribe fn */
  onMessage: (handler: (msg: ServerMessage) => void) => (() => void);
  /** Notify parent when dirty state changes */
  onDirtyChange?: (dirty: boolean) => void;
  /** Current editor content from parent/FileBrowser */
  currentContent?: string;
  /** Live content updates from CodeMirror */
  onContentChange?: (content: string) => void;
  /** Dirty state driven by parent (FileEditorContent via FileBrowser) */
  isDirty?: boolean;
  /** Session whose project directory scopes file writes. */
  sessionName?: string;
}

type EditorSyncEvent =
  | { type: 'saved'; path: string; content: string; mtime?: number }
  | { type: 'conflict'; path: string; diskContent?: string; diskMtime: number }
  | { type: 'disk-accepted'; path: string; content: string; mtime?: number }
  | { type: 'error'; path: string; message: string; isTimeout?: boolean };

const editorSyncListenersByWs = new WeakMap<object, Set<(event: EditorSyncEvent) => void>>();

function subscribeEditorSync(ws: WsClient, listener: (event: EditorSyncEvent) => void): () => void {
  let set = editorSyncListenersByWs.get(ws);
  if (!set) {
    set = new Set();
    editorSyncListenersByWs.set(ws, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
  };
}

function emitEditorSync(ws: WsClient, event: EditorSyncEvent): void {
  const set = editorSyncListenersByWs.get(ws);
  if (!set) return;
  for (const listener of [...set]) {
    listener(event);
  }
}

/** Detect CodeMirror language extension from file path */
function getLanguageExtension(path: string) {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'ts': case 'tsx': return javascript({ typescript: true, jsx: ext === 'tsx' });
    case 'js': case 'jsx': case 'mjs': case 'cjs': return javascript({ jsx: ext === 'jsx' });
    case 'py': case 'pyi': case 'pyw': return python();
    case 'json': case 'jsonc': case 'json5': return json();
    case 'html': case 'htm': return html();
    case 'css': return css();
    case 'md': case 'mdx': case 'markdown': return markdown();
    case 'java': case 'kt': case 'kts': return java();
    case 'c': case 'h': case 'cpp': case 'cc': case 'cxx': case 'hpp': case 'hxx': case 'hh': return cpp();
    case 'rs': return rust();
    case 'go': return go();
    case 'sql': case 'sqlite': case 'ddl': return sql();
    case 'php': return php();
    case 'xml': case 'svg': case 'xsl': case 'xsd': case 'wsdl': case 'plist': return xml();
    case 'yaml': case 'yml': return yaml();
    case 'sass': case 'scss': return sass({ indented: ext === 'sass' });
    case 'less': return less();
    case 'wat': case 'wast': return wast();
    default: return null;
  }
}

function isFileTooLargeSaveError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message === FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE || message.includes('Message too large');
}

function notifyParentSave(
  pending: { path: string; content: string },
  mtime: number | undefined,
  onSaveAck?: (ack: { path: string; content: string; mtime?: number }) => void,
  onSaved?: (newMtime: number) => void,
): void {
  if (onSaveAck) {
    onSaveAck({ path: pending.path, content: pending.content, mtime });
  } else if (mtime) {
    onSaved?.(mtime);
  }
}

export function FileEditor({ ws, path, content, mtime, onClose, onSaved, onSaveAck, onMessage, currentContent, isDirty: isDirtyProp, sessionName }: FileEditorProps) {
  const { t } = useTranslation();
  const [originalMtime, setOriginalMtime] = useState(mtime);
  // Keep local mtime in sync when parent updates (e.g. after file reload or conflict resolution)
  useEffect(() => { setOriginalMtime(mtime); }, [mtime]);
  // isDirty is driven by the parent (FileEditorContent reports dirty via onDirtyChange → FileBrowser → isDirty prop)
  const isDirty = isDirtyProp ?? false;
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'success' | 'error' | 'timeout'>('idle');
  const saveStatusRef = useRef(saveStatus);
  saveStatusRef.current = saveStatus;
  const [saveError, setSaveError] = useState<string | null>(null);
  const pendingWriteRef = useRef(new Map<string, { path: string; content: string }>());
  const timeoutRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const statusResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearStatusResetTimer = useCallback(() => {
    if (statusResetTimerRef.current !== null) {
      clearTimeout(statusResetTimerRef.current);
      statusResetTimerRef.current = null;
    }
  }, []);
  const scheduleStatusReset = useCallback((status: 'success' | 'error' | 'timeout') => {
    clearStatusResetTimer();
    const delayMs = status === 'success' ? 2000 : status === 'timeout' ? 4000 : 3000;
    statusResetTimerRef.current = setTimeout(() => {
      statusResetTimerRef.current = null;
      setSaveStatus((s) => s === status ? 'idle' : s);
    }, delayMs);
  }, [clearStatusResetTimer]);
  const resetSavingAfterDelay = useCallback((status: 'error' | 'timeout') => {
    scheduleStatusReset(status);
  }, [scheduleStatusReset]);
  const clearPendingWrite = useCallback((requestId: string) => {
    pendingWriteRef.current.delete(requestId);
    const timer = timeoutRef.current.get(requestId);
    if (timer) clearTimeout(timer);
    timeoutRef.current.delete(requestId);
  }, []);
  const failPendingWrites = useCallback(() => {
    if (pendingWriteRef.current.size === 0) return;
    for (const timer of timeoutRef.current.values()) clearTimeout(timer);
    timeoutRef.current.clear();
    pendingWriteRef.current.clear();
    saveStatusRef.current = 'timeout';
    setSaveStatus('timeout');
    setSaveError(t('fileBrowser.saveTimeout'));
    resetSavingAfterDelay('timeout');
  }, [resetSavingAfterDelay, t]);

  useEffect(() => {
    for (const timer of timeoutRef.current.values()) clearTimeout(timer);
    timeoutRef.current.clear();
    pendingWriteRef.current.clear();
    clearStatusResetTimer();
    saveStatusRef.current = 'idle';
    setSaveStatus('idle');
    setSaveError(null);
  }, [clearStatusResetTimer, path]);

  // Listen for fs.write_response
  useEffect(() => {
    return onMessage((msg) => {
      if (
        msg.type === 'session.event'
        && (msg as { event?: unknown }).event === 'disconnected'
      ) {
        failPendingWrites();
        return;
      }
      if (msg.type !== 'fs.write_response') return;
      const pending = pendingWriteRef.current.get(msg.requestId);
      if (!pending) return;
      clearPendingWrite(msg.requestId);

      if (msg.status === 'ok') {
        if (pending.path === path && msg.mtime) setOriginalMtime(msg.mtime);
        saveStatusRef.current = 'success';
        setSaveStatus('success');
        setSaveError(null);
        emitEditorSync(ws, { type: 'saved', path: pending.path, content: pending.content, mtime: msg.mtime });
        notifyParentSave(pending, msg.mtime, onSaveAck, onSaved);
        scheduleStatusReset('success');
      } else if (msg.status === 'conflict') {
        // File changed on disk — preserve missing vs empty diskContent and notify FileEditorContent
        const diskMtime = msg.diskMtime ?? 0;
        const diskContent = typeof msg.diskContent === 'string' ? msg.diskContent : undefined;
        if (pending.path === path && msg.diskMtime) setOriginalMtime(msg.diskMtime);
        saveStatusRef.current = 'error';
        setSaveStatus('error');
        setSaveError(t('fileBrowser.conflictTitle', 'File changed on disk'));
        resetSavingAfterDelay('error');
        emitEditorSync(ws, { type: 'conflict', path: pending.path, diskContent, diskMtime });
      } else {
        saveStatusRef.current = 'error';
        setSaveStatus('error');
        setSaveError(msg.error === FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE ? t('fileBrowser.fileTooLarge') : t('fileBrowser.saveError'));
        resetSavingAfterDelay('error');
      }
    });
  }, [clearPendingWrite, failPendingWrites, onMessage, onSaveAck, onSaved, path, resetSavingAfterDelay, scheduleStatusReset, t, ws]);

  // Sync toolbar state when FileEditorContent resolves a conflict ("Keep mine" / "Use disk version")
  useEffect(() => {
    return subscribeEditorSync(ws, (event) => {
      if (event.path !== path) return;
      if (event.type === 'saved') {
        if (event.mtime) setOriginalMtime(event.mtime);
        saveStatusRef.current = 'success';
        setSaveStatus('success');
        setSaveError(null);
        scheduleStatusReset('success');
      } else if (event.type === 'disk-accepted') {
        if (event.mtime) setOriginalMtime(event.mtime);
        clearStatusResetTimer();
        saveStatusRef.current = 'idle';
        setSaveStatus('idle');
        setSaveError(null);
      } else if (event.type === 'error') {
        const nextStatus = event.isTimeout ? 'timeout' : 'error';
        saveStatusRef.current = nextStatus;
        setSaveStatus(nextStatus);
        setSaveError(event.message);
        resetSavingAfterDelay(nextStatus);
      }
    });
  }, [clearStatusResetTimer, path, resetSavingAfterDelay, scheduleStatusReset, ws]);

  useEffect(() => () => {
    for (const timer of timeoutRef.current.values()) clearTimeout(timer);
    timeoutRef.current.clear();
    pendingWriteRef.current.clear();
    clearStatusResetTimer();
  }, [clearStatusResetTimer]);

  const doSave = useCallback((forceWrite = false) => {
    if (saveStatusRef.current === 'saving') return;
    if (ws.connected === false) {
      setSaveStatus('timeout');
      setSaveError(t('fileBrowser.saveTimeout'));
      resetSavingAfterDelay('timeout');
      return;
    }
    const payloadContent = currentContent ?? content;
    saveStatusRef.current = 'saving';
    setSaveStatus('saving');
    setSaveError(null);
    clearStatusResetTimer();
    let requestId: string;
    try {
      requestId = ws.fsWriteFile(path, payloadContent, {
        ...(forceWrite ? {} : { expectedMtime: originalMtime }),
        ...(sessionName ? { sessionName } : {}),
      });
    } catch (error) {
      saveStatusRef.current = 'error';
      setSaveStatus('error');
      setSaveError(isFileTooLargeSaveError(error) ? t('fileBrowser.fileTooLarge') : t('fileBrowser.saveError'));
      resetSavingAfterDelay('error');
      return;
    }
    pendingWriteRef.current.set(requestId, { path, content: payloadContent });
    const tid = setTimeout(() => {
      if (pendingWriteRef.current.has(requestId)) {
        pendingWriteRef.current.delete(requestId);
        timeoutRef.current.delete(requestId);
        saveStatusRef.current = 'timeout';
        setSaveStatus('timeout');
        setSaveError(t('fileBrowser.saveTimeout'));
        resetSavingAfterDelay('timeout');
      }
    }, 30_000);
    timeoutRef.current.set(requestId, tid);
  }, [clearStatusResetTimer, ws, path, currentContent, content, originalMtime, sessionName, t, resetSavingAfterDelay]);

  // Cmd+S / Ctrl+S
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault();
        if (isDirty && saveStatusRef.current !== 'saving') doSave();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [isDirty, doSave]);

  return (
    <>
      {/* Toolbar buttons — rendered inline in parent's header */}
      <button class="fb-diff-toggle" onClick={onClose}>{t('fileBrowser.preview')}</button>
      <button
        class={`fb-diff-toggle fb-save-btn${isDirty ? ' fb-save-dirty' : ''}${saveStatus === 'saving' ? ' fb-save-saving' : ''}`}
        disabled={saveStatus === 'saving' || !isDirty}
        onClick={() => doSave()}
      >
        {saveStatus === 'saving' ? t('fileBrowser.saving') : t('fileBrowser.save')}
        {isDirty && saveStatus !== 'saving' && <span class="fb-dirty-dot" />}
      </button>
      {saveStatus === 'success' && <span class="fb-save-success">{t('fileBrowser.saveSuccess')}</span>}
      {(saveStatus === 'error' || saveStatus === 'timeout') && saveError && <span class="fb-save-error">{saveError}</span>}
    </>
  );
}

/** Editor content area — CodeMirror editor + conflict dialog */
const LIGHT_EDITOR_UI_THEME = EditorView.theme({
  '&': {
    backgroundColor: '#ffffff',
    color: '#0f172a',
  },
  '.cm-content': {
    caretColor: '#0284c7',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: '#0284c7',
  },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'rgba(2, 132, 199, 0.2)',
  },
  '.cm-gutters': {
    backgroundColor: '#f8fafc',
    color: '#475569',
    borderRight: '1px solid rgba(15, 23, 42, 0.1)',
  },
  '.cm-activeLine': {
    backgroundColor: 'rgba(15, 23, 42, 0.04)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: '#e2e8f0',
    color: '#0f172a',
  },
}, { dark: false });

const LIGHT_EDITOR_HIGHLIGHT_STYLE = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier], color: '#7c3aed', fontWeight: '600' },
  { tag: [tags.name, tags.deleted, tags.character, tags.macroName], color: '#0f172a' },
  { tag: [tags.propertyName, tags.attributeName], color: '#0369a1' },
  { tag: [tags.function(tags.variableName), tags.labelName], color: '#1d4ed8' },
  { tag: [tags.color, tags.constant(tags.name), tags.standard(tags.name)], color: '#b45309' },
  { tag: [tags.definition(tags.name), tags.separator], color: '#0f172a' },
  { tag: [tags.typeName, tags.className, tags.number, tags.changed, tags.annotation, tags.self, tags.namespace], color: '#b45309' },
  { tag: [tags.operator, tags.url, tags.escape, tags.regexp, tags.link, tags.special(tags.string)], color: '#0e7490' },
  { tag: [tags.meta, tags.comment], color: '#475569', fontStyle: 'italic' },
  { tag: tags.strong, fontWeight: 'bold' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: tags.link, color: '#0369a1', textDecoration: 'underline' },
  { tag: tags.heading, fontWeight: 'bold', color: '#0f172a' },
  { tag: [tags.atom, tags.bool, tags.special(tags.variableName)], color: '#be123c' },
  { tag: [tags.processingInstruction, tags.string, tags.inserted], color: '#15803d' },
  { tag: tags.invalid, color: '#b91c1c' },
]);

const LIGHT_EDITOR_THEME = [
  LIGHT_EDITOR_UI_THEME,
  syntaxHighlighting(LIGHT_EDITOR_HIGHLIGHT_STYLE),
];

function resolveEditorThemeExtension(resolved: ResolvedAppTheme) {
  return resolved === RESOLVED_APP_THEME.LIGHT ? LIGHT_EDITOR_THEME : oneDark;
}

export function FileEditorContent({ ws, path, content, mtime: _mtime, onMessage, onDirtyChange, onContentChange, onSaved, onSaveAck, onMtimeUpdate, sessionName }: Omit<FileEditorProps, 'onClose'> & { onMtimeUpdate?: (mtime: number, diskContent?: string) => void }) {
  const { t } = useTranslation();
  const { resolved: resolvedTheme } = useAppTheme();
  const resolvedThemeRef = useRef(resolvedTheme);
  resolvedThemeRef.current = resolvedTheme;
  const themeCompartmentRef = useRef(new Compartment());
  const [isDirty, setIsDirty] = useState(false);
  const [conflictData, setConflictData] = useState<{ diskContent?: string; diskMtime: number } | null>(null);
  const pendingWriteRef = useRef(new Map<string, { path: string; content: string }>());
  const timeoutRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  // Keep refs for the latest unsaved content and latest saved baseline so CodeMirror
  // updateListener compares against the most recently saved content rather than mount content.
  const currentContentRef = useRef(content);
  const savedContentRef = useRef(content);
  const lastSyncedContentPropRef = useRef(content);

  const clearPendingForceWrite = useCallback((requestId: string) => {
    pendingWriteRef.current.delete(requestId);
    const timer = timeoutRef.current.get(requestId);
    if (timer) clearTimeout(timer);
    timeoutRef.current.delete(requestId);
  }, []);

  const clearAllPendingForceWrites = useCallback(() => {
    for (const timer of timeoutRef.current.values()) clearTimeout(timer);
    timeoutRef.current.clear();
    pendingWriteRef.current.clear();
  }, []);

  useEffect(() => { onDirtyChange?.(isDirty); }, [isDirty, onDirtyChange]);

  useEffect(() => {
    return onMessage((msg) => {
      if (msg.type === 'session.event' && (msg as { event?: unknown }).event === 'disconnected') {
        if (pendingWriteRef.current.size > 0) {
          clearAllPendingForceWrites();
          emitEditorSync(ws, { type: 'error', path, message: t('fileBrowser.saveTimeout'), isTimeout: true });
        }
        return;
      }
      if (msg.type !== 'fs.write_response') return;
      const pending = pendingWriteRef.current.get(msg.requestId);
      if (!pending) return;
      clearPendingForceWrite(msg.requestId);
      if (msg.status === 'conflict') {
        if (pending.path === path) {
          setConflictData({
            diskContent: typeof msg.diskContent === 'string' ? msg.diskContent : undefined,
            diskMtime: msg.diskMtime ?? 0,
          });
        }
      } else if (msg.status === 'ok') {
        // Force-write from "Keep mine" succeeded — advance saved baseline & propagate ack
        if (pending.path === path) {
          savedContentRef.current = pending.content;
          const dirty = currentContentRef.current !== pending.content;
          setIsDirty(dirty);
          onDirtyChange?.(dirty);
        }
        emitEditorSync(ws, { type: 'saved', path: pending.path, content: pending.content, mtime: msg.mtime });
        notifyParentSave(pending, msg.mtime, onSaveAck, onSaved);
      } else {
        emitEditorSync(ws, {
          type: 'error',
          path: pending.path,
          message: msg.error === FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE ? t('fileBrowser.fileTooLarge') : t('fileBrowser.saveError'),
        });
      }
    });
  }, [clearAllPendingForceWrites, clearPendingForceWrite, onDirtyChange, onMessage, onSaveAck, onSaved, path, t, ws]);

  // Receive save/conflict updates initiated by the sibling FileEditor toolbar
  useEffect(() => {
    return subscribeEditorSync(ws, (event) => {
      if (event.path !== path) return;
      if (event.type === 'conflict') {
        setConflictData({ diskContent: event.diskContent, diskMtime: event.diskMtime });
      } else if (event.type === 'saved') {
        savedContentRef.current = event.content;
        const dirty = currentContentRef.current !== event.content;
        setIsDirty(dirty);
        onDirtyChange?.(dirty);
      }
    });
  }, [onDirtyChange, path, ws]);

  useEffect(() => clearAllPendingForceWrites, [clearAllPendingForceWrites]);

  // Initialize CodeMirror editor
  useEffect(() => {
    if (!containerRef.current) return;

    savedContentRef.current = content;
    currentContentRef.current = content;
    lastSyncedContentPropRef.current = content;
    setIsDirty(false);
    setConflictData(null);
    clearAllPendingForceWrites();

    const langExt = getLanguageExtension(path);
    const extensions = [
      basicSetup,
      themeCompartmentRef.current.of(resolveEditorThemeExtension(resolvedThemeRef.current)),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const newContent = update.state.doc.toString();
          currentContentRef.current = newContent;
          const dirty = newContent !== savedContentRef.current;
          setIsDirty(dirty);
          onDirtyChange?.(dirty);
          onContentChange?.(newContent);
        }
      }),
      EditorView.domEventHandlers({
        paste: (event, view) => {
          const text = event.clipboardData?.getData('text/plain');
          if (text === undefined) return false;
          event.preventDefault();
          view.dispatch(view.state.replaceSelection(text));
          return true;
        },
      }),
      EditorView.theme({
        '&': { height: '100%', fontSize: '12px', fontFamily: "'Menlo', 'Monaco', 'Consolas', monospace" },
        '.cm-scroller': { overflow: 'auto' },
      }),
    ];
    if (langExt) extensions.push(langExt);

    const state = EditorState.create({
      doc: content,
      extensions,
    });

    const view = new EditorView({
      state,
      parent: containerRef.current,
    });
    viewRef.current = view;
    view.focus();

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]); // Re-create editor when path changes

  // Switch CodeMirror dark/light theme reactively via Compartment without resetting content or dirty state.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompartmentRef.current.reconfigure(resolveEditorThemeExtension(resolvedTheme)),
    });
  }, [resolvedTheme]);

  // When content prop changes externally (e.g. file reload), update editor if not dirty
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (content === lastSyncedContentPropRef.current) return;
    lastSyncedContentPropRef.current = content;
    if (isDirty) return; // Don't overwrite user's edits
    savedContentRef.current = content;
    const currentDoc = view.state.doc.toString();
    if (currentDoc === content) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: content },
    });
    currentContentRef.current = content;
    onContentChange?.(content);
  }, [content, isDirty, onContentChange]);

  return (
    <>
      {conflictData && (() => {
        const hasDiskContent = typeof conflictData.diskContent === 'string';
        return (
        <div class="fb-conflict-overlay">
          <div class="fb-conflict-dialog">
            <div class="fb-conflict-title">{t('fileBrowser.conflictTitle')}</div>
            {!hasDiskContent && (
              <div class="fb-save-error" style={{ marginLeft: 0, marginBottom: 8 }}>
                {t('fileBrowser.conflictDiskUnavailable')}
              </div>
            )}
            <div class="fb-conflict-actions">
              <button class="btn btn-primary" onClick={() => {
                setConflictData(null);
                if (ws.connected === false) {
                  emitEditorSync(ws, { type: 'error', path, message: t('fileBrowser.saveTimeout'), isTimeout: true });
                  return;
                }
                const payloadContent = currentContentRef.current;
                let requestId: string;
                try {
                  requestId = ws.fsWriteFile(path, payloadContent, sessionName ? { sessionName } : undefined);
                } catch (error) {
                  emitEditorSync(ws, {
                    type: 'error',
                    path,
                    message: isFileTooLargeSaveError(error) ? t('fileBrowser.fileTooLarge') : t('fileBrowser.saveError'),
                  });
                  return;
                }
                pendingWriteRef.current.set(requestId, { path, content: payloadContent });
                const tid = setTimeout(() => {
                  if (pendingWriteRef.current.has(requestId)) {
                    pendingWriteRef.current.delete(requestId);
                    timeoutRef.current.delete(requestId);
                    emitEditorSync(ws, { type: 'error', path, message: t('fileBrowser.saveTimeout'), isTimeout: true });
                  }
                }, 30_000);
                timeoutRef.current.set(requestId, tid);
              }}>{t('fileBrowser.conflictKeepMine')}</button>
              <button
                class="btn btn-secondary"
                disabled={!hasDiskContent}
                onClick={() => {
                  const diskContent = conflictData.diskContent;
                  if (typeof diskContent !== 'string') return;
                  // Replace editor content with verified disk version and update mtime + saved baseline
                  const view = viewRef.current;
                  if (view) {
                    view.dispatch({
                      changes: { from: 0, to: view.state.doc.length, insert: diskContent },
                    });
                  }
                  savedContentRef.current = diskContent;
                  currentContentRef.current = diskContent;
                  onContentChange?.(diskContent);
                  if (conflictData.diskMtime) onMtimeUpdate?.(conflictData.diskMtime, diskContent);
                  setIsDirty(false);
                  onDirtyChange?.(false);
                  setConflictData(null);
                  emitEditorSync(ws, { type: 'disk-accepted', path, content: diskContent, mtime: conflictData.diskMtime });
                }}
              >{t('fileBrowser.conflictUseDisk')}</button>
              <button class="btn btn-secondary" onClick={() => setConflictData(null)}>
                {t('fileBrowser.conflictCancel')}
              </button>
            </div>
          </div>
        </div>
        );
      })()}
      <div ref={containerRef} class="fb-editor-cm" />
    </>
  );
}
