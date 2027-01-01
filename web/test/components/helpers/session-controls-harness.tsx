import { useState } from 'preact/hooks';
import { expect, vi } from 'vitest';
import { fireEvent, screen, cleanup } from '@testing-library/preact';
import type { SessionInfo } from '../../../src/types.js';

export const DEFAULT_INNER_WIDTH = 1280;

export const harnessState = {
  mockI18n: { language: undefined as string | undefined, resolvedLanguage: undefined as string | undefined },
  directFileTransferMocks: {
    prewarmDirectFileLease: vi.fn<(...args: unknown[]) => (() => void) | undefined>(() => undefined),
    uploadFileWithDirectFallback: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    useUploadFileWithDirectFallbackMock: false,
  },
  voiceOverlayMock: {
    props: null as null | { draftScope?: string | null; sessionLabel?: string },
    notepad: { instruction: 'Summarize it', transcript: '', onAccepted: (() => {}) as () => void },
    result: null as Promise<'accepted' | 'pending' | 'rejected'> | null,
    inputAvailable: true,
    onResult: null as null | ((text: string, isFinal: boolean) => void),
    onListeningChange: null as null | ((listening: boolean) => void),
    startListening: null as null | ReturnType<typeof vi.fn>,
    stopListening: null as null | ReturnType<typeof vi.fn>,
  },
  listAgentSkillsMock: vi.fn().mockResolvedValue([]),
  uploadFileMock: vi.fn(),
  deleteAttachmentMock: vi.fn(),
  execCommandMock: vi.fn(() => true),
  getUserPrefMock: vi.fn().mockResolvedValue(null),
  saveUserPrefMock: vi.fn().mockResolvedValue(undefined),
  fetchSupervisorDefaultsMock: vi.fn().mockResolvedValue(null),
  patchSessionMock: vi.fn().mockResolvedValue(undefined),
  patchSessionSupervisionMock: vi.fn().mockResolvedValue(null),
  patchSubSessionMock: vi.fn().mockResolvedValue(undefined),
  sendSessionViaHttpMock: vi.fn().mockResolvedValue(undefined),
  cancelSessionViaHttpMock: vi.fn().mockResolvedValue(undefined),
  onUserPrefChangedMock: vi.fn((cb: (key: string, value: unknown) => void) => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ key?: string; value?: unknown }>).detail;
      if (!detail?.key) return;
      cb(detail.key, detail.value);
    };
    window.addEventListener('imcodes:user-pref-changed', handler as EventListener);
    return () => window.removeEventListener('imcodes:user-pref-changed', handler as EventListener);
  }),
};

const {
  mockI18n,
  directFileTransferMocks,
  voiceOverlayMock,
  listAgentSkillsMock,
  uploadFileMock,
  deleteAttachmentMock,
  execCommandMock,
  getUserPrefMock,
  saveUserPrefMock,
  fetchSupervisorDefaultsMock,
  patchSessionMock,
  patchSessionSupervisionMock,
  patchSubSessionMock,
  sendSessionViaHttpMock,
  cancelSessionViaHttpMock,
  onUserPrefChangedMock,
} = harnessState;

export const createI18nMock = () => ({
  useTranslation: () => ({
    i18n: mockI18n,
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === 'openspec.title') return 'OpenSpec';
      if (key === 'openspec.changes') return 'changes';
      if (key === 'openspec.changes_title') return 'OpenSpec changes';
      if (key === 'session.composer_resize_top_edge_aria') return 'Resize message input from top edge';
      if (key === 'session.message_input_aria') return 'Message input';
      if (key === 'openspec.empty') return 'empty';
      if (key === 'openspec.no_tasks') return 'No tasks';
      if (key === 'openspec.task_status_title') return `${opts?.checked ?? 0}/${opts?.total ?? 0} tasks complete`;
      if (key === 'openspec.load_timeout') return 'openspec_timeout';
      if (key === 'openspec.load_unavailable') return 'openspec_unavailable';
      if (key === 'openspec.load_error') return 'openspec_error';
      if (key === 'openspec.audit_action') return 'audit_action';
      if (key === 'openspec.audit_implementation_action') return 'audit_implementation_action';
      if (key === 'openspec.audit_spec_action') return 'audit_spec_action';
      if (key === 'openspec.implement_action') return 'implement_action';
      if (key === 'openspec.achieve_action') return 'achieve_action';
      if (key === 'openspec.propose_action') return 'propose_action';
      if (key === 'openspec.auto.action') return 'Auto';
      if (key === 'openspec.auto.launcher_title') return 'Auto Deliver';
      if (key === 'openspec.auto.details_title') return 'Auto Deliver details';
      if (key === 'openspec.auto.current_run') return 'Current Auto Deliver';
      if (key === 'openspec.auto.kicker') return 'Auto Deliver';
      if (key === 'openspec.auto.start') return 'Start Auto Deliver';
      if (key === 'openspec.auto.auto_commit_push') return 'Commit and push automatically after audit passes';
      if (key === 'openspec.auto.auto_commit_push_help') return 'Saved as your preference. After the audit passes, the agent receives commit&push.';
      if (key === 'openspec.auto.view') return 'View';
      if (key === 'openspec.auto.stop') return 'Stop Auto Deliver';
      if (key === 'openspec.auto.lock_manual_actions') return 'Auto Deliver owns Team lane';
      if (key === 'openspec.auto.conflict_summary') return 'Details are visible only in participating sessions.';
      if (key === 'openspec.auto.error.missing_change') return 'Select a change first';
      if (key === 'openspec.auto.error.active_run') return 'Auto Deliver already running';
      if (key === 'openspec.auto.error.manual_team_busy') return 'Manual Team is busy';
      if (key === 'openspec.auto.error.unsupported_runtime') return 'Unsupported runtime';
      if (key === 'openspec.auto.error.daemon_offline') return 'Daemon offline';
      if (key === 'openspec.auto.error.launch_timeout') return 'Launch timed out';
      if (key === 'openspec.auto.error.invalid_rounds') return 'Invalid rounds';
      if (key === 'openspec.auto.error.custom_combo_unsupported') return 'Custom Team combos are not supported for Auto Deliver yet';
      if (key === 'openspec.auto.error.launch_failed') return 'Launch failed';
      if (key === 'openspec.auto.custom') return 'Custom';
      if (key === 'openspec.auto.preset.fast') return 'Fast';
      if (key === 'openspec.auto.preset.standard') return 'Standard';
      if (key === 'openspec.auto.preset.strict') return 'Strict';
      if (key === 'openspec.auto.preset.deep') return 'Deep';
      if (key === 'openspec.auto.preset_limits') return `Spec ${opts?.spec ?? ''} · Impl ${opts?.impl ?? ''}`;
      if (key === 'openspec.auto.materialized_limits') return `Spec audit-repair ${opts?.spec ?? ''} · Implementation audit-repair ${opts?.impl ?? ''}`;
      if (key === 'openspec.auto.tasks_progress') return `${opts?.checked ?? 0}/${opts?.total ?? 0} tasks`;
      if (key === 'openspec.auto.prompt_count') return `${opts?.count ?? 0} prompts`;
      if (key === 'openspec.auto.conflict_active') return `${opts?.change ?? ''} already running`;
      if (key === 'openspec.auto.reason.missing_authoritative_json') return 'The audit did not produce a final authoritative JSON result.';
      if (key.startsWith('openspec.auto.status.')) return key.split('.').pop() ?? key;
      if (key.startsWith('openspec.auto.stage.')) return key.split('.').pop() ?? key;
      if (key === 'openspec.propose_from_discussion_action') return 'propose_from_discussion_action';
      if (key === 'openspec.propose_from_description_action') return 'propose_from_description_action';
      if (key === 'openspec.audit_implementation_prompt') {
        return `audit implementation ${(opts?.reference as string) ?? ''}, fix code gaps and update openspec files`;
      }
      if (key === 'openspec.audit_spec_prompt') {
        return `audit spec ${(opts?.reference as string) ?? ''}, update proposal design specs and tasks`;
      }
      if (key === 'openspec.implement_prompt') {
        return `implement ${(opts?.reference as string) ?? ''}, keep openspec artifacts aligned while coding`;
      }
      if (key === 'openspec.achieve_prompt') {
        return `complete ${(opts?.reference as string) ?? ''}, update proposal design specs tasks and archive if done`;
      }
      if (key === 'openspec.propose_from_discussion_prompt') {
        return 'generate openspec change from recent discussion and write proposal design specs tasks';
      }
      if (key === 'openspec.propose_from_description_prompt') {
        return 'generate openspec change from description below and write proposal design specs tasks';
      }
      if (key === 'session.transport_send_queued_collapsed') {
        return `${opts?.count ?? 0} queued · showing latest only`;
      }
      if (key === 'session.transport_send_queued_count') {
        return `${opts?.count ?? 0} queued`;
      }
      if (key === 'session.transport_send_failed_count') {
        return `${opts?.count ?? 0} failed`;
      }
      if (key === 'session.transport_send_queued_and_failed_count') {
        return `${opts?.queued ?? 0} queued · ${opts?.failed ?? 0} failed`;
      }
      if (key === 'share.actorLabel') {
        return `${String(opts?.name ?? '')} · ${String(opts?.role ?? '')}`;
      }
      if (key === 'share.role.viewer') return 'Viewer';
      if (key === 'share.role.participant') return 'Participant';
      if (key === 'share.role.serverMember') return 'Server member';
      if (key === 'share.role.serverManager') return 'Server manager';
      if (key === 'share.role.system') return 'System';
      if (key === 'session.send_placeholder') {
        return `Send to ${String(opts?.name ?? 'session')}…`;
      }
      if (key === 'session.send_placeholder_mobile_voice') {
        return 'Hold to talk · tap to type';
      }
      if (key === 'session.send_placeholder_desktop_upload') {
        return `${String(opts?.placeholder ?? '')} Supports fast multi-file paste or drag upload`;
      }
      if (key === 'session.send_placeholder_desktop_shortcuts') {
        return `${String(opts?.placeholder ?? '')}\n/ commands · # phrases · @ files/agents · ; aliases · ^ nodes · % tasks · paste or drag files`;
      }
      if (key === 'session.delivery_mode_queue') return 'Queue';
      if (key === 'session.delivery_mode_append') return 'Append';
      if (key === 'session.delivery_mode_queue_description') return 'Wait until the current reply finishes';
      if (key === 'session.delivery_mode_append_description') return 'Add to the current reply at the next safe boundary';
      if (key === 'session.delivery_mode_queue_toast') return 'Current mode: Queue';
      if (key === 'session.delivery_mode_append_toast') return 'Current mode: Append';
      if (key === 'session.composer_target_label') return 'Sending to';
      if (key === 'session.composer_target_aria') {
        return `Message target: ${String(opts?.name ?? '')}`;
      }
      if (key === 'voice.notepad_transcript_attached') {
        return `Transcript attached as ${String(opts?.name ?? '')}`;
      }
      if (key === 'upload.long_text_attached') {
        return `Large pasted text attached as ${String(opts?.name ?? '')}`;
      }
      if (key === 'upload.drop_overlay_title') return 'Drop files to upload';
      if (key === 'upload.drop_overlay_hint') return 'Release anywhere in this session window';
      if (key === 'upload.transferred') return `${String(opts?.transferred ?? '')} / ${String(opts?.total ?? '')}`;
      if (key === 'upload.speed') return `${String(opts?.speed ?? '')}/s`;
      if (key === 'upload.speed_calculating') return 'Measuring speed';
      if (key === 'upload.elapsed') return `Elapsed ${String(opts?.time ?? '')}`;
      if (key === 'upload.eta') return `ETA ${String(opts?.time ?? '')}`;
      if (key === 'upload.eta_calculating') return 'Calculating ETA';
      if (key === 'upload.eta_done') return 'Complete';
      if (key === 'upload.cancel') return 'Stop';
      if (key === 'upload.cancel_named') return `Stop uploading ${String(opts?.name ?? '')}`;
      if (key === 'upload.cancel_confirm') return `Stop uploading ${String(opts?.name ?? '')}?`;
      if (key === 'upload.delete_failed') return 'Could not delete the uploaded file';
      if (key === 'upload.deleting') return 'Deleting uploaded file';
      if (key === 'upload.file_too_large') {
        return `File too large (max ${String(opts?.max ?? '')}MB)`;
      }
      if (key === 'upload.long_text_requires_attachment') {
        return 'Paste is too large for inline input here. Upload it as a file instead.';
      }
      if (key === 'upload.attachments_expand') return `+${String(opts?.count ?? 0)} more`;
      if (key === 'upload.attachments_expand_title') return `Show all ${String(opts?.total ?? 0)} attachments`;
      if (key === 'upload.attachments_collapse') return 'Show fewer';
      if (key === 'upload.attachments_collapse_title') return `Collapse ${String(opts?.total ?? 0)} attachments`;
      if (key === 'session.stop_plain') return 'Stop';
      if (key === 'session.stop_appended_queue') return 'Queued messages appended; the session is still running.';
      if (key === 'session.restart_plain') return 'Restart';
      if (key === 'session.start_fresh') return 'Start fresh';
      if (key === 'session.pin_plain') return 'Pin';
      if (key === 'session.unpin_plain') return 'Unpin';
      if (key === 'session.rename_plain') return 'Rename';
      if (key === 'session.unpin_to_stop') return 'Unpin tab first to stop';
      if (key === 'session.tab_pin') return 'Pin';
      if (key === 'session.tab_unpin') return 'Unpin';
      if (key === 'session.clone.menu') return 'Copy session group';
      if (key === 'session.supervision.quickLabel') return 'Auto';
      if (key === 'session.supervision.quickAuditLabel') return 'Audit';
      if (key === 'session.supervision.quickTitle') return 'Auto mode';
      if (key === 'session.supervision.modeSaved') return `Automatic supervision is now ${String(opts?.mode ?? '')}.`;
      if (key === 'session.supervision.modeSaveFailed') return 'Automatic supervision could not be synchronized. Please retry.';
      if (key === 'session.approval.pending') return 'Approval required';
      if (key === 'session.approval.allow') return 'Allow';
      if (key === 'session.approval.deny') return 'Deny';
      if (key === 'session.approval.tool') return `${String(opts?.tool ?? 'tool')} wants approval`;
      if (key === 'session.approval.scope') return `${String(opts?.provider ?? 'provider')} generation ${String(opts?.generation ?? '?')} tool ${String(opts?.toolUseId ?? 'tool')}`;
      if (key === 'session.approval.input') return `Input: ${String(opts?.input ?? '')}`;
      if (key === 'common.hide') return 'hide';
      if (key === 'common.show') return 'show';
      const parts = key.split('.');
      return parts[parts.length - 1];
    },
  }),
});

export const createAgentSkillsMock = () => ({
  listAgentSkills: (...args: unknown[]) => listAgentSkillsMock(...args),
});

export const createQuickInputPanelMock = () => ({
  QuickInputPanel: ({
    open,
    onSend,
    onClose,
    skills,
    onInsertSkill,
  }: {
    open: boolean;
    onSend: (text: string) => void;
    onClose?: () => void;
    skills?: Array<{ name: string; source?: string; layer?: string }>;
    onInsertSkill?: (skill: { name: string; source?: string; layer?: string }) => void;
  }) => open ? (
    <div>
      <button onClick={() => onSend('quick combo message')}>quick-panel-send</button>
      {skills?.map((s) => (
        <button
          key={`${s.name}:${s.source ?? s.layer ?? ''}`}
          data-testid={`mock-qp-skill-${s.name}`}
          onClick={() => {
            onInsertSkill?.(s);
            onClose?.();
          }}
        >
          {s.name}
        </button>
      ))}
    </div>
  ) : null,
  EMPTY_QUICK_DATA: { history: [], sessionHistory: {}, commands: [], phrases: [] },
  getNavigableHistory: (data: { history: string[]; sessionHistory: Record<string, string[]> }, sessionName?: string) => {
    if (!sessionName) return data.history;
    const sessionHist = data.sessionHistory[sessionName] ?? [];
    return sessionHist.length > 0 ? sessionHist : data.history;
  },
});

export const createVoiceOverlayMock = () => ({
  VoiceOverlay: (props: {
    open: boolean;
    onSend: (text: string) => 'accepted' | 'pending' | 'rejected';
    onClose: () => void;
    initialText?: string;
    draftScope?: string | null;
    sessionLabel?: string;
    onSendNotepad?: (request: {
      instruction: string;
      transcript: string;
      onAccepted: () => void;
    }) => Promise<'accepted' | 'pending' | 'rejected'>;
  }) => {
    voiceOverlayMock.props = props;
    const { open, onSend, onClose, initialText, onSendNotepad } = props;
    return open ? (
      <>
        <button onClick={() => {
          const text = `${initialText?.trim() ? `${initialText.trim()} ` : ''}voice combo message`;
          if (onSend(text) === 'accepted') onClose();
        }}>voice-overlay-send</button>
        <button onClick={() => {
          voiceOverlayMock.result = onSendNotepad?.({ ...voiceOverlayMock.notepad }) ?? null;
        }}>voice-notepad-send</button>
        <button onClick={onClose}>voice-overlay-close</button>
      </>
    ) : null;
  },
});

export const createAtPickerMock = () => ({
  AtPicker: ({ visible, query, onSelectAllConfig, onSelectAgent, onSelectDelegateAgent, onSelectMachine, p2pConfig, sessions, rootSession }: {
    visible: boolean;
    query?: string;
    onSelectAllConfig?: (config: unknown, rounds: number, modeOverride: string) => void;
    onSelectAgent?: (session: string, mode: string) => void;
    onSelectDelegateAgent?: (session: string) => void;
    onSelectMachine?: (refName: string, displayName: string) => void;
    p2pConfig?: { rounds?: number } | null;
    sessions?: Array<{ name: string; label?: string | null; parentSession?: string | null; isSelf?: boolean }>;
    rootSession?: string | null;
  }) => {
    const [stage, setStage] = useState<'root' | 'agents'>('root');
    if (!visible) return null;
    const visibleAgents = (sessions ?? []).filter((entry) => {
      const sameRoot = (entry.parentSession ?? entry.name) === rootSession || entry.name === rootSession;
      return sameRoot;
    });
    if (stage === 'root') {
      // The real picker leaves the chooser as soon as a query is typed; mirror
      // that here so a typed query does not look like a chooser render.
      if (query) return <div data-testid="at-picker-search" data-query={query} />;
      return (
        <div>
          <button onClick={() => onSelectAllConfig?.(p2pConfig, p2pConfig?.rounds ?? 1, 'config')}>mock-select-all-config</button>
          <button onClick={() => onSelectAllConfig?.(p2pConfig, p2pConfig?.rounds ?? 1, 'audit>review>plan')}>mock-select-all-combo</button>
          <button onClick={() => onSelectMachine?.('office-pc', 'Office PC')}>mock-select-machine</button>
          <button>files</button>
          <button onClick={() => setStage('agents')}>agents</button>
        </div>
      );
    }
    if (stage === 'agents') {
      return (
        <div>
          {visibleAgents.map((entry) => (
            <button key={entry.name} onClick={() => onSelectDelegateAgent?.(entry.name)}>
              {entry.label ?? entry.name}
            </button>
          ))}
        </div>
      );
    }
    void onSelectAgent;
    return null;
  },
});

export const createFileBrowserMock = () => ({
  FileBrowser: ({ initialPath, mode, defaultTab, changesRootPath, onConfirm }: {
    initialPath?: string;
    mode: string;
    defaultTab?: string;
    changesRootPath?: string;
    onConfirm: (paths: string[]) => void;
  }) => (
    <div
      data-testid="mock-file-browser"
      data-initial-path={initialPath ?? ''}
      data-mode={mode}
      data-default-tab={defaultTab ?? ''}
      data-changes-root-path={changesRootPath ?? ''}
    >
      <button onClick={() => onConfirm([`${initialPath ?? ''}/proposal.md`])}>mock-file-confirm</button>
    </div>
  ),
});

export const createApiMock = () => ({
  ApiError: class ApiError extends Error {
    constructor(public status: number, public code: string) {
      super(code);
    }
  },
  uploadFile: (...args: unknown[]) => uploadFileMock(...args),
  deleteAttachment: (...args: unknown[]) => deleteAttachmentMock(...args),
  getUserPref: async (key: string) => {
    if (key === 'supervision.user_default') {
      try {
        return await fetchSupervisorDefaultsMock();
      } catch {
        return null;
      }
    }
    return getUserPrefMock(key);
  },
  saveUserPref: (...args: unknown[]) => saveUserPrefMock(...args),
  fetchSupervisorDefaults: (...args: unknown[]) => fetchSupervisorDefaultsMock(...args),
  fetchSessionSupervisorDefaults: (...args: unknown[]) => fetchSupervisorDefaultsMock(...args),
  saveSessionSupervisorDefaults: async (_serverId: string, _sessionName: string, value: unknown) => value,
  patchSession: (...args: unknown[]) => patchSessionMock(...args),
  patchSessionSupervision: (...args: unknown[]) => patchSessionSupervisionMock(...args),
  patchSubSession: (...args: unknown[]) => patchSubSessionMock(...args),
  sendSessionViaHttp: (...args: unknown[]) => sendSessionViaHttpMock(...args),
  cancelSessionViaHttp: (...args: unknown[]) => cancelSessionViaHttpMock(...args),
  onUserPrefChanged: (...args: unknown[]) => onUserPrefChangedMock(...args as Parameters<typeof onUserPrefChangedMock>),
});

export const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0));

export function readBlobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read blob text'));
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.readAsText(blob);
  });
}

export const TEST_OPENSPEC_ADVANCED_ROUNDS = [
  {
    id: 'initial_audit',
    title: 'Initial audit',
    preset: 'proposal_audit',
    executionMode: 'multi_dispatch',
    permissionScope: 'analysis_only',
    timeoutMinutes: 5,
  },
  {
    id: 'implementation_plan',
    title: 'Implementation plan',
    preset: 'implementation',
    executionMode: 'single_main',
    permissionScope: 'implementation',
    timeoutMinutes: 5,
  },
] as const;

export const makeWs = (overrides: { capabilitySnapshot?: { daemonId: string; capabilities: string[]; helloEpoch: number; sentAt: number; observedAt: number } | null } = {}) => {
  const handlers = new Set<(msg: unknown) => void>();
  // Default to a fresh capability snapshot so the advanced launch gate doesn't
  // accidentally suppress envelopes in tests that don't care about it.
  const defaultSnapshot = {
    daemonId: 'daemon-test',
    capabilities: ['p2p.workflow.v1'],
    helloEpoch: 1,
    sentAt: Date.now(),
    observedAt: Date.now(),
  };
  const capabilitySnapshot = overrides.capabilitySnapshot === undefined ? defaultSnapshot : overrides.capabilitySnapshot;
  return {
    send: vi.fn(),
    sendSessionCommand: vi.fn(),
    sendSessionMessage: vi.fn(),
    // Urgent variant for stop / cancel — bypasses the probe-state gate.
    // Stop must reach the server even during a brief WS probe (`_connected
    // = false` for ~50-200ms after focus/visibility ticks).
    sendSessionCommandUrgent: vi.fn(),
    cloneSessionGroup: vi.fn(),
    cancelSessionGroupClone: vi.fn(),
    sendInput: vi.fn(),
    requestSessionList: vi.fn(),
    p2pStatus: vi.fn(),
    p2pListDiscussions: vi.fn(),
    subscribeTransportSession: vi.fn(),
    unsubscribeTransportSession: vi.fn(),
    respondTransportApproval: vi.fn(),
    connected: true,
    targetsServer: vi.fn((_serverId: string) => true),
    subSessionSetModel: vi.fn(),
    fsListDir: vi.fn(() => 'openspec-request'),
    onMessage: vi.fn((handler: (msg: unknown) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    }),
    getDaemonCapabilitySnapshot: vi.fn(() => capabilitySnapshot),
    onDaemonCapabilitySnapshot: vi.fn(() => () => {}),
    isDaemonCapabilityStale: vi.fn(() => false),
    emit: (msg: unknown) => {
      handlers.forEach((handler) => handler(msg));
    },
  };
};

export function confirmAppendAll(): void {
  fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append_all' }));
  fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append_all_confirm' }));
}

/** Helpers accept either path (regular `sendSessionCommand` or the urgent
 *  variant `sendSessionCommandUrgent`) — caller's choice depends on whether
 *  `text` is `/stop` (urgent) or anything else (regular). Tests that need
 *  to pin the URGENT contract specifically assert on
 *  `sendSessionCommandUrgent` directly. */
export function gatherSendCalls(ws: ReturnType<typeof makeWs>): Array<Record<string, unknown>> {
  return [
    ...ws.sendSessionCommand.mock.calls,
    ...ws.sendSessionCommandUrgent.mock.calls,
  ]
    .filter(([cmd]) => cmd === 'send')
    .map(([, p]) => p as Record<string, unknown>);
}

export function gatherCancelCalls(ws: ReturnType<typeof makeWs>): Array<Record<string, unknown>> {
  return [
    ...ws.sendSessionCommand.mock.calls,
    ...ws.sendSessionCommandUrgent.mock.calls,
  ]
    .filter(([cmd]) => cmd === 'cancel')
    .map(([, p]) => p as Record<string, unknown>);
}

export function expectSendPayload(ws: ReturnType<typeof makeWs>, payload: Record<string, unknown>): void {
  expect(gatherSendCalls(ws)).toContainEqual(expect.objectContaining({
    ...payload,
    commandId: expect.any(String),
  }));
}

export function expectCancelPayload(ws: ReturnType<typeof makeWs>, payload: Record<string, unknown>): void {
  expect(gatherCancelCalls(ws)).toContainEqual(expect.objectContaining({
    ...payload,
    commandId: expect.any(String),
  }));
}

export function expectUrgentCancelPayload(ws: ReturnType<typeof makeWs>, payload: Record<string, unknown>): void {
  expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('cancel', expect.objectContaining({
    ...payload,
    commandId: expect.any(String),
  }));
  expect(ws.sendSessionCommand).not.toHaveBeenCalledWith('cancel', expect.objectContaining(payload));
}

export function expectLastSendPayload(ws: ReturnType<typeof makeWs>, payload: Record<string, unknown>): void {
  const calls = gatherSendCalls(ws);
  expect(calls.length).toBeGreaterThan(0);
  expect(calls[calls.length - 1]).toEqual(expect.objectContaining({
    ...payload,
    commandId: expect.any(String),
  }));
}

export const makeQuickData = () => ({
  data: { history: [], sessionHistory: {}, commands: [], phrases: [] },
  loaded: true,
  recordHistory: vi.fn(),
  addCommand: vi.fn(),
  addPhrase: vi.fn(),
  removeCommand: vi.fn(),
  removePhrase: vi.fn(),
  removeHistory: vi.fn(),
  removeSessionHistory: vi.fn(),
  clearHistory: vi.fn(),
  clearSessionHistory: vi.fn(),
});

export const makeSession = (overrides: Partial<SessionInfo> = {}): SessionInfo => ({
  name: 'my-session',
  project: 'my-project',
  role: 'w1',
  agentType: 'worker',
  state: 'idle',
  ...overrides,
});

export const makeTransportSession = (overrides: Partial<SessionInfo> = {}): SessionInfo => makeSession({
  agentType: 'codex-sdk',
  runtimeType: 'transport',
  queueEpoch: 'queue-epoch-1',
  queueAuthorityId: 'queue-authority-1',
  transportPendingMessageVersion: 0,
  ...overrides,
});

export const mainSession = makeSession({
  name: 'deck_my-project_brain',
  project: 'my-project',
  role: 'brain',
  label: 'brain',
});

export const subSession = (name: string, label: string): SessionInfo =>
  makeSession({
    name,
    project: 'my-project',
    role: label,
    label,
    agentType: 'codex',
  });



export function setupSessionControlsAfterEach(resetPrefCache: () => void): void {
  cleanup();
  resetPrefCache();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: DEFAULT_INNER_WIDTH });
}

export function setupSessionControlsBeforeEach(): void {
  vi.clearAllMocks();
  voiceOverlayMock.onResult = null;
  voiceOverlayMock.onListeningChange = null;
  voiceOverlayMock.startListening = vi.fn(async (onResult, onListeningChange) => {
    voiceOverlayMock.onResult = onResult;
    voiceOverlayMock.onListeningChange = onListeningChange ?? null;
    onListeningChange?.(true);
    return true;
  });
  voiceOverlayMock.stopListening = vi.fn(async () => {
    voiceOverlayMock.onListeningChange?.(false);
  });
  mockI18n.language = undefined;
  mockI18n.resolvedLanguage = undefined;
  deleteAttachmentMock.mockResolvedValue(undefined);
  execCommandMock.mockImplementation((_command: string, _ui?: boolean, value?: string) => {
    const active = document.activeElement as HTMLDivElement | null;
    if (active && typeof active.textContent === 'string') {
      active.textContent = `${active.textContent}${String(value ?? '')}`;
    }
    return true;
  });
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    value: execCommandMock,
  });
  sessionStorage.clear();
  localStorage.clear();
  getUserPrefMock.mockResolvedValue(null);
  fetchSupervisorDefaultsMock.mockResolvedValue(null);
  patchSessionMock.mockResolvedValue(undefined);
  patchSessionSupervisionMock.mockImplementation(async (_serverId: unknown, _sessionName: unknown, supervision: unknown) => ({ supervision }));
  patchSubSessionMock.mockResolvedValue(undefined);
  listAgentSkillsMock.mockReset().mockResolvedValue([]);
  sendSessionViaHttpMock.mockReset().mockResolvedValue(undefined);
  cancelSessionViaHttpMock.mockReset().mockResolvedValue(undefined);
  directFileTransferMocks.prewarmDirectFileLease.mockReset().mockReturnValue(undefined);
  directFileTransferMocks.uploadFileWithDirectFallback.mockReset();
  directFileTransferMocks.useUploadFileWithDirectFallbackMock = false;
  getUserPrefMock.mockImplementation(async (key: unknown) => {
    if (typeof key === 'string' && key.startsWith('p2p_session_config:')) {
      return JSON.stringify({
        sessions: {
          deck_sub_abc: { enabled: true, mode: 'audit' },
        },
        rounds: 3,
      });
    }
    return null;
  });
  saveUserPrefMock.mockResolvedValue(undefined);
}
