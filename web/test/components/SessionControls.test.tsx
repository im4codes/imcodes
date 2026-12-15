/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { h } from 'preact';
import { render, screen, fireEvent, cleanup, within, waitFor, act } from '@testing-library/preact';
import { TRANSPORT_QUEUE_COMMANDS } from '../../../shared/transport-queue-types.js';
import { SESSION_SEND_DELIVERY_MODES } from '../../../shared/session-send-delivery.js';
import { selectQueueDeliveryMode } from '../fixtures/delivery-mode.js';
import { useRef, useState } from 'preact/hooks';
import { FILE_TRANSFER_LIMITS } from '../../../shared/transport/file-transfer.js';
import { DIRECT_FILE_TRANSFER_ERROR } from '../../../shared/direct-file-transfer.js';
import { HERMES_AGENT_PROVIDER_ID } from '../../../shared/hermes-agent.js';
import { AGY_SDK_PROVIDER_ID } from '../../../shared/agy-agent.js';
import { readFileSync } from 'node:fs';
import * as haptics from '../../src/util/haptics.js';
import { resolve } from 'node:path';
import { SUPPORTED_LOCALES } from '../../src/i18n/locales/index.js';
import { applyUiScale } from '../../src/ui-scale.js';
import { __resetPrefCacheForTests } from '../../src/hooks/usePref.js';
import { PREF_KEY_AUTO_DICTATE_ON_FOCUS } from '../../src/constants/prefs.js';
import { setFileRelayUser } from '../../src/r2-relay-preference.js';

const DEFAULT_INNER_WIDTH = 1280;
const { mockI18n, directFileTransferMocks, voiceOverlayMock } = vi.hoisted(() => ({
  mockI18n: { language: undefined as string | undefined, resolvedLanguage: undefined as string | undefined },
  directFileTransferMocks: {
    prewarmDirectFileLease: vi.fn<(...args: unknown[]) => (() => void) | undefined>(() => undefined),
    uploadFileWithDirectFallback: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    useUploadFileWithDirectFallbackMock: false,
  },
  // What the stub overlay last received, and the reviewed notepad it sends.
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
}));

if (!HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = vi.fn();
}

vi.mock('react-i18next', () => ({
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
}));

vi.mock('../../src/direct-file-transfer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/direct-file-transfer.js')>();
  return {
    ...actual,
    prewarmDirectFileLease: directFileTransferMocks.prewarmDirectFileLease,
    uploadFileWithDirectFallback: (...args: Parameters<typeof actual.uploadFileWithDirectFallback>) => (
      directFileTransferMocks.useUploadFileWithDirectFallbackMock
        ? directFileTransferMocks.uploadFileWithDirectFallback(...args)
        : actual.uploadFileWithDirectFallback(...args)
    ),
  };
});

const listAgentSkillsMock = vi.fn().mockResolvedValue([]);
vi.mock('../../src/api/agent-skills.js', () => ({
  listAgentSkills: (...args: unknown[]) => listAgentSkillsMock(...args),
}));

vi.mock('../../src/components/QuickInputPanel.js', () => ({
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
}));

vi.mock('../../src/components/VoiceOverlay.js', () => ({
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
}));

vi.mock('../../src/components/VoiceInput.js', () => ({
  isAvailable: () => voiceOverlayMock.inputAvailable,
  startListening: (...args: [
    (text: string, isFinal: boolean) => void,
    ((listening: boolean) => void)?,
    ((error: string) => void)?,
    unknown?,
  ]) => {
    voiceOverlayMock.onResult = args[0];
    voiceOverlayMock.onListeningChange = args[1] ?? null;
    if (voiceOverlayMock.startListening) {
      return voiceOverlayMock.startListening(...args);
    }
    args[1]?.(true);
    return Promise.resolve(true);
  },
  stopListening: (options?: { abort?: boolean }) => {
    if (voiceOverlayMock.stopListening) {
      return voiceOverlayMock.stopListening(options);
    }
    voiceOverlayMock.onListeningChange?.(false);
    return Promise.resolve();
  },
  onAudioLevel: vi.fn(),
  onModelLoading: vi.fn(),
  primeVoiceGesture: vi.fn(() => true),
  cancelVoiceGesturePrime: vi.fn(),
}));

vi.mock('../../src/components/AtPicker.js', () => ({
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
}));

vi.mock('../../src/components/file-browser-lazy.js', () => ({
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
}));

const uploadFileMock = vi.fn();
const deleteAttachmentMock = vi.fn();
const execCommandMock = vi.fn(() => true);
const getUserPrefMock = vi.fn().mockResolvedValue(null);
const saveUserPrefMock = vi.fn().mockResolvedValue(undefined);
const fetchSupervisorDefaultsMock = vi.fn().mockResolvedValue(null);
const patchSessionMock = vi.fn().mockResolvedValue(undefined);
const patchSessionSupervisionMock = vi.fn().mockResolvedValue(null);
const patchSubSessionMock = vi.fn().mockResolvedValue(undefined);
const sendSessionViaHttpMock = vi.fn().mockResolvedValue(undefined);
const cancelSessionViaHttpMock = vi.fn().mockResolvedValue(undefined);
const onUserPrefChangedMock = vi.fn((cb: (key: string, value: unknown) => void) => {
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ key?: string; value?: unknown }>).detail;
    if (!detail?.key) return;
    cb(detail.key, detail.value);
  };
  window.addEventListener('imcodes:user-pref-changed', handler as EventListener);
  return () => window.removeEventListener('imcodes:user-pref-changed', handler as EventListener);
});
vi.mock('../../src/api.js', () => ({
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
}));

import { OpenSpecAutoDeliverLauncher } from '../../src/components/OpenSpecAutoDeliver.js';
import {
  COMPOSER_HEIGHT_STORAGE_KEY,
  OPENSPEC_LIST_REQUEST_TIMEOUT_MS,
  SessionControls,
  isCaretAtComposerLineBoundary,
  readComposerElementText,
  resetPendingUploadRecoveryForTests,
} from '../../src/components/SessionControls.js';
import { DirectFileTransferFailure } from '../../src/direct-file-transfer.js';
import { __resetPrefCacheForTests } from '../../src/hooks/usePref.js';
import type { SessionInfo } from '../../src/types.js';
import { INLINE_PASTE_TEXT_CHAR_LIMIT } from '../../src/composer-inline-limit.js';
import { voiceNotepadDraftKey } from '../../src/voice-notepad.js';
import { DAEMON_MSG } from '@shared/daemon-events.js';
import { P2P_CONFIG_MSG } from '@shared/p2p-config-events.js';
import { TRANSPORT_MSG } from '@shared/transport-events.js';

const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0));

function readBlobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read blob text'));
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.readAsText(blob);
  });
}

const TEST_OPENSPEC_ADVANCED_ROUNDS = [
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

const makeWs = (overrides: { capabilitySnapshot?: { daemonId: string; capabilities: string[]; helloEpoch: number; sentAt: number; observedAt: number } | null } = {}) => {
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

function confirmAppendAll(): void {
  fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append_all' }));
  fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append_all_confirm' }));
}

/** Helpers accept either path (regular `sendSessionCommand` or the urgent
 *  variant `sendSessionCommandUrgent`) — caller's choice depends on whether
 *  `text` is `/stop` (urgent) or anything else (regular). Tests that need
 *  to pin the URGENT contract specifically assert on
 *  `sendSessionCommandUrgent` directly. */
function gatherSendCalls(ws: ReturnType<typeof makeWs>): Array<Record<string, unknown>> {
  return [
    ...ws.sendSessionCommand.mock.calls,
    ...ws.sendSessionCommandUrgent.mock.calls,
  ]
    .filter(([cmd]) => cmd === 'send')
    .map(([, p]) => p as Record<string, unknown>);
}

function gatherCancelCalls(ws: ReturnType<typeof makeWs>): Array<Record<string, unknown>> {
  return [
    ...ws.sendSessionCommand.mock.calls,
    ...ws.sendSessionCommandUrgent.mock.calls,
  ]
    .filter(([cmd]) => cmd === 'cancel')
    .map(([, p]) => p as Record<string, unknown>);
}

function expectSendPayload(ws: ReturnType<typeof makeWs>, payload: Record<string, unknown>): void {
  expect(gatherSendCalls(ws)).toContainEqual(expect.objectContaining({
    ...payload,
    commandId: expect.any(String),
  }));
}

function expectCancelPayload(ws: ReturnType<typeof makeWs>, payload: Record<string, unknown>): void {
  expect(gatherCancelCalls(ws)).toContainEqual(expect.objectContaining({
    ...payload,
    commandId: expect.any(String),
  }));
}

function expectUrgentCancelPayload(ws: ReturnType<typeof makeWs>, payload: Record<string, unknown>): void {
  expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('cancel', expect.objectContaining({
    ...payload,
    commandId: expect.any(String),
  }));
  expect(ws.sendSessionCommand).not.toHaveBeenCalledWith('cancel', expect.objectContaining(payload));
}

function expectLastSendPayload(ws: ReturnType<typeof makeWs>, payload: Record<string, unknown>): void {
  const calls = gatherSendCalls(ws);
  expect(calls.length).toBeGreaterThan(0);
  expect(calls[calls.length - 1]).toEqual(expect.objectContaining({
    ...payload,
    commandId: expect.any(String),
  }));
}

const makeQuickData = () => ({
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

const makeSession = (overrides: Partial<SessionInfo> = {}): SessionInfo => ({
  name: 'my-session',
  project: 'my-project',
  role: 'w1',
  agentType: 'worker',
  state: 'idle',
  ...overrides,
});

const makeTransportSession = (overrides: Partial<SessionInfo> = {}): SessionInfo => makeSession({
  agentType: 'codex-sdk',
  runtimeType: 'transport',
  queueEpoch: 'queue-epoch-1',
  queueAuthorityId: 'queue-authority-1',
  transportPendingMessageVersion: 0,
  ...overrides,
});

const mainSession = makeSession({
  name: 'deck_my-project_brain',
  project: 'my-project',
  role: 'brain',
  label: 'brain',
});

const subSession = (name: string, label: string): SessionInfo =>
  makeSession({
    name,
    project: 'my-project',
    role: label,
    label,
    agentType: 'codex',
  });

async function openVoiceComboConfirmation(ws: ReturnType<typeof makeWs>, sessionName: string) {
  const attachmentPath = `/tmp/${sessionName}.png`;
  sessionStorage.setItem(`rcc_draft_attachments_session:${sessionName}`, JSON.stringify([{
    path: attachmentPath,
    name: `${sessionName}.png`,
    seq: 1,
  }]));
  const onSend = vi.fn();
  render(
    <SessionControls
      ws={ws as any}
      activeSession={makeSession({ name: sessionName })}
      quickData={makeQuickData() as any}
      onSend={onSend}
    />,
  );
  await flushAsync();
  await waitFor(() => expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1'));

  fireEvent.click(screen.getByTitle('voice_input'));
  const input = screen.getByRole('textbox') as HTMLDivElement;
  input.textContent = '@';
  fireEvent.input(input);
  fireEvent.click(screen.getByText('mock-select-all-combo'));
  const voiceSend = screen.getByText('voice-overlay-send');
  fireEvent.click(voiceSend);

  const dialog = screen.getByText('combo_send_confirm_title').closest('.dialog') as HTMLElement;
  return { attachmentPath, dialog, onSend, voiceSend };
}



describe('SessionControls', () => {
afterEach(() => {
  cleanup();
  __resetPrefCacheForTests();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: DEFAULT_INNER_WIDTH });
});

  beforeEach(() => {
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
  });

  it('renders input and send button', () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    expect(screen.getByRole('textbox')).toBeDefined();
    expect(screen.getByRole('button', { name: /send/i })).toBeDefined();
  });

  it('prewarms the selected daemon for chat attachments and releases on disconnect or server change', () => {
    const ws = makeWs();
    ws.targetsServer.mockImplementation((candidate: string) => candidate === 'srv-1');
    const releaseOnDisconnect = vi.fn();
    directFileTransferMocks.prewarmDirectFileLease.mockReturnValueOnce(releaseOnDisconnect);
    const view = render(
      <SessionControls
        ws={ws as any}
        connected
        serverId="srv-1"
        activeSession={makeSession({ name: 'deck_attachment_brain' })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(directFileTransferMocks.prewarmDirectFileLease).toHaveBeenCalledWith(ws, 'srv-1');

    view.rerender(
      <SessionControls
        ws={ws as any}
        connected={false}
        serverId="srv-1"
        activeSession={makeSession({ name: 'deck_attachment_brain' })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(releaseOnDisconnect).toHaveBeenCalledOnce();

    const releaseOnServerChange = vi.fn();
    directFileTransferMocks.prewarmDirectFileLease.mockReturnValueOnce(releaseOnServerChange);
    view.rerender(
      <SessionControls
        ws={ws as any}
        connected
        serverId="srv-1"
        activeSession={makeSession({ name: 'deck_attachment_brain' })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(directFileTransferMocks.prewarmDirectFileLease).toHaveBeenCalledTimes(2);

    view.rerender(
      <SessionControls
        ws={ws as any}
        connected
        serverId="srv-2"
        activeSession={makeSession({ name: 'deck_attachment_brain' })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(releaseOnServerChange).toHaveBeenCalledOnce();
    expect(directFileTransferMocks.prewarmDirectFileLease).toHaveBeenCalledTimes(2);
  });

  it('does not request chat attachment prewarm while disconnected', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        connected={false}
        serverId="srv-1"
        activeSession={makeSession({ name: 'deck_attachment_brain' })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(directFileTransferMocks.prewarmDirectFileLease).not.toHaveBeenCalled();
  });

  it('shares top-edge desktop resizing across every window and persists it', async () => {
    render(
      <>
        <SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'main-window' })} quickData={makeQuickData() as any} />
        <SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'sub-window' })} quickData={makeQuickData() as any} />
      </>,
    );
    const inputs = screen.getAllByRole('textbox') as HTMLDivElement[];
    inputs[0].getBoundingClientRect = () => ({
      width: 600,
      height: 80,
      top: 0,
      right: 600,
      bottom: 80,
      left: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const topEdge = document.querySelector('.controls-composer-resize-edge') as HTMLDivElement;
    // Older jsdom releases do not expose `onpointerdown`, so Preact's event
    // compatibility path registers the listener with the original casing.
    const pointerDownEventName = 'onpointerdown' in topEdge ? 'pointerdown' : 'PointerDown';
    fireEvent(topEdge, new MouseEvent(pointerDownEventName, {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientY: 200,
    }));
    expect(document.body.classList.contains('composer-height-resizing')).toBe(true);
    expect(document.body.classList.contains('composer-height-resizing-top')).toBe(true);

    // Dragging the top edge UP grows the composer: the box keeps its footing on
    // the bottom and rises, so an upward pointer must add height, not subtract.
    fireEvent(window, new MouseEvent('pointermove', { clientY: 120 }));
    await waitFor(() => {
      for (const input of inputs) {
        expect(input.style.height).toBe('160px');
      }
    });
    fireEvent(window, new MouseEvent('pointerup', { clientY: 120 }));
    expect(localStorage.getItem(COMPOSER_HEIGHT_STORAGE_KEY)).toBe('160');
    expect(document.body.classList.contains('composer-height-resizing')).toBe(false);

    // And dragging back down shrinks it.
    fireEvent(topEdge, new MouseEvent(pointerDownEventName, {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientY: 200,
    }));
    fireEvent(window, new MouseEvent('pointermove', { clientY: 240 }));
    await waitFor(() => {
      for (const input of inputs) {
        expect(input.style.height).toBe('120px');
      }
    });
    fireEvent(window, new MouseEvent('pointerup', { clientY: 240 }));
    expect(localStorage.getItem(COMPOSER_HEIGHT_STORAGE_KEY)).toBe('120');

    cleanup();
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    expect((screen.getByRole('textbox') as HTMLDivElement).style.height).toBe('120px');
  });

  // The corner grip was removed when the controls moved under the input. If it
  // ever comes back it will land either stranded mid-box or on top of Send.
  it('renders no corner resize grip', () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    expect(document.querySelector('.controls-composer-resize-corner')).toBeNull();
    expect(document.querySelector('.controls-composer-resize-handle')).toBeNull();
    expect(document.querySelector('.controls-composer-resize-edge')).not.toBeNull();
  });

  it('keeps the shared desktop height and resize affordance out of the mobile composer', () => {
    localStorage.setItem(COMPOSER_HEIGHT_STORAGE_KEY, '180');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });

    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);

    const input = screen.getByRole('textbox') as HTMLDivElement;
    expect(screen.queryByRole('separator', { name: 'Resize message input' })).toBeNull();
    expect(screen.queryByRole('separator', { name: 'Resize message input from top edge' })).toBeNull();
    expect(input.style.height).toBe('');
  });

  it('keeps compact transport cards to one-row input semantics and reuses the left queue-aware Stop toolbar', () => {
    localStorage.setItem(COMPOSER_HEIGHT_STORAGE_KEY, '180');

    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ runtimeType: 'transport', state: 'running' })}
        quickData={makeQuickData() as any}
        compact
      />,
    );

    const stop = screen.getByRole('button', { name: 'Stop' });
    const shortcuts = document.querySelector('.shortcuts-transport');
    expect(shortcuts?.firstElementChild).toBe(stop);
    expect(screen.queryByRole('separator', { name: 'Resize message input from top edge' })).toBeNull();
    expect((screen.getByRole('textbox') as HTMLDivElement).style.height).toBe('');
  });

  it('shows copy group action only for main-session controls and hides it from sub/compact surfaces', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        serverId="server-1"
        sessions={[mainSession]}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByTitle('actions'));
    expect(screen.getByText('Copy session group')).toBeDefined();
    fireEvent.click(screen.getByText('Copy session group'));
    expect(screen.getByRole('dialog')).toBeDefined();
    expect(screen.getByDisplayValue('deck_my-project_brain')).toBeDefined();
    expect(screen.getByText('deck_my_project_1_brain')).toBeDefined();
    expect(screen.queryByText('brain copy')).toBeNull();

    cleanup();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        subSessionId="abc"
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByTitle('actions'));
    expect(screen.queryByText('Copy session group')).toBeNull();

    cleanup();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={subSession('deck_sub_worker', 'Worker')}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByTitle('actions'));
    expect(screen.queryByText('Copy session group')).toBeNull();

    cleanup();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        compact
      />,
    );

    expect(screen.queryByTitle('actions')).toBeNull();
    expect(screen.queryByText('Copy session group')).toBeNull();
  });

  it('pins and unpins the active session from the session actions menu', () => {
    const onToggleSessionPin = vi.fn();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        onToggleSessionPin={onToggleSessionPin}
      />,
    );

    fireEvent.click(screen.getByTitle('actions'));
    fireEvent.click(screen.getByText('Pin'));
    expect(onToggleSessionPin).toHaveBeenCalledWith('deck_my-project_brain');
    expect(screen.queryByText('Pin')).toBeNull();

    cleanup();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessionPinned
        onToggleSessionPin={onToggleSessionPin}
      />,
    );

    fireEvent.click(screen.getByTitle('actions'));
    fireEvent.click(screen.getByText('Unpin'));
    expect(onToggleSessionPin).toHaveBeenLastCalledWith('deck_my-project_brain');
  });

  it('shows typed colored icons for every session action menu option', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        serverId="server-1"
        sessions={[mainSession]}
        quickData={makeQuickData() as any}
        onSettings={vi.fn()}
        onToggleSessionPin={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTitle('actions'));
    const menu = document.querySelector('.session-actions-menu') as HTMLElement;
    expect(menu).toBeTruthy();

    const expected: Array<[string, string]> = [
      ['Pin', 'session-action-menu-icon-pin'],
      ['Restart', 'session-action-menu-icon-restart'],
      ['Start fresh', 'session-action-menu-icon-new'],
      ['Rename', 'session-action-menu-icon-rename'],
      ['settings', 'session-action-menu-icon-settings'],
      ['Copy session group', 'session-action-menu-icon-clone'],
      ['Stop', 'session-action-menu-icon-stop'],
    ];

    for (const [label, iconClass] of expected) {
      const button = within(menu).getByRole('button', { name: label });
      expect(button.querySelector(`.${iconClass}`)).toBeTruthy();
    }
  });

  it('uses the same unpin-first stop guard in the session action menu', () => {
    const onStopProject = vi.fn();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        onStopProject={onStopProject}
        stopBlockedByPinned
      />,
    );

    fireEvent.click(screen.getByTitle('actions'));
    const stopButton = screen.getByRole('button', { name: /unpin tab first to stop/i });
    expect((stopButton as HTMLButtonElement).disabled).toBe(true);
    expect(stopButton.querySelector('.session-action-menu-icon-unpin')).toBeTruthy();
    expect(onStopProject).not.toHaveBeenCalled();
  });

  it('hides the pin action from sub-session and compact action menus', () => {
    const onToggleSessionPin = vi.fn();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        subSessionId="abc"
        quickData={makeQuickData() as any}
        onToggleSessionPin={onToggleSessionPin}
      />,
    );

    fireEvent.click(screen.getByTitle('actions'));
    expect(screen.queryByText('Pin')).toBeNull();

    cleanup();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        compact
        onToggleSessionPin={onToggleSessionPin}
      />,
    );

    expect(screen.queryByTitle('actions')).toBeNull();
    expect(screen.queryByText('Pin')).toBeNull();
  });

  it('keeps openspec through p2p settings controls visible in compact card mode', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ projectDir: '/tmp/project' })}
        quickData={makeQuickData() as any}
        compact
      />,
    );
    expect(screen.getByText('OpenSpec')).toBeDefined();
    expect(screen.getByText('Team')).toBeDefined();
    expect(screen.getByLabelText('settings_button')).toBeDefined();
    expect(document.querySelector('.shortcuts')).toBeNull();
  });

  it('hides OpenSpec for mobile Shell and gives the whole toolbar row to shortcuts', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({
          name: 'deck_proj_shell',
          agentType: 'shell',
          projectDir: '/tmp/project',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.queryByText('OpenSpec')).toBeNull();
    const row = container.querySelector('.shortcuts-row');
    const shortcuts = row?.querySelector('.shortcuts');
    expect(shortcuts).toBeTruthy();
    expect(shortcuts?.querySelector('.shell-quick-trigger')).toBeTruthy();
    expect(row?.querySelector('.shortcuts-meta-scroll')).toBeNull();
    expect(row?.children).toHaveLength(1);
    expect(row?.firstElementChild).toBe(shortcuts);
  });

  it('reports card overlay state when compact dropdowns open', () => {
    const onOverlayOpenChange = vi.fn();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ projectDir: '/tmp/project' })}
        quickData={makeQuickData() as any}
        compact
        onOverlayOpenChange={onOverlayOpenChange}
      />,
    );

    fireEvent.click(screen.getByText('OpenSpec'));
    expect(onOverlayOpenChange).toHaveBeenLastCalledWith(true);
    expect(document.querySelector('.menu-dropdown-openspec')).toBeTruthy();

    fireEvent.mouseDown(document.body);
    expect(onOverlayOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('shows shortcut triggers and the upload hint on the second desktop placeholder line', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: DEFAULT_INNER_WIDTH });
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    expect(document.querySelector('.controls-input')?.getAttribute('data-placeholder')).toBe('Send to my-project…\n/ commands · # phrases · @ files/agents · ; aliases · ^ nodes · % tasks · paste or drag files');
  });

  it('keeps the placeholder short on mobile', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const view = render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    expect(document.querySelector('.controls-input')?.getAttribute('data-placeholder')).toBe('Hold to talk · tap to type');
    voiceOverlayMock.inputAvailable = false;
    try {
      view.rerender(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
      expect(document.querySelector('.controls-input')?.getAttribute('data-placeholder')).toBe('Send to my-project…');
    } finally {
      voiceOverlayMock.inputAvailable = true;
    }
  });

  it('shows the current desktop target on focus and tracks session switches', () => {
    const firstSession = makeSession({ name: 'deck_project_brain', project: 'project-a', label: 'Main workspace' });
    const secondSession = makeSession({ name: 'deck_sub_monitor', project: 'project-a', label: 'Monitor' });
    const view = render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={firstSession}
        sessionDisplayName="Main workspace"
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;

    expect(screen.queryByRole('status', { name: 'Message target: Main workspace' })).toBeNull();
    act(() => input.focus());

    const firstTarget = screen.getByRole('status', { name: 'Message target: Main workspace' });
    expect(firstTarget.querySelector('.controls-target-label')?.textContent).toBe('Sending to');
    expect(firstTarget.querySelector('.controls-target-name')?.textContent).toBe('Main workspace');
    expect(firstTarget.querySelector('.controls-target-name')?.getAttribute('title')).toBe('Main workspace');

    input.textContent = 'check production';
    fireEvent.input(input);

    view.rerender(
      <SessionControls
        ws={makeWs() as any}
        activeSession={secondSession}
        subSessionId="monitor"
        sessionDisplayName="Production monitor with a deliberately long tab name"
        quickData={makeQuickData() as any}
        sessions={[firstSession]}
        subSessions={[{
          sessionName: secondSession.name,
          type: secondSession.agentType,
          label: secondSession.label,
          state: secondSession.state,
          parentSession: firstSession.name,
        }]}
      />,
    );
    const switchedTarget = screen.getByRole('status', {
      name: 'Message target: Main workspace → Production monitor with a deliberately long tab name',
    });
    expect(switchedTarget.querySelector('.controls-target-parent')?.textContent).toBe('Main workspace');
    expect(switchedTarget.querySelector('.controls-target-arrow')?.textContent).toBe('→');
    expect(switchedTarget.querySelector('.controls-target-child')?.textContent)
      .toBe('Production monitor with a deliberately long tab name');
    expect(switchedTarget.querySelector('.controls-target-name')?.getAttribute('title'))
      .toBe('Main workspace → Production monitor with a deliberately long tab name');

    const switchedInput = screen.getByRole('textbox') as HTMLDivElement;
    switchedInput.textContent = '@';
    fireEvent.input(switchedInput);
    expect(document.querySelector('.controls-target-bubble')).toBeNull();
    expect(screen.getByRole('button', { name: 'files' })).toBeDefined();

    switchedInput.textContent = '';
    fireEvent.input(switchedInput);
    expect(screen.getByRole('status', {
      name: 'Message target: Main workspace → Production monitor with a deliberately long tab name',
    })).toBeDefined();
    act(() => switchedInput.blur());
    expect(document.querySelector('.controls-target-bubble')).toBeNull();
  });

  it('keeps the target bubble while focused after sending and never shows it on mobile', () => {
    const ws = makeWs();
    const desktop = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_monitor', label: 'Monitor' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    act(() => input.focus());
    expect(document.querySelector('.controls-target-bubble')).toBeTruthy();
    input.textContent = 'status';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(document.querySelector('.controls-target-bubble')).toBeTruthy();
    act(() => input.blur());
    expect(document.querySelector('.controls-target-bubble')).toBeNull();
    desktop.unmount();

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'deck_sub_monitor', label: 'Monitor' })}
        quickData={makeQuickData() as any}
      />,
    );
    const mobileInput = screen.getByRole('textbox') as HTMLDivElement;
    act(() => mobileInput.focus());
    mobileInput.textContent = 'status';
    fireEvent.input(mobileInput);
    expect(document.querySelector('.controls-target-bubble')).toBeNull();
  });

  it('keeps the desktop target bubble in the Stop toolbar instead of over the upload list', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeTransportSession({ name: 'deck_project_brain', label: 'Main workspace' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    act(() => input.focus());

    const target = screen.getByRole('status', { name: 'Message target: Main workspace' });
    const stop = screen.getByRole('button', { name: 'Stop' });
    expect(target.parentElement).toBe(stop.parentElement);
    expect(target.parentElement?.classList.contains('shortcuts')).toBe(true);
    expect(target.closest('.controls-composer')).toBeNull();
  });


  it('uses the parent connected prop instead of a stale ws.connected getter', () => {
    const ws = makeWs() as any;
    ws.connected = false;
    render(
      <SessionControls
        ws={ws}
        connected={true}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(document.querySelector('.controls-input')?.getAttribute('data-placeholder')).toBe('Send to my-project…\n/ commands · # phrases · @ files/agents · ; aliases · ^ nodes · % tasks · paste or drag files');
  });

  it('shows embedded voice and paste flush right without compact send when empty on mobile, and reveals enabled compact send on input', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    expect(document.querySelector('.btn-send-embedded-compact')).toBeNull();
    expect(document.querySelector('.btn-voice-embedded')).toBeTruthy();
    expect(document.querySelector('.btn-paste-embedded')).toBeTruthy();
    expect(document.querySelector('.controls-composer-trailing-reserve-send')).toBeNull();
    expect(screen.getByTitle('voice_input')).toBeDefined();

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'hi';
    fireEvent.input(input);
    const sendBtn = document.querySelector('.btn-send-embedded-compact') as HTMLButtonElement | null;
    expect(sendBtn).toBeTruthy();
    expect(sendBtn!.disabled).toBe(false);
  });

  it('uses an icon-only mobile delivery toggle and places attachment after voice inside the composer', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-mobile-compose"
        activeSession={makeTransportSession({ name: 'transport-mobile' })}
        quickData={makeQuickData() as any}
      />,
    );
    const toggle = screen.getByRole('button', {
      name: 'Append: Add to the current reply at the next safe boundary',
    });
    expect(toggle.classList.contains('composer-delivery-mode-mobile')).toBe(true);
    expect(toggle.textContent).toBe('');

    const trailing = container.querySelector('.controls-composer-trailing-actions');
    expect(trailing).toBeTruthy();
    expect(trailing!.classList.contains('controls-composer-trailing-reserve-send')).toBe(false);
    expect(Array.from(trailing!.children).map((node) => (node as HTMLElement).className)).toEqual([
      expect.stringContaining('btn-voice-embedded'),
      expect.stringContaining('btn-paste-embedded'),
      expect.stringContaining('btn-attachment-embedded'),
    ]);
    expect(trailing!.querySelector('.btn-send-embedded-compact')).toBeNull();
    expect(screen.getAllByTitle('upload_file')).toHaveLength(1);
  });

  it('shows the current delivery mode in a toast after each mobile toggle', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeTransportSession({ name: 'transport-mobile-toast' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', {
      name: 'Append: Add to the current reply at the next safe boundary',
    }));
    const queueToast = screen.getByText('Current mode: Queue').closest('[role="status"]');
    expect(queueToast?.classList.contains('is-queue')).toBe(true);

    fireEvent.click(screen.getByRole('button', {
      name: 'Queue: Wait until the current reply finishes',
    }));
    const appendToast = screen.getByText('Current mode: Append').closest('[role="status"]');
    expect(appendToast?.classList.contains('is-append')).toBe(true);
    expect(screen.queryByText('Current mode: Queue')).toBeNull();
  });

  it('transforms the embedded voice button into a compact inline dictation toggle after typing on mobile and inserts at any cursor position across stop/restart', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;

    // Empty mobile composer keeps normal embedded mic (opens VoiceOverlay)
    const initialMic = document.querySelector('.btn-voice-embedded') as HTMLButtonElement;
    expect(initialMic).toBeTruthy();
    expect(initialMic.classList.contains('btn-voice-embedded-compact')).toBe(false);

    // After typing, transforms into compact inline mic inside composer
    input.focus();
    input.textContent = 'hello world';
    const textNode = input.firstChild as Text;
    const sel = window.getSelection()!;
    const range = document.createRange();
    range.setStart(textNode, 5);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    fireEvent.input(input);

    const compactMic = document.querySelector('.btn-voice-embedded.btn-voice-embedded-compact') as HTMLButtonElement;
    expect(compactMic).toBeTruthy();
    expect(compactMic.getAttribute('data-voice-mode')).toBe('inline-compact');
    expect(compactMic.getAttribute('aria-pressed')).toBe('false');

    // Touch pointerDown + synthetic trailing click deduplicates cleanly and starts inline dictation (no VoiceOverlay)
    fireEvent.pointerDown(compactMic, { button: 0, pointerType: 'touch' });
    fireEvent.click(compactMic);
    expect(screen.queryByText('voice-overlay-send')).toBeNull();
    expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
    expect(compactMic.classList.contains('btn-voice-inline-active')).toBe(true);
    expect(compactMic.getAttribute('aria-pressed')).toBe('true');

    voiceOverlayMock.onResult?.('there', false);
    expect(input.textContent).toBe('hello there world');

    // Stop via compact mic: preserves text and places caret after inserted dictation
    fireEvent.pointerDown(compactMic, { button: 0, pointerType: 'touch' });
    fireEvent.click(compactMic);
    expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: false });
    expect(compactMic.classList.contains('btn-voice-inline-active')).toBe(false);
    expect(input.textContent).toBe('hello there world');
    expect(window.getSelection()?.getRangeAt(0).startOffset).toBe(11);

    // Move caret to start (offset 0) and restart inline dictation
    const updatedNode = input.firstChild as Text;
    const startRange = document.createRange();
    startRange.setStart(updatedNode, 0);
    startRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(startRange);
    fireEvent(document, new Event('selectionchange'));

    fireEvent.click(compactMic);
    expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(2);
    voiceOverlayMock.onResult?.('Hi,', true);
    expect(input.textContent).toBe('Hi,hello there world');

    // Stop again keeping full text and updated caret
    fireEvent.click(compactMic);
    expect(voiceOverlayMock.stopListening).toHaveBeenCalledTimes(2);
    expect(input.textContent).toBe('Hi,hello there world');
    expect(window.getSelection()?.getRangeAt(0).startOffset).toBe(3);

    // Even if the composer blurs before tapping compact mic, the saved middle caret is still honored
    const afterStartNode = input.firstChild as Text;
    const savedMidRange = document.createRange();
    savedMidRange.setStart(afterStartNode, 8);
    savedMidRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(savedMidRange);
    fireEvent(document, new Event('selectionchange'));
    sel.removeAllRanges();
    input.blur();
    fireEvent.blur(input);

    fireEvent.click(compactMic);
    voiceOverlayMock.onResult?.('X', true);
    expect(input.textContent).toBe('Hi,hello X there world');
    fireEvent.click(compactMic);
  });

  it('keeps desktop external mic stationary in utility bar across focus, typing, and active inline dictation while switching SVG visual states cleanly', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const { container } = render(
      <SessionControls ws={makeWs() as any} serverId="srv-desktop" activeSession={makeSession()} quickData={makeQuickData() as any} />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;

    // Empty unfocused desktop normal web shows stationary desktop mic in overlay state
    const desktopMic = container.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
    expect(desktopMic).toBeTruthy();
    expect(desktopMic.getAttribute('data-voice-intent')).toBe('overlay');
    expect(desktopMic.querySelector('[data-voice-icon="overlay"]')).toBeTruthy();
    expect(desktopMic.classList.contains('btn-voice-inline-ready')).toBe(false);
    expect(container.querySelector('.btn-voice-embedded')).toBeNull();

    // Typing keeps desktop mic stationary in utility bar (NEVER moves into .controls-composer) and switches to inline-ready icon
    input.focus();
    input.textContent = 'hello';
    const sel = window.getSelection()!;
    const r = document.createRange();
    r.setStart(input.firstChild as Text, 5);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
    fireEvent.input(input);

    expect(container.querySelector('button[data-voice-trigger="desktop"]')).toBe(desktopMic);
    expect(container.querySelector('.controls-composer .btn-voice-embedded')).toBeNull();
    expect(desktopMic.getAttribute('data-voice-intent')).toBe('inline');
    expect(desktopMic.querySelector('[data-voice-icon="inline"]')).toBeTruthy();
    expect(desktopMic.classList.contains('btn-voice-inline-ready')).toBe(true);
    expect(input.classList.contains('controls-input-with-trailing-1')).toBe(false);

    // Clicking stationary desktop mic starts inline dictation at cursor without opening VoiceOverlay
    fireEvent.click(desktopMic);
    expect(screen.queryByText('voice-overlay-send')).toBeNull();
    expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
    expect(desktopMic.getAttribute('aria-pressed')).toBe('true');
    expect(desktopMic.classList.contains('btn-voice-inline-active')).toBe(true);
    expect(desktopMic.querySelector('[data-voice-icon="active"]')).toBeTruthy();

    // Even if partial is empty so text hasn't updated yet, stationary mic stays active
    voiceOverlayMock.onResult?.('', true);
    expect(container.querySelector('button[data-voice-trigger="desktop"]')).toBe(desktopMic);

    // Append spoken phrase, stop, then clear text manually while still focused -> inline-ready icon stays until blurred
    voiceOverlayMock.onResult?.('world', false);
    expect(input.textContent).toBe('hello world');
    fireEvent.click(desktopMic);
    expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: false });
    expect(desktopMic.getAttribute('aria-pressed')).toBe('false');
    expect(desktopMic.classList.contains('btn-voice-inline-ready')).toBe(true);
    expect(desktopMic.querySelector('[data-voice-icon="inline"]')).toBeTruthy();

    input.textContent = '';
    fireEvent.input(input);
    expect(desktopMic.getAttribute('data-voice-intent')).toBe('inline');

    act(() => input.blur());
    expect(container.querySelector('button[data-voice-trigger="desktop"]')).toBe(desktopMic);
    expect(container.querySelector('.btn-voice-embedded')).toBeNull();
    expect(desktopMic.getAttribute('data-voice-intent')).toBe('overlay');
    expect(desktopMic.querySelector('[data-voice-icon="overlay"]')).toBeTruthy();
  });

  it('switches mobile empty composer mic to compact inline mode immediately upon focus without typing, dictates inline, and reverts on blur', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;

    // Unfocused empty mobile composer keeps normal embedded mic which opens VoiceOverlay
    const unfocusedMic = document.querySelector('.btn-voice-embedded') as HTMLButtonElement;
    expect(unfocusedMic).toBeTruthy();
    expect(unfocusedMic.classList.contains('btn-voice-embedded-compact')).toBe(false);
    expect(unfocusedMic.getAttribute('data-voice-mode')).toBeNull();
    expect(unfocusedMic.getAttribute('data-voice-intent')).toBe('overlay');
    expect(unfocusedMic.querySelector('[data-voice-icon="overlay"]')).toBeTruthy();
    fireEvent.click(unfocusedMic);
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
    fireEvent.click(screen.getByText('voice-overlay-close'));

    // Focusing empty composer (no typing) switches immediately to compact inline mic
    fireEvent(input, new FocusEvent('focusin', { bubbles: true }));
    const compactMic = document.querySelector('.btn-voice-embedded.btn-voice-embedded-compact') as HTMLButtonElement;
    expect(compactMic).toBeTruthy();
    expect(compactMic.getAttribute('data-voice-mode')).toBe('inline-compact');
    expect(compactMic.getAttribute('data-voice-intent')).toBe('inline');
    expect(compactMic.classList.contains('btn-voice-inline-ready')).toBe(true);
    expect(compactMic.querySelector('[data-voice-icon="inline"]')).toBeTruthy();
    expect(compactMic.getAttribute('aria-pressed')).toBe('false');
    expect(document.querySelector('.controls-composer')?.classList.contains('controls-composer-with-send-compact')).toBe(false);

    // Tapping compact mic starts inline dictation in empty composer (never opens VoiceOverlay)
    fireEvent.pointerDown(compactMic, { button: 0, pointerType: 'touch' });
    fireEvent.click(compactMic);
    expect(screen.queryByText('voice-overlay-send')).toBeNull();
    expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
    expect(compactMic.getAttribute('aria-pressed')).toBe('true');
    expect(compactMic.classList.contains('btn-voice-inline-active')).toBe(true);
    expect(compactMic.querySelector('[data-voice-icon="active"]')).toBeTruthy();

    // Blurring while inline dictation is active keeps compact mic stoppable
    act(() => input.blur());
    expect(document.querySelector('.btn-voice-embedded.btn-voice-embedded-compact')).toBeTruthy();

    // Stop dictation (still empty & unfocused) -> reverts immediately to normal non-compact embedded mic
    fireEvent.pointerDown(compactMic, { button: 0, pointerType: 'touch' });
    fireEvent.click(compactMic);
    expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: false });
    const revertedMic = document.querySelector('.btn-voice-embedded') as HTMLButtonElement;
    expect(revertedMic).toBeTruthy();
    expect(revertedMic.classList.contains('btn-voice-embedded-compact')).toBe(false);
    expect(revertedMic.getAttribute('data-voice-intent')).toBe('overlay');
    expect(revertedMic.querySelector('[data-voice-icon="overlay"]')).toBeTruthy();

    // Tapping reverted unfocused empty mic opens VoiceOverlay again
    fireEvent.click(revertedMic);
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
  });

  it('keeps desktop web mic stationary on focus and switches icon intent immediately without typing', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const { container } = render(
      <SessionControls ws={makeWs() as any} serverId="srv-desktop-focus" activeSession={makeSession()} quickData={makeQuickData() as any} />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;

    // Unfocused empty desktop web keeps external mic and opens VoiceOverlay
    const externalMic = container.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
    expect(externalMic).toBeTruthy();
    expect(externalMic.getAttribute('data-voice-intent')).toBe('overlay');
    expect(externalMic.querySelector('[data-voice-icon="overlay"]')).toBeTruthy();
    expect(container.querySelector('.btn-voice-embedded')).toBeNull();
    fireEvent.click(externalMic);
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
    fireEvent.click(screen.getByText('voice-overlay-close'));

    // Focusing empty composer (no typing) keeps stationary desktop mic and switches visual intent to inline
    act(() => input.focus());
    expect(container.querySelector('button[data-voice-trigger="desktop"]')).toBe(externalMic);
    expect(container.querySelector('.btn-voice-embedded')).toBeNull();
    expect(container.querySelector('[data-composer-send="mobile-compact"]')).toBeNull();
    expect(input.classList.contains('controls-input-with-trailing-1')).toBe(false);
    expect(externalMic.getAttribute('data-voice-intent')).toBe('inline');
    expect(externalMic.classList.contains('btn-voice-inline-ready')).toBe(true);
    expect(externalMic.querySelector('[data-voice-icon="inline"]')).toBeTruthy();

    // Clicking stationary desktop mic starts inline dictation into empty composer without opening VoiceOverlay
    fireEvent.click(externalMic);
    expect(screen.queryByText('voice-overlay-send')).toBeNull();
    expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
    expect(externalMic.getAttribute('aria-pressed')).toBe('true');
    expect(externalMic.classList.contains('btn-voice-inline-active')).toBe(true);
    expect(externalMic.querySelector('[data-voice-icon="active"]')).toBeTruthy();

    voiceOverlayMock.onResult?.('dictated phrase', false);
    expect(input.textContent).toBe('dictated phrase');

    // Stop, clear, stay focused -> still inline-ready; blur while empty -> restores overlay visual state
    fireEvent.click(externalMic);
    expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: false });
    input.textContent = '';
    fireEvent.input(input);
    expect(externalMic.classList.contains('btn-voice-inline-ready')).toBe(true);

    act(() => input.blur());
    expect(container.querySelector('button[data-voice-trigger="desktop"]')).toBe(externalMic);
    expect(container.querySelector('.btn-voice-embedded')).toBeNull();
    expect(externalMic.getAttribute('data-voice-intent')).toBe('overlay');
    expect(externalMic.querySelector('[data-voice-icon="overlay"]')).toBeTruthy();
    expect(input.classList.contains('controls-input-with-trailing-1')).toBe(false);
  });

  it('keeps stationary desktop mic mounted cleanly across Tab blur and outside blur without moving inside composer', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const { container } = render(
      <SessionControls ws={makeWs() as any} serverId="srv-desktop-tab" activeSession={makeSession()} quickData={makeQuickData() as any} />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;

    act(() => input.focus());
    const desktopMic = container.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
    expect(desktopMic).toBeTruthy();
    expect(container.querySelector('.btn-voice-embedded')).toBeNull();
    expect(desktopMic.getAttribute('data-voice-intent')).toBe('inline');

    act(() => desktopMic.focus());
    expect(container.querySelector('button[data-voice-trigger="desktop"]')).toBe(desktopMic);
    expect(desktopMic.getAttribute('data-voice-intent')).toBe('overlay');

    fireEvent.click(desktopMic);
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
    fireEvent.click(screen.getByText('voice-overlay-close'));

    act(() => input.focus());
    expect(desktopMic.getAttribute('data-voice-intent')).toBe('inline');
    act(() => input.blur());
    expect(container.querySelector('button[data-voice-trigger="desktop"]')).toBe(desktopMic);
    expect(desktopMic.getAttribute('data-voice-intent')).toBe('overlay');
    expect(document.activeElement).not.toBe(desktopMic);
  });

  it('keeps the compact inline mic inside mobile composer alongside stacked multiline attachment', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-mobile-compact-multi"
        activeSession={makeTransportSession({ name: 'transport-mobile-compact-multi' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    Object.defineProperty(input, 'clientHeight', { configurable: true, value: 32 });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 44 });
    input.textContent = 'line one\nline two';
    fireEvent.input(input);

    expect(container.querySelector('.controls-mobile-multiline')).toBeTruthy();
    expect(input.classList.contains('controls-input-with-trailing-3')).toBe(true);
    const trailing = container.querySelector('.controls-composer-trailing-actions');
    expect(trailing).toBeTruthy();
    expect(Array.from(trailing!.children).map((node) => (node as HTMLElement).className)).toEqual([
      expect.stringContaining('btn-voice-embedded-compact'),
      expect.stringContaining('btn-paste-embedded'),
      expect.stringContaining('btn-send-embedded-compact'),
    ]);
    expect(container.querySelector('.composer-mobile-side-actions .btn-attachment-mobile-stacked')).toBeTruthy();
  });

  it('shows compact circular mobile Send button beside compact inline mic, stops active dictation on tap, sends after blur, and hides on desktop', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        serverId="srv-mob-send"
        activeSession={makeTransportSession({ name: 'transport-mob-send' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;

    // 1. Idle unfocused empty mobile composer: Send button is hidden ([mic, paste, +]), flush right
    const trailingIdle = view.container.querySelector('.controls-composer-trailing-actions')!;
    expect(trailingIdle.classList.contains('controls-composer-trailing-reserve-send')).toBe(false);
    expect(view.container.querySelector('.controls-composer-with-reserve-send')).toBeNull();
    expect(view.container.querySelector('.controls-composer-with-send-compact')).toBeNull();
    expect(Array.from(trailingIdle.children).map((node) => (node as HTMLElement).className)).toEqual([
      expect.stringContaining('btn-voice-embedded'),
      expect.stringContaining('btn-paste-embedded'),
      expect.stringContaining('btn-attachment-embedded'),
    ]);
    expect(input.classList.contains('controls-input-with-trailing-3')).toBe(true);
    expect(view.container.querySelector('.btn-send-embedded-compact')).toBeNull();

    // 2. Focusing empty mobile composer keeps Send hidden ([compact mic, paste, +])
    fireEvent(input, new FocusEvent('focusin', { bubbles: true }));
    const trailingFocused = view.container.querySelector('.controls-composer-trailing-actions')!;
    expect(Array.from(trailingFocused.children).map((node) => (node as HTMLElement).className)).toEqual([
      expect.stringContaining('btn-voice-embedded-compact'),
      expect.stringContaining('btn-paste-embedded'),
      expect.stringContaining('btn-attachment-embedded'),
    ]);
    expect(input.classList.contains('controls-input-with-trailing-3')).toBe(true);
    expect(view.container.querySelector('.btn-send-embedded-compact')).toBeNull();

    // 3. Dictating into empty composer reveals & enables Send; pointerdown prevents blur, and tapping Send stops active dictation, sends & hides Send again
    const compactMic = view.container.querySelector('.btn-voice-embedded.btn-voice-embedded-compact') as HTMLButtonElement;
    fireEvent.pointerDown(compactMic, { button: 0, pointerType: 'touch' });
    fireEvent.click(compactMic);
    act(() => {
      voiceOverlayMock.onResult?.('dictated command', false);
    });
    expect(input.textContent).toBe('dictated command');
    const sendBtn = view.container.querySelector('.btn-send-embedded-compact') as HTMLButtonElement;
    expect(sendBtn).toBeTruthy();
    expect(sendBtn.getAttribute('data-composer-send')).toBe('mobile-compact');
    expect(sendBtn.disabled).toBe(false);
    expect(input.classList.contains('controls-input-with-trailing-4')).toBe(true);
    const pointerDownCancelled = !fireEvent.pointerDown(sendBtn, { button: 0, cancelable: true });
    expect(pointerDownCancelled).toBe(true);

    // Disconnected / uploading disables Send
    view.rerender(
      <SessionControls
        ws={ws as any}
        connected={false}
        serverId="srv-mob-send"
        activeSession={makeTransportSession({ name: 'transport-mob-send' })}
        quickData={makeQuickData() as any}
      />,
    );
    expect((view.container.querySelector('.btn-send-embedded-compact') as HTMLButtonElement).disabled).toBe(true);
    view.rerender(
      <SessionControls
        ws={ws as any}
        connected={true}
        serverId="srv-mob-send"
        activeSession={makeTransportSession({ name: 'transport-mob-send' })}
        quickData={makeQuickData() as any}
      />,
    );
    expect((view.container.querySelector('.btn-send-embedded-compact') as HTMLButtonElement).disabled).toBe(false);

    // Tap compact Send while dictation active -> stops dictation (abort=true) & sends immediately
    fireEvent.click(view.container.querySelector('.btn-send-embedded-compact') as HTMLButtonElement);
    expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: true });
    expectSendPayload(ws, { sessionName: 'transport-mob-send', text: 'dictated command' });
    // Late trailing interim after send must not repopulate cleared input
    voiceOverlayMock.onResult?.('phantom tail', false);
    expect(input.textContent).toBe('');

    // 4. Typed/dictated text persists after blur (keyboard dismissed) -> compact Send remains enabled, sends cleanly & disappears once empty
    input.textContent = 'send without keyboard';
    fireEvent.input(input);
    act(() => input.blur());
    const dismissedSendBtn = view.container.querySelector('.btn-send-embedded-compact') as HTMLButtonElement;
    expect(dismissedSendBtn).toBeTruthy();
    expect(dismissedSendBtn.disabled).toBe(false);
    fireEvent.click(dismissedSendBtn);
    expectSendPayload(ws, { sessionName: 'transport-mob-send', text: 'send without keyboard' });
    expect(view.container.querySelector('.btn-send-embedded-compact')).toBeNull();
    expect(view.container.querySelector('.btn-voice-embedded')?.classList.contains('btn-voice-embedded-compact')).toBe(false);

    // 5. Attachment-only while focused on mobile enables compact Send and sends cleanly
    uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/att.txt' } });
    const file = new File(['hello'], 'att.txt', { type: 'text/plain' });
    fireEvent.drop(input, { dataTransfer: { files: [file], types: ['Files'], dropEffect: 'copy' } });
    await waitFor(() => {
      expect(view.container.querySelector('.attachment-badge')).toBeTruthy();
    });
    fireEvent(input, new FocusEvent('focusin', { bubbles: true }));
    const attSendBtn = view.container.querySelector('.btn-send-embedded-compact') as HTMLButtonElement;
    expect(attSendBtn).toBeTruthy();
    expect(attSendBtn.disabled).toBe(false);
    fireEvent.click(attSendBtn);
    expect(gatherSendCalls(ws).some((p) => /\/tmp\/att\.txt/.test(String(p.text ?? '')))).toBe(true);

    // 6. Boundary when voice is unavailable and no serverId on mobile -> trailing-1 with Paste only while empty, trailing-2 with Paste + Send when typed
    cleanup();
    voiceOverlayMock.inputAvailable = false;
    try {
      const sendOnly = render(
        <SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'mob-send-only' })} quickData={makeQuickData() as any} />,
      );
      const sendOnlyInput = screen.getByRole('textbox') as HTMLDivElement;
      expect(sendOnly.container.querySelector('.btn-voice-embedded')).toBeNull();
      expect(sendOnly.container.querySelector('.btn-paste-embedded')).toBeTruthy();
      expect(sendOnly.container.querySelector('.btn-send-embedded-compact')).toBeNull();
      expect(sendOnlyInput.classList.contains('controls-input-with-trailing-1')).toBe(true);
      sendOnlyInput.textContent = 'ready';
      fireEvent.input(sendOnlyInput);
      expect(sendOnly.container.querySelector('.btn-send-embedded-compact')).toBeTruthy();
      expect(sendOnlyInput.classList.contains('controls-input-with-trailing-2')).toBe(true);
    } finally {
      voiceOverlayMock.inputAvailable = true;
    }

    // 7. Desktop (1280px) never renders .btn-send-embedded-compact when idle, focused, or typing
    cleanup();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const desktop = render(
      <SessionControls ws={makeWs() as any} serverId="srv-desktop-no-mob-send" activeSession={makeSession()} quickData={makeQuickData() as any} />,
    );
    const desktopInput = screen.getByRole('textbox') as HTMLDivElement;
    expect(desktop.container.querySelector('.btn-send-embedded-compact')).toBeNull();
    act(() => desktopInput.focus());
    expect(desktop.container.querySelector('.btn-send-embedded-compact')).toBeNull();
    desktopInput.textContent = 'desktop text';
    fireEvent.input(desktopInput);
    expect(desktop.container.querySelector('.btn-send-embedded-compact')).toBeNull();
    expect(desktop.container.querySelectorAll('.btn.btn-primary')).toHaveLength(1);
  });

  it('sends on Enter on mobile without a send button', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'run tests';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: 'run tests',
    });
  });

  it('moves attachment above the delivery toggle when the mobile composer reaches two lines', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-mobile-multiline"
        activeSession={makeTransportSession({ name: 'transport-mobile-multiline' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    Object.defineProperty(input, 'clientHeight', { configurable: true, value: 32 });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 44 });
    input.textContent = 'hello world';
    fireEvent.input(input);

    expect(container.querySelector('.controls-mobile-multiline')).toBeTruthy();
    expect(container.querySelector('.controls-composer .btn-attachment-embedded')).toBeNull();
    const sideActions = container.querySelector('.composer-mobile-side-actions');
    expect(sideActions).toBeTruthy();
    expect(Array.from(sideActions!.children).map((node) => (node as HTMLElement).className)).toEqual([
      expect.stringContaining('btn-attachment-mobile-stacked'),
      expect.stringContaining('composer-delivery-mode-mobile'),
    ]);
    expect(screen.getAllByTitle('upload_file')).toHaveLength(1);

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const fileInputClick = vi.spyOn(fileInput, 'click');
    fireEvent.click(screen.getByTitle('upload_file'));
    expect(fileInputClick).toHaveBeenCalledOnce();
  });

  it('does not show the mobile expand button while the composer remains one line', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    expect(screen.queryByRole('button', { name: 'expand composer' })).toBeNull();
  });

  it('places the mobile expand button above the quick trigger once the composer reaches two lines', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { container } = render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    Object.defineProperty(input, 'clientHeight', { configurable: true, value: 32 });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 44 });
    fireEvent.input(input);
    const expandButton = screen.getByRole('button', { name: 'expand composer' });
    expect(expandButton.className).toContain('btn-input-expand-floating');
    fireEvent.click(expandButton);
    expect(container.querySelector('.controls-composer-mobile-expanded')).toBeTruthy();
    expect(container.querySelector('.controls-composer-backdrop')).toBeTruthy();
  });

  it('keeps embedded attachment and hides expand button when styled 16px mobile single-line variance reaches 44px', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-mobile-single-line-variance"
        activeSession={makeTransportSession({ name: 'transport-mobile-single-line-variance' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.style.lineHeight = '23.2px';
    input.style.paddingTop = '7px';
    input.style.paddingBottom = '7px';
    // 44px on a 16px mobile composer (23.2px lineHeight + 14px vertical padding) is within
    // single-line ascender/subpixel variance and must NOT promote to multiline.
    Object.defineProperty(input, 'clientHeight', { configurable: true, value: 44 });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 44 });
    input.textContent = '你好世界';
    fireEvent.input(input);

    expect(container.querySelector('.controls-mobile-multiline')).toBeNull();
    expect(container.querySelector('.controls-composer .btn-attachment-embedded')).toBeTruthy();
    expect(container.querySelector('.btn-attachment-mobile-stacked')).toBeNull();
    expect(screen.queryByRole('button', { name: 'expand composer' })).toBeNull();
  });

  it('restores embedded attachment after sending a multiline message clears the styled mobile composer', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    let scrollHeightValue = 60;
    const ws = makeWs();
    const { container } = render(
      <SessionControls
        ws={ws as any}
        serverId="srv-mobile-clear-recover"
        activeSession={makeTransportSession({ name: 'transport-mobile-clear-recover' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.style.lineHeight = '23.2px';
    input.style.paddingTop = '7px';
    input.style.paddingBottom = '7px';
    Object.defineProperty(input, 'clientHeight', { configurable: true, get: () => scrollHeightValue });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, get: () => scrollHeightValue });
    input.textContent = 'line 1\nline 2';
    fireEvent.input(input);

    expect(container.querySelector('.controls-mobile-multiline')).toBeTruthy();
    expect(container.querySelector('.btn-attachment-mobile-stacked')).toBeTruthy();

    // Even if a post-clear layout still reports elevated container height (e.g. 56px flex/font stretch),
    // an empty styled composer (childNodes.length === 0) recovers embedded attachment.
    scrollHeightValue = 56;
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(input.textContent).toBe('');
    expect(container.querySelector('.controls-mobile-multiline')).toBeNull();
    expect(container.querySelector('.controls-composer .btn-attachment-embedded')).toBeTruthy();
    expect(container.querySelector('.btn-attachment-mobile-stacked')).toBeNull();
    expect(screen.queryByRole('button', { name: 'expand composer' })).toBeNull();
  });

  it('recovers single-line state when clearing text inside expanded fullscreen mobile composer and collapsing', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    let scrollHeightValue = 60;
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-mobile-expand-collapse"
        activeSession={makeTransportSession({ name: 'transport-mobile-expand-collapse' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.style.lineHeight = '23.2px';
    input.style.paddingTop = '7px';
    input.style.paddingBottom = '7px';
    Object.defineProperty(input, 'clientHeight', { configurable: true, get: () => scrollHeightValue });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, get: () => scrollHeightValue });
    input.textContent = 'line 1\nline 2';
    fireEvent.input(input);

    expect(container.querySelector('.controls-mobile-multiline')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'expand composer' }));
    expect(container.querySelector('.controls-composer-mobile-expanded')).toBeTruthy();

    // Fullscreen composer has full-height scrollHeight while user deletes back to empty.
    scrollHeightValue = 640;
    input.textContent = '';
    fireEvent.input(input);
    scrollHeightValue = 37;
    fireEvent.click(screen.getByRole('button', { name: 'collapse composer' }));

    expect(container.querySelector('.controls-composer-mobile-expanded')).toBeNull();
    expect(container.querySelector('.controls-mobile-multiline')).toBeNull();
    expect(container.querySelector('.controls-composer .btn-attachment-embedded')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'expand composer' })).toBeNull();
  });

  it('keeps mobileComposerMultiline disabled when window.innerWidth > 640', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-desktop-no-multiline"
        activeSession={makeTransportSession({ name: 'transport-desktop-no-multiline' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.style.lineHeight = '23.2px';
    input.style.paddingTop = '7px';
    input.style.paddingBottom = '7px';
    Object.defineProperty(input, 'clientHeight', { configurable: true, value: 60 });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 60 });
    input.textContent = 'line 1\nline 2';
    fireEvent.input(input);

    expect(container.querySelector('.controls-mobile-multiline')).toBeNull();
    expect(container.querySelector('.btn-attachment-mobile-stacked')).toBeNull();
    expect(screen.queryByRole('button', { name: 'expand composer' })).toBeNull();
  });

  it('renders menu button (⋯)', () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    // The ⋯ menu button has title from t('session.actions') → 'actions'
    const menuBtn = screen.getByTitle('actions');
    expect(menuBtn).toBeDefined();
  });

  it('only shows the scan sweep while the session is visually running', () => {
    const idleView = render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ state: 'idle' })}
        activeThinking={true}
        quickData={makeQuickData() as any}
      />,
    );
    expect(idleView.container.querySelector('.controls-wrapper-running')).toBeNull();
    idleView.unmount();

    const runningView = render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ state: 'running' })}
        activeThinking={false}
        quickData={makeQuickData() as any}
      />,
    );
    expect(runningView.container.querySelector('.controls-wrapper-running')).toBeTruthy();
  });

  it('send button is disabled when input is empty', () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const sendBtn = screen.getByRole('button', { name: /send/i });
    expect((sendBtn as HTMLButtonElement).disabled).toBe(true);
  });

  it('send button is enabled when input has text', () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    // contenteditable: set textContent and fire input event
    input.textContent = 'hello';
    fireEvent.input(input);
    const sendBtn = screen.getByRole('button', { name: /send/i });
    expect((sendBtn as HTMLButtonElement).disabled).toBe(false);
  });

  it('clicking send calls ws.sendSessionCommand with correct args', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'run tests';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledOnce();
    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: 'run tests',
    });
  });

  it('defaults every transport composer to append and persists an account-wide queue override', async () => {
    const ws = makeWs();
    const firstView = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({ name: 'transport-compose', state: 'idle' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const appendToggle = screen.getByRole('button', {
      name: 'Append: Add to the current reply at the next safe boundary',
    });
    expect(appendToggle.getAttribute('aria-pressed')).toBe('true');

    input.textContent = 'append by default';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    const first = gatherSendCalls(ws)[0];
    expect(first).toMatchObject({
      sessionName: 'transport-compose',
      text: 'append by default',
      deliveryMode: 'append',
    });

    fireEvent.click(appendToggle);
    await waitFor(() => expect(saveUserPrefMock).toHaveBeenCalledWith('composer.delivery_mode', 'queue'));
    const queueToggle = screen.getByRole('button', {
      name: 'Queue: Wait until the current reply finishes',
    });
    expect(queueToggle.getAttribute('aria-pressed')).toBe('false');
    input.textContent = 'ordinary FIFO';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(gatherSendCalls(ws)[1]).toMatchObject({ sessionName: 'transport-compose', text: 'ordinary FIFO' });
    expect(gatherSendCalls(ws)[1]).not.toHaveProperty('deliveryMode');

    firstView.unmount();
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeTransportSession({ name: 'different-sub-session', state: 'idle' })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByRole('button', {
      name: 'Queue: Wait until the current reply finishes',
    })).toBeTruthy();
  });

  it('does not apply composer append mode to SDK-native slash commands', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({ name: 'transport-command', state: 'idle' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const commands = ['/compact', '/clear', '/handoff', '/help', '/model gpt-5.4', '/fast on'];
    for (const cmd of commands) {
      input.textContent = cmd;
      fireEvent.input(input);
      fireEvent.click(screen.getByRole('button', { name: /send/i }));
    }

    const payloads = gatherSendCalls(ws);
    expect(payloads).toHaveLength(commands.length);
    for (const [idx, cmd] of commands.entries()) {
      expect(payloads[idx]).toMatchObject({ sessionName: 'transport-command', text: cmd });
      expect(payloads[idx]).not.toHaveProperty('deliveryMode');
    }
  });

  it('applies composer append mode to messages starting with Unix file paths', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({ name: 'transport-path-append', state: 'streaming' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const samples = [
      '/www/ztx-new/secrets/admin-credentials.json 下载到本机',
      '/tmp/test.log check',
      '/foo.json inspect',
      '//unc/path read',
    ];
    for (const text of samples) {
      input.textContent = text;
      fireEvent.input(input);
      fireEvent.keyDown(input, { key: 'Enter' });
    }

    const payloads = gatherSendCalls(ws);
    expect(payloads).toHaveLength(samples.length);
    for (const [idx, text] of samples.entries()) {
      expect(payloads[idx]).toMatchObject({
        sessionName: 'transport-path-append',
        text,
        deliveryMode: 'append',
      });
    }
  });

  it('shows optimistic queue entry in Queue mode for Unix paths while still skipping slash commands', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({ name: 'transport-path-queue', state: 'streaming' })}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByRole('button', {
      name: 'Append: Add to the current reply at the next safe boundary',
    }));
    const input = screen.getByRole('textbox') as HTMLDivElement;

    input.textContent = '/www/ztx-new/secrets/admin-credentials.json 下载到本机';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('/www/ztx-new/secrets/admin-credentials.json 下载到本机')).toBeTruthy();

    input.textContent = '/compact';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.queryByText('/compact')).toBeNull();
  });

  it('generates a distinct commandId for each send', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;

    input.textContent = 'first';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    input.textContent = 'second';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledTimes(2);
    const firstPayload = ws.sendSessionCommandUrgent.mock.calls[0]?.[1] as { commandId?: string };
    const secondPayload = ws.sendSessionCommandUrgent.mock.calls[1]?.[1] as { commandId?: string };
    expect(firstPayload.commandId).toEqual(expect.any(String));
    expect(secondPayload.commandId).toEqual(expect.any(String));
    expect(firstPayload.commandId).not.toBe(secondPayload.commandId);
  });

  it('sends the selected non-English UI locale with the supervised task message', () => {
    mockI18n.language = 'zh-CN';
    mockI18n.resolvedLanguage = 'zh-CN';
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'localized-session' })} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;

    input.textContent = '修复并验证审计流程';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(gatherSendCalls(ws)[0]).toMatchObject({ uiLocale: 'zh-CN' });
  });

  it('sends an advanced p2p workflow envelope when config mode is used', async () => {
    const ws = makeWs();
    getUserPrefMock.mockImplementation(async (key: unknown) => {
      if (typeof key === 'string' && key.startsWith('p2p_session_config:')) {
        return JSON.stringify({
          sessions: {
            'deck_sub_abc': { enabled: true, mode: 'review' },
          },
          rounds: 3,
          advancedPresetKey: 'openspec',
          advancedRounds: TEST_OPENSPEC_ADVANCED_ROUNDS,
          advancedRunTimeoutMinutes: 45,
          contextReducer: {
            mode: 'clone_sdk_session',
            templateSession: 'deck_sub_abc',
          },
        });
      }
      return null;
    });

    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
      />,
    );
    await flushAsync();

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('mock-select-all-config'));

    input.textContent = `${input.textContent} ship it`;
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /^send$/i }));

    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: 'ship it',
      p2pAtTargets: [
        { session: '__all__', mode: 'config' },
      ],
      p2pSessionConfig: {
        'deck_sub_abc': { enabled: true, mode: 'review' },
      },
      p2pRounds: 3,
      p2pLocale: 'en',
    });
    const sent = gatherSendCalls(ws).at(-1)!;
    expect(sent.p2pWorkflowLaunchEnvelope).toEqual(expect.objectContaining({
      workflowSchemaVersion: 1,
      workflowKind: 'advanced',
      launchContext: expect.objectContaining({
        sessionName: 'my-session',
        userText: 'ship it',
        locale: 'en',
      }),
    }));
    expect(JSON.stringify(sent.p2pWorkflowLaunchEnvelope)).not.toMatch(/compiledWorkflow|privateRuntimeState|rawPrompt|rawScriptOutput|artifactBaselines|token|env/i);
    expect(sent).not.toHaveProperty('p2pAdvancedPresetKey');
    expect(sent).not.toHaveProperty('p2pAdvancedRounds');
    expect(sent).not.toHaveProperty('p2pAdvancedRunTimeoutMinutes');
    expect(sent).not.toHaveProperty('p2pContextReducer');
  });

  it('inserts an annotated controlled-node reference from the @ picker', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('mock-select-machine'));

    expect(execCommandMock).toHaveBeenCalledWith(
      'insertText',
      false,
      '^^(office-pc)-(Office PC)',
    );
    expect(input.textContent).toBe('^^(office-pc)-(Office PC)');
  });

  it('keeps the p2p button in solo mode after triggering a combo from the dropdown', async () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    await flushAsync();

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'run combo';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
    fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));

    expect(screen.getByText('combo_send_confirm_title')).toBeDefined();
    expect(screen.getAllByRole('button', { name: /^send$/i }).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('button', { name: /^team$/i })).toBeDefined();
  });

  it('asks for confirmation before directly sending from a combo dropdown item', async () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'run combo';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
    fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));

    expect(screen.getByText('combo_send_confirm_title')).toBeDefined();
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /^send$/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /^team$/i })).toBeDefined();
  });

  it('blocks combo sends that only contain routing markup and shows a warning', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '@@all(audit>plan)';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /^send$/i }));

    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(screen.queryByText('combo_send_confirm_title')).toBeNull();
    expect(screen.getByText('combo_empty_message_warning')).toBeDefined();
  });

  it('disables combo modes when no participants are configured', async () => {
    getUserPrefMock.mockImplementation(async (key: unknown) => {
      if (typeof key === 'string' && key.startsWith('p2p_session_config:')) {
        return JSON.stringify({
          sessions: {
            'deck_sub_abc': { enabled: false, mode: 'audit' },
          },
          rounds: 3,
        });
      }
      return null;
    });

    render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));

    expect(screen.getByText('combo_requires_participants_hint')).toBeDefined();
    const comboBtn = screen.getByRole('button', { name: /mode_audit→mode_review→mode_plan/i }) as HTMLButtonElement;
    expect(comboBtn.disabled).toBe(true);
    expect(comboBtn.title).toBe('combo_requires_participants_hint');
  });

  it('applies P2P config preference events without refetching', async () => {
    let prefValue = JSON.stringify({
      sessions: {
        'deck_sub_abc': { enabled: false, mode: 'audit' },
      },
      rounds: 3,
    });
    getUserPrefMock.mockImplementation(async (key: unknown) => {
      if (typeof key === 'string' && key.startsWith('p2p_session_config:')) {
        return prefValue;
      }
      return null;
    });

    render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();
    const initialFetches = getUserPrefMock.mock.calls.filter(([key]) => key === 'p2p_session_config:my-session').length;

    prefValue = JSON.stringify({
      sessions: {
        'deck_sub_abc': { enabled: true, mode: 'review' },
      },
      rounds: 3,
    });
    window.dispatchEvent(new CustomEvent('imcodes:user-pref-changed', {
      detail: { key: 'p2p_session_config:my-session', value: prefValue },
    }));
    await flushAsync();
    const currentFetches = getUserPrefMock.mock.calls.filter(([key]) => key === 'p2p_session_config:my-session').length;
    expect(currentFetches).toBe(initialFetches);
  });

  it('loads P2P config from a server-scoped preference key when a server is selected', async () => {
    getUserPrefMock.mockResolvedValue(null);
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'my-session' })}
        serverId="srv-one"
        quickData={makeQuickData() as any}
      />,
    );

    await flushAsync();

    expect(getUserPrefMock).toHaveBeenCalledWith('p2p_session_config:srv-one:my-session');
  });

  it('syncs loaded P2P config into daemon authority on mount', async () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);

    await flushAsync();
    await waitFor(() => {
      expect(ws.send).toHaveBeenCalledWith({
        type: P2P_CONFIG_MSG.SAVE,
        requestId: expect.any(String),
        scopeSession: 'my-session',
        config: {
          sessions: {
            deck_sub_abc: { enabled: true, mode: 'audit' },
          },
          rounds: 3,
        },
      });
    });
  });

  it('re-sends the current P2P config when the daemon reconnects', async () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);

    await flushAsync();
    await waitFor(() => expect(ws.send).toHaveBeenCalledTimes(1));

    ws.emit({ type: DAEMON_MSG.RECONNECTED });

    await waitFor(() => expect(ws.send).toHaveBeenCalledTimes(2));
    expect(ws.send).toHaveBeenLastCalledWith({
      type: P2P_CONFIG_MSG.SAVE,
      requestId: expect.any(String),
      scopeSession: 'my-session',
      config: {
        sessions: {
          deck_sub_abc: { enabled: true, mode: 'audit' },
        },
        rounds: 3,
      },
    });
  });

  it('only shows solo plus combo items in the p2p dropdown', async () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));

    expect(screen.getByText('Team')).toBeDefined();
    expect(screen.queryByText(/^mode_audit$/i)).toBeNull();
    expect(screen.queryByText(/^mode_review$/i)).toBeNull();
    expect(screen.queryByText(/^mode_plan$/i)).toBeNull();
    expect(screen.queryByText(/^mode_brainstorm$/i)).toBeNull();
    expect(screen.queryByText(/^mode_discuss$/i)).toBeNull();
    expect(screen.queryByText(/^mode_config$/i)).toBeNull();
    expect(screen.queryByText(/^mode_audit→mode_plan$/i)).toBeNull();
    expect(screen.queryByText(/^mode_review→mode_plan$/i)).toBeNull();
    expect(screen.getByText(/mode_audit→mode_review→mode_plan/i)).toBeDefined();
    expect(within(screen.getByTestId('p2p-dropdown-tab-workflows')).getByText('alpha_badge')).toBeDefined();
  });

  it('puts the global rounds selector at the top of the P2P dropdown and saves changes', async () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));

    const menu = screen.getByTestId('p2p-dropdown');
    const rounds = within(menu).getByTestId('p2p-dropdown-rounds');
    const solo = within(menu).getByRole('button', { name: /solo_hint$/i });
    expect(rounds.compareDocumentPosition(solo) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(within(rounds).getByTestId('p2p-dropdown-round-2'));
    await flushAsync();

    expect(saveUserPrefMock).toHaveBeenCalledWith(
      'p2p_session_config:my-session',
      expect.stringContaining('"rounds":2'),
    );
  });

  it('updates the p2p dropdown when custom combos are created without a page refresh', async () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();

    const { P2pConfigPanel } = await import('../../src/components/P2pConfigPanel.js');
    render(
      <P2pConfigPanel
        sessions={[{ name: 'my-session', agentType: 'claude-code', state: 'idle' }]}
        subSessions={[]}
        activeSession="my-session"
        onClose={() => {}}
        onSave={() => {}}
      />,
    );
    await flushAsync();

    fireEvent.click(screen.getAllByRole('button', { name: 'combo_label' }).at(-1)!);
    fireEvent.click(screen.getByText('+mode_brainstorm'));
    fireEvent.click(screen.getByText('+mode_review'));
    fireEvent.click(screen.getByText('✓'));
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
    expect(screen.getAllByText(/mode_brainstorm→mode_review/i).length).toBeGreaterThanOrEqual(1);
  });

  it('remembers skipping combo confirmation across later dropdown combo sends', async () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'first combo';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
    fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));

    const dialog = screen.getByText('combo_send_confirm_title').closest('.dialog') as HTMLElement;
    fireEvent.click(within(dialog).getByRole('checkbox'));
    fireEvent.click(within(dialog).getByRole('button', { name: /^send$/i }));

    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: 'first combo',
      p2pAtTargets: [
        { session: '__all__', mode: 'config' },
      ],
      p2pMode: 'audit>review>plan',
      p2pSessionConfig: {
        deck_sub_abc: { enabled: true, mode: 'audit' },
      },
      p2pRounds: 3,
      p2pLocale: 'en',
    });
    expect(saveUserPrefMock).toHaveBeenCalledWith('p2p_combo_direct_send_skip_confirm', true);

    input.textContent = 'second combo';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
    fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));

    expect(screen.queryByText('combo_send_confirm_title')).toBeNull();
    expectLastSendPayload(ws, {
      sessionName: 'my-session',
      text: 'second combo',
      p2pAtTargets: [
        { session: '__all__', mode: 'config' },
      ],
      p2pMode: 'audit>review>plan',
      p2pSessionConfig: {
        deck_sub_abc: { enabled: true, mode: 'audit' },
      },
      p2pRounds: 3,
      p2pLocale: 'en',
    });
  });

  it('clicking a combo dropdown item sends immediately once confirmation is accepted', async () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'direct combo';
    fireEvent.input(input);

    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
    fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));

    const dialog = screen.getByText('combo_send_confirm_title').closest('.dialog') as HTMLElement;
    fireEvent.click(within(dialog).getByRole('button', { name: /^send$/i }));

    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: 'direct combo',
      p2pAtTargets: [
        { session: '__all__', mode: 'config' },
      ],
      p2pMode: 'audit>review>plan',
      p2pSessionConfig: {
        deck_sub_abc: { enabled: true, mode: 'audit' },
      },
      p2pRounds: 3,
      p2pLocale: 'en',
    });
  });

  it('opens combo settings from the bottom of the solo combo dropdown', async () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: /^team$/i }));

    const menu = document.querySelector('.menu-dropdown-p2p') as HTMLElement;
    fireEvent.click(within(menu).getByRole('button', { name: 'settings_button' }));
    await flushAsync();

    expect(screen.getByText('+mode_brainstorm')).toBeDefined();
  });

  it('lists openspec changes and appends the selected reference to the input', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));

    expect(ws.fsListDir).toHaveBeenNthCalledWith(1, '/repo/openspec/changes', false, false);

    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'archive', path: '/repo/openspec/changes/archive', isDir: true, hidden: false },
        { name: 'change-b', path: '/repo/openspec/changes/change-b', isDir: true, hidden: false },
        { name: 'change-c', path: '/repo/openspec/changes/change-c', isDir: true, hidden: false },
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
        { name: 'README.md', path: '/repo/openspec/changes/README.md', isDir: false, hidden: false },
      ],
    });
    await flushAsync();

    const changeButton = screen.getByRole('button', { name: 'change-a' });
    expect(changeButton.textContent).toContain('@');
    expect(changeButton.textContent).not.toContain('1/2');
    expect(ws.fsListDir).toHaveBeenNthCalledWith(2, '/repo/openspec/changes', false, false, { includeOpenSpecTaskStats: true });

    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-b', path: '/repo/openspec/changes/change-b', isDir: true, hidden: false, openSpecTaskStats: { total: 3, checked: 3, unchecked: 0 } },
        { name: 'change-c', path: '/repo/openspec/changes/change-c', isDir: true, hidden: false, openSpecTaskStats: { total: 0, checked: 0, unchecked: 0 } },
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false, openSpecTaskStats: { total: 2, checked: 1, unchecked: 1 } },
      ],
    });
    await flushAsync();

    expect(changeButton.textContent).toContain('1/2');
    expect(screen.getByText('3/3')).toBeDefined();
    expect(screen.getByText('No tasks')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'archive' })).toBeNull();

    fireEvent.click(changeButton);

    expect(screen.getByRole('textbox').textContent).toBe('@openspec/changes/change-a');
  });

  it('renders cached OpenSpec task stats immediately while refreshing task stats in the background', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false, openSpecTaskStats: { total: 2, checked: 1, unchecked: 1 } },
      ],
    });
    await flushAsync();

    expect(screen.getByRole('button', { name: 'change-a' }).textContent).toContain('1/2');

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    await flushAsync();

    expect(screen.getByRole('button', { name: 'change-a' }).textContent).toContain('1/2');
    expect(screen.getByText('loading')).toBeDefined();
    expect(ws.fsListDir).toHaveBeenLastCalledWith('/repo/openspec/changes', false, false);

    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    expect(screen.getByRole('button', { name: 'change-a' }).textContent).toContain('1/2');
    expect(ws.fsListDir).toHaveBeenLastCalledWith('/repo/openspec/changes', false, false, { includeOpenSpecTaskStats: true });
  });

  it('opens Auto Deliver launcher from each openspec change row without inserting a prompt', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));

    expect(screen.getByTestId('openspec-auto-launcher')).toBeDefined();
    expect(screen.getByText('Standard')).toBeDefined();
    expect(screen.getByRole('textbox').textContent).toBe('');

    fireEvent.click(screen.getByTestId('openspec-auto-preset-strict'));
    fireEvent.click(screen.getByRole('button', { name: 'Start Auto Deliver' }));

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'openspec_auto_deliver.launch',
      serverId: 'srv-1',
      sessionName: 'my-session',
      changeName: 'change-a',
      presetId: 'strict',
      requestId: expect.any(String),
    }));
    expect(screen.getByRole('textbox').textContent).toBe('');
  });

  it('keeps Auto Deliver launch bound to OpenSpec changes while sending combo id and materialized limits', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox');
    input.textContent = 'raw requirement text should stay in chat and must not become an Auto Deliver launch source';
    fireEvent.input(input);

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    const launcher = screen.getByTestId('openspec-auto-launcher');
    expect(within(launcher).getByTestId('openspec-auto-preset-fast')).toBeDefined();
    expect(within(launcher).getByTestId('openspec-auto-preset-standard')).toBeDefined();
    expect(within(launcher).getByTestId('openspec-auto-preset-strict')).toBeDefined();
    expect(within(launcher).getByTestId('openspec-auto-preset-deep')).toBeDefined();
    expect(within(launcher).queryByRole('textbox')).toBeNull();
    expect(within(launcher).getAllByRole('spinbutton')).toHaveLength(2);
    expect(within(launcher).getByRole('combobox')).toBeDefined();
    expect(within(launcher).queryByDisplayValue(/openspec_auto_deliver/i)).toBeNull();

    fireEvent.click(within(launcher).getByRole('button', { name: 'Start Auto Deliver' }));

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'openspec_auto_deliver.launch',
      serverId: 'srv-1',
      sessionName: 'my-session',
      changeName: 'change-a',
      presetId: 'standard',
      selectedTeamComboId: 'audit>review>plan',
      materializedLimits: {
        specAuditRepairRounds: 1,
        implementationAuditRepairRounds: 2,
        maxImplementationPrompts: 12,
        maxElapsedMinutes: 480,
      },
      requestId: expect.any(String),
    }));
    expect(ws.send).not.toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringContaining('raw requirement text'),
    }));
    expect(input.textContent).toBe('raw requirement text should stay in chat and must not become an Auto Deliver launch source');
  });

  it('defaults the Auto Deliver Team combo to the audit-review-plan machine id', () => {
    const onLaunch = vi.fn();
    render(
      <OpenSpecAutoDeliverLauncher
        open
        changeName="change-a"
        onClose={vi.fn()}
        onLaunch={onLaunch}
      />,
    );

    const comboSelect = screen.getByRole('combobox') as HTMLSelectElement;
    expect(comboSelect.value).toBe('audit>review>plan');
    expect(within(comboSelect).getByRole('option', { name: 'mode_audit→mode_review→mode_plan' })).toBeDefined();
    expect(within(comboSelect).getByRole('option', { name: 'mode_brainstorm→mode_discuss→mode_plan' })).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Start Auto Deliver' }));
    expect(onLaunch).toHaveBeenCalledWith('change-a', 'standard', {
      selectedTeamComboId: 'audit>review>plan',
      autoCommitPush: false,
      materializedLimits: {
        specAuditRepairRounds: 1,
        implementationAuditRepairRounds: 2,
        maxImplementationPrompts: 12,
        maxElapsedMinutes: 480,
      },
    });
  });

  it('sends the persisted auto commit/push preference when the launcher checkbox is enabled', () => {
    const onLaunch = vi.fn();
    render(
      <OpenSpecAutoDeliverLauncher
        open
        changeName="change-a"
        onClose={vi.fn()}
        onLaunch={onLaunch}
      />,
    );

    fireEvent.click(screen.getByRole('checkbox', { name: 'Commit and push automatically after audit passes' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start Auto Deliver' }));

    expect(onLaunch).toHaveBeenCalledWith('change-a', 'standard', expect.objectContaining({
      selectedTeamComboId: 'audit>review>plan',
      autoCommitPush: true,
    }));
  });

  it('keeps numeric controls editable after preset quick setters and launches custom exact limits', () => {
    const onLaunch = vi.fn();
    render(
      <OpenSpecAutoDeliverLauncher
        open
        changeName="change-a"
        onClose={vi.fn()}
        onLaunch={onLaunch}
      />,
    );

    fireEvent.click(screen.getByTestId('openspec-auto-preset-fast'));
    expect(screen.getByText('Spec audit-repair 0 · Implementation audit-repair 1')).toBeDefined();

    const [specRounds, implementationRounds] = screen.getAllByRole('spinbutton') as HTMLInputElement[];
    fireEvent.input(specRounds!, { target: { value: '3' } });
    fireEvent.input(implementationRounds!, { target: { value: '5' } });

    expect((specRounds as HTMLInputElement).value).toBe('3');
    expect((implementationRounds as HTMLInputElement).value).toBe('5');
    expect(screen.getByText('Spec audit-repair 3 · Implementation audit-repair 5')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Start Auto Deliver' }));
    expect(onLaunch).toHaveBeenCalledWith('change-a', 'custom', {
      selectedTeamComboId: 'audit>review>plan',
      autoCommitPush: false,
      materializedLimits: {
        specAuditRepairRounds: 3,
        implementationAuditRepairRounds: 5,
        maxImplementationPrompts: 12,
        maxElapsedMinutes: 480,
      },
    });
  });

  it('lists saved custom Team combos and launches Auto Deliver with the selected flow', async () => {
    const onLaunch = vi.fn();
    render(
      <OpenSpecAutoDeliverLauncher
        open
        changeName="change-a"
        onClose={vi.fn()}
        onLaunch={onLaunch}
      />,
    );

    act(() => {
      window.dispatchEvent(new CustomEvent('imcodes:user-pref-changed', {
        detail: { key: 'p2p_custom_combos', value: JSON.stringify(['audit>plan']) },
      }));
    });

    const comboSelect = screen.getByRole('combobox') as HTMLSelectElement;
    await waitFor(() => expect(within(comboSelect).getByRole('option', { name: 'mode_audit→mode_plan (Custom)' })).toBeDefined());
    expect(within(comboSelect).queryByRole('option', { name: 'audit>plan (Custom)' })).toBeNull();
    fireEvent.change(comboSelect, { target: { value: 'audit>plan' } });

    expect(screen.queryByTestId('openspec-auto-combo-warning')).toBeNull();
    expect((screen.getByRole('button', { name: 'Start Auto Deliver' }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Start Auto Deliver' }));
    expect(onLaunch).toHaveBeenCalledWith('change-a', 'standard', {
      selectedTeamComboId: 'audit>plan',
      autoCommitPush: false,
      materializedLimits: {
        specAuditRepairRounds: 1,
        implementationAuditRepairRounds: 2,
        maxImplementationPrompts: 12,
        maxElapsedMinutes: 480,
      },
    });
  });

  it('shows local Auto Deliver launch validation when no change is selected', () => {
    render(
      <OpenSpecAutoDeliverLauncher
        open
        changeName={null}
        onClose={vi.fn()}
        onLaunch={vi.fn()}
      />,
    );

    expect(screen.getByTestId('openspec-auto-error').textContent).toBe('Select a change first');
    expect((screen.getByRole('button', { name: 'Start Auto Deliver' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps the Auto Deliver launcher open and renders Team-busy launch errors', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start Auto Deliver' }));
    ws.emit({
      type: 'openspec_auto_deliver.launch_error',
      error: 'team_lane_busy',
    });
    await flushAsync();

    expect(screen.getByTestId('openspec-auto-launcher')).toBeDefined();
    expect(screen.getByText('Manual Team is busy')).toBeDefined();
    expect(screen.queryByTestId('openspec-auto-details')).toBeNull();
  });

  it('keeps the Auto Deliver launcher open and renders unsupported-runtime launch errors', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'my-session',
          projectDir: '/repo',
          agentType: 'codex',
          runtimeType: 'process',
        })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start Auto Deliver' }));
    ws.emit({
      type: 'openspec_auto_deliver.launch_error',
      error: 'transport_runtime_required',
    });
    await flushAsync();

    expect(screen.getByTestId('openspec-auto-launcher')).toBeDefined();
    expect(screen.getByText('Unsupported runtime')).toBeDefined();
    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'openspec_auto_deliver.launch',
      changeName: 'change-a',
      presetId: 'standard',
    }));
  });

  it('opens Auto Deliver details after a matching launch ack projection', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start Auto Deliver' }));
    ws.emit({
      type: 'openspec_auto_deliver.launch_ack',
      projection: {
        runId: 'auto-ack',
        projectionVersion: 1,
        visibility: 'full',
        changeName: 'change-a',
        status: 'spec_audit_repair',
        stage: 'spec_audit_repair',
        taskStats: { total: 2, checked: 1, unchecked: 1 },
      },
    });
    await flushAsync();

    await waitFor(() => {
      expect(screen.queryByTestId('openspec-auto-launcher')).toBeNull();
      expect(screen.getByTestId('openspec-auto-details')).toBeDefined();
    });
  });

  it('renders Auto Deliver projections, ignores stale updates, and locks manual Team/OpenSpec actions', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    ws.emit({
      type: 'openspec_auto_deliver.projection',
      projection: {
        runId: 'auto-1',
        projectionVersion: 2,
        visibility: 'full',
        changeName: 'change-a',
        launchedFromSessionName: 'my-session',
        targetImplementationSessionName: 'my-session',
        status: 'implementation_task_loop',
        stage: 'implementation_task_loop',
        selectedTeamComboId: 'audit>review>plan',
        startedAt: Date.now() - 1000,
        taskStats: { total: 4, checked: 2, unchecked: 2 },
        implementationPromptCount: 3,
        canStop: true,
        recentFinding: 'fresh finding',
      },
    });
    await flushAsync();

    ws.emit({
      type: 'openspec_auto_deliver.projection',
      projection: {
        runId: 'auto-1',
        projectionVersion: 1,
        visibility: 'full',
        changeName: 'old-change',
        status: 'spec_audit_repair',
        stage: 'spec_audit_repair',
        taskStats: { total: 1, checked: 0, unchecked: 1 },
        recentFinding: 'stale finding',
      },
    });
    await flushAsync();

    expect(screen.queryByTestId('openspec-auto-runbar')).toBeNull();
    expect(screen.queryByText('old-change')).toBeNull();

    const teamButton = screen.getByRole('button', { name: /^team$/i });
    expect((teamButton as HTMLButtonElement).disabled).toBe(true);
    expect(teamButton.getAttribute('title')).toBe('Auto Deliver owns Team lane');

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    expect(screen.getByText('Current Auto Deliver')).toBeDefined();
    const auditButton = screen.getByRole('button', { name: 'audit_action' }) as HTMLButtonElement;
    const achieveButton = screen.getByRole('button', { name: 'achieve_action' }) as HTMLButtonElement;
    expect(auditButton.disabled).toBe(true);
    expect(auditButton.getAttribute('title')).toBe('Auto Deliver owns Team lane');
    expect((screen.getByRole('button', { name: 'implement_action' }) as HTMLButtonElement).disabled).toBe(true);
    expect(achieveButton.disabled).toBe(true);
    expect(achieveButton.getAttribute('title')).toBe('Auto Deliver owns Team lane');
    expect((screen.getByRole('button', { name: 'propose_action' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(auditButton);
    fireEvent.click(achieveButton);
    expect(screen.queryByRole('button', { name: 'audit_implementation_action' })).toBeNull();
    expect(gatherSendCalls(ws)).toEqual([]);
    expect(screen.getByRole('textbox').textContent).toBe('');

    fireEvent.click(screen.getAllByRole('button', { name: 'View' })[0]);
    const details = screen.getByTestId('openspec-auto-details');
    expect(details).toBeDefined();
    expect(within(details).getByText('change-a')).toBeDefined();
    expect(within(details).getByText('mode_audit→mode_review→mode_plan')).toBeDefined();
    expect(within(details).queryByText('audit>review>plan')).toBeNull();
    expect(within(details).getByText('fresh finding')).toBeDefined();
  });

  it('renders redacted Auto Deliver conflict entries without details actions', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'sibling-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    ws.emit({
      type: 'openspec_auto_deliver.projection',
      projection: {
        runId: 'auto-conflict',
        projectionVersion: 1,
        visibility: 'conflict',
        changeName: 'change-a',
        status: 'implementation_task_loop',
        stage: 'implementation_task_loop',
        owningMainSessionName: 'deck_main',
        conflictReason: 'Owned by another visible session',
      },
    });
    await flushAsync();

    expect(screen.queryByTestId('openspec-auto-runbar')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    await flushAsync();

    const entry = screen.getByTestId('openspec-auto-conflict-entry');
    expect(within(entry).getByText('Owned by another visible session')).toBeDefined();
    expect(within(entry).getByText('Details are visible only in participating sessions.')).toBeDefined();
    expect(within(entry).queryByRole('button', { name: 'View' })).toBeNull();
  });

  it('renders Auto Deliver run state in a participating sub-session', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'deck_sub_worker-alpha',
          projectDir: '/repo',
          agentType: 'codex',
        })}
        subSessions={[
          { sessionName: 'deck_sub_worker-alpha', type: 'codex', label: 'Worker Alpha', state: 'idle', parentSession: 'deck_main' },
        ]}
        quickData={makeQuickData() as any}
      />,
    );

    ws.emit({
      type: 'openspec_auto_deliver.projection',
      projection: {
        runId: 'auto-sub',
        projectionVersion: 1,
        visibility: 'full',
        changeName: 'change-sub',
        status: 'implementation_task_loop',
        stage: 'implementation_task_loop',
        owningMainSessionName: 'deck_main',
        targetImplementationSessionName: 'deck_sub_worker-alpha',
        taskStats: { total: 3, checked: 2, unchecked: 1 },
        canStop: true,
      },
    });
    await flushAsync();

    expect(screen.queryByTestId('openspec-auto-runbar')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    await flushAsync();

    const entry = screen.getByTestId('openspec-auto-current-entry');
    expect(within(entry).getByText('change-sub')).toBeDefined();
    expect(within(entry).getByText('deck_main → deck_sub_worker-alpha')).toBeDefined();
  });

  it('translates Auto Deliver terminal reasons and evidence codes in details', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    ws.emit({
      type: 'openspec_auto_deliver.projection',
      projection: {
        runId: 'auto-i18n',
        projectionVersion: 1,
        visibility: 'full',
        changeName: 'change-i18n',
        launchedFromSessionName: 'my-session',
        targetImplementationSessionName: 'my-session',
        status: 'needs_human',
        stage: 'needs_human',
        terminalReason: 'missing_authoritative_json',
        recentFinding: 'missing_authoritative_json',
        evidence: [{ label: 'strict result', summary: 'missing_authoritative_json' }],
        taskStats: { total: 84, checked: 84, unchecked: 0 },
      },
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    await flushAsync();
    fireEvent.click(within(screen.getByTestId('openspec-auto-current-entry')).getByRole('button', { name: 'View' }));
    expect(screen.getByTestId('openspec-auto-details')).toBeDefined();
    const translated = screen.getAllByText('The audit did not produce a final authoritative JSON result.');
    expect(translated.length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText('missing_authoritative_json')).toBeNull();
  });

  it('opens an openspec change folder in the file browser and can insert files from it', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'archive', path: '/repo/openspec/changes/archive', isDir: true, hidden: false },
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    expect(screen.queryByRole('button', { name: 'archive' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'pinned_repo' }));

    const browser = await screen.findByTestId('mock-file-browser');
    expect(browser.getAttribute('data-initial-path')).toBe('/repo/openspec/changes/change-a');
    expect(browser.getAttribute('data-mode')).toBe('file-multi');
    expect(browser.getAttribute('data-default-tab')).toBe('files');
    expect(browser.getAttribute('data-changes-root-path')).toBe('');

    fireEvent.click(screen.getByRole('button', { name: 'mock-file-confirm' }));

    expect(screen.getByRole('textbox').textContent).toBe('@openspec/changes/change-a/proposal.md');
    expect(screen.queryByTestId('mock-file-browser')).toBeNull();
  });

  it('does not leave openspec changes loading when the list request cannot be sent', async () => {
    const ws = makeWs();
    ws.fsListDir.mockImplementation(() => {
      throw new Error('WebSocket not connected');
    });
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));

    expect(screen.queryByText('loading')).toBeNull();
    expect(screen.getByText('openspec_unavailable')).toBeDefined();
    expect(screen.getByRole('button', { name: 'propose_action' })).toBeDefined();
  });

  it('times out openspec changes loading if the daemon never responds', async () => {
    vi.useFakeTimers();
    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
      expect(screen.getByText('loading')).toBeDefined();

      await act(async () => {
        vi.advanceTimersByTime(OPENSPEC_LIST_REQUEST_TIMEOUT_MS);
      });

      expect(screen.queryByText('loading')).toBeNull();
      expect(screen.getByText('openspec_timeout')).toBeDefined();
      expect(screen.getByRole('button', { name: 'propose_action' })).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('inserts an openspec implementation-audit prompt without sending immediately', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'audit_action' }));
    fireEvent.click(screen.getByRole('button', { name: 'audit_implementation_action' }));

    expect(screen.getByRole('textbox').textContent).toBe('audit implementation @openspec/changes/change-a, fix code gaps and update openspec files');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('inserts an openspec spec-audit prompt without sending immediately', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'audit_action' }));
    fireEvent.click(screen.getByRole('button', { name: 'audit_spec_action' }));

    expect(screen.getByRole('textbox').textContent).toBe('audit spec @openspec/changes/change-a, update proposal design specs and tasks');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('inserts an openspec implement prompt without sending immediately', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'implement_action' }));

    expect(screen.getByRole('textbox').textContent).toBe('implement @openspec/changes/change-a, keep openspec artifacts aligned while coding');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('sends an openspec achieve prompt directly', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'achieve_action' }));

    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: 'complete @openspec/changes/change-a, update proposal design specs tasks and archive if done',
    });
  });

  it('inserts an openspec propose-from-discussion prompt without sending immediately', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    fireEvent.click(screen.getByRole('button', { name: 'propose_action' }));
    fireEvent.click(screen.getByRole('button', { name: 'propose_from_discussion_action' }));

    expect(screen.getByRole('textbox').textContent).toBe('generate openspec change from recent discussion and write proposal design specs tasks');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('inserts an openspec propose-from-description prompt without sending immediately', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    fireEvent.click(screen.getByRole('button', { name: 'propose_action' }));
    fireEvent.click(screen.getByRole('button', { name: 'propose_from_description_action' }));

    expect(screen.getByRole('textbox').textContent).toBe('generate openspec change from description below and write proposal design specs tasks');
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('OpenSpec Execute dropdown pins the saved template, lists eligible sessions, sets/clears the preference, and dispatches the OpenSpec prompt to the chosen session', async () => {
    const ws = makeWs();
    // Saved per-project execution template for serverId "srv-exec" → the worker
    // sub-session "deck_sub_pinned". The dropdown must PIN it first.
    getUserPrefMock.mockImplementation(async (key: unknown) => {
      if (key === 'exec_routing.template:srv-exec') return 'deck_sub_pinned';
      return null;
    });

    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        serverId="srv-exec"
        sessions={[
          makeSession({ name: 'my-session', role: 'w1', agentType: 'codex' }),
          // Main/brain session is excluded from the Execute selector.
          mainSession,
        ]}
        subSessions={[
          { sessionName: 'deck_sub_pinned', type: 'codex', label: 'pinned', state: 'idle', parentSession: 'my-session', executionTemplateEligible: true },
          { sessionName: 'deck_sub_other', type: 'codex', label: 'other', state: 'idle', parentSession: 'my-session', executionTemplateEligible: true },
          // Ineligible sub-session — must NOT appear.
          { sessionName: 'deck_sub_blocked', type: 'codex', label: 'blocked', state: 'idle', parentSession: 'my-session', executionTemplateEligible: false },
        ]}
        quickData={makeQuickData() as any}
      />,
    );
    await flushAsync();

    // Open the OpenSpec panel with a single change. Execute is now a per-change
    // row action, so the trigger lives inside that change's row.
    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    // Open the change row's Execute dropdown (per-change trigger + menu).
    const row = screen.getByTestId('openspec-change-row-change-a');
    fireEvent.click(within(row).getByTestId('openspec-execute-trigger-change-a'));
    const menu = screen.getByTestId('openspec-execute-menu-change-a');

    // Pinned saved template appears FIRST as a dispatch item.
    const pinned = within(menu).getByTestId('openspec-execute-pinned');
    expect(pinned).toBeDefined();
    const dispatchButtons = menu.querySelectorAll('[data-testid^="openspec-execute-session-"], [data-testid="openspec-execute-pinned"]');
    expect(dispatchButtons[0]).toBe(pinned);

    // Eligible non-current/non-main sessions are listed; the pinned one is not
    // duplicated below, and the ineligible/main sessions are excluded.
    expect(within(menu).getByTestId('openspec-execute-session-deck_sub_other')).toBeDefined();
    expect(within(menu).queryByTestId('openspec-execute-session-deck_sub_pinned')).toBeNull();
    expect(within(menu).queryByTestId('openspec-execute-session-deck_sub_blocked')).toBeNull();
    expect(within(menu).queryByTestId('openspec-execute-session-deck_my-project_brain')).toBeNull();

    // Choosing the pinned session dispatches THIS change's OpenSpec implement
    // prompt to it (and closes the panel). Cross-session routing must NOT inject
    // into the composer.
    fireEvent.click(pinned);
    expect(ws.sendSessionMessage).toHaveBeenCalledWith(
      'deck_sub_pinned',
      'implement @openspec/changes/change-a, keep openspec artifacts aligned while coding',
    );
    expect(screen.getByRole('textbox').textContent).toBe('');

    // Re-open the OpenSpec panel, then the row's Execute submenu, and set a
    // DIFFERENT session as the shared default → persists the SAME per-project
    // execution-template preference (no OpenSpec-only key).
    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();
    fireEvent.click(within(screen.getByTestId('openspec-change-row-change-a')).getByTestId('openspec-execute-trigger-change-a'));
    fireEvent.click(screen.getByTestId('openspec-execute-set-deck_sub_other'));
    await flushAsync();
    expect(saveUserPrefMock).toHaveBeenCalledWith('exec_routing.template:srv-exec', 'deck_sub_other');

    // Re-open the Execute submenu and CLEAR the default (allowed HERE, unlike
    // the generic dropdown) → writes the empty sentinel to the SAME key.
    fireEvent.click(within(screen.getByTestId('openspec-change-row-change-a')).getByTestId('openspec-execute-trigger-change-a'));
    fireEvent.click(screen.getByTestId('openspec-execute-clear'));
    await flushAsync();
    expect(saveUserPrefMock).toHaveBeenCalledWith('exec_routing.template:srv-exec', '');
  });

  it('OpenSpec Execute dropdown dispatches to a non-default eligible session for the current change', async () => {
    const ws = makeWs();
    getUserPrefMock.mockResolvedValue(null); // no saved default

    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        serverId="srv-exec"
        sessions={[makeSession({ name: 'my-session', role: 'w1', agentType: 'codex' })]}
        subSessions={[
          { sessionName: 'deck_sub_worker', type: 'codex', label: 'worker', state: 'idle', parentSession: 'my-session', executionTemplateEligible: true },
        ]}
        quickData={makeQuickData() as any}
      />,
    );
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-z', path: '/repo/openspec/changes/change-z', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    const row = screen.getByTestId('openspec-change-row-change-z');
    fireEvent.click(within(row).getByTestId('openspec-execute-trigger-change-z'));
    const menu = screen.getByTestId('openspec-execute-menu-change-z');
    // No saved default → no pinned item.
    expect(within(menu).queryByTestId('openspec-execute-pinned')).toBeNull();

    fireEvent.click(within(menu).getByTestId('openspec-execute-session-deck_sub_worker'));
    expect(ws.sendSessionMessage).toHaveBeenCalledWith(
      'deck_sub_worker',
      'implement @openspec/changes/change-z, keep openspec artifacts aligned while coding',
    );
  });

  it('shows openspec propose even when there are no existing changes', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [],
    });
    await flushAsync();

    expect(screen.getByRole('button', { name: 'propose_action' })).toBeDefined();
  });

  it('shows OpenSpec to a shared participant using the owner project path', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv-shared"
        activeSession={makeSession({
          name: 'deck_shared_brain',
          projectDir: '/owner/project',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          sharedState: { effectiveRole: 'participant', status: 'active' },
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));

    expect(ws.fsListDir).toHaveBeenCalledWith(
      '/owner/project/openspec/changes',
      false,
      false,
    );
  });

  it('limits openspec dropdown height to the visible space above the trigger', async () => {
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function mockRect() {
      const el = this as HTMLElement;
      if (el.getAttribute('title') === 'OpenSpec changes') {
        return {
          x: 0, y: 0, top: 220, left: 0, right: 120, bottom: 252, width: 120, height: 32,
          toJSON() { return {}; },
        } as DOMRect;
      }
      return {
        x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0,
        toJSON() { return {}; },
      } as DOMRect;
    });

    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });

    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));

      const dropdown = document.querySelector('.menu-dropdown-openspec') as HTMLElement;
      expect(dropdown.style.position).toBe('fixed');
      expect(dropdown.style.bottom).toBe('584px');
      expect(dropdown.style.maxHeight).toBe('208px');
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
    }
  });

  it('raises openspec dropdowns above surrounding cards on desktop', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    const dropdown = document.querySelector('.menu-dropdown-openspec') as HTMLElement;
    expect(dropdown).toBeTruthy();
    expect(dropdown.style.position).toBe('fixed');
    expect(dropdown.style.zIndex).toBe('2147483646');

    fireEvent.click(screen.getByRole('button', { name: 'audit_action' }));

    const submenu = document.querySelector('.openspec-submenu') as HTMLElement;
    expect(submenu).toBeTruthy();
    expect(submenu.style.position).toBe('fixed');
    expect(submenu.style.zIndex).toBe('2147483647');
    expect(within(submenu).getByRole('button', { name: 'audit_implementation_action' })).toBeDefined();
    expect(within(submenu).getByRole('button', { name: 'audit_spec_action' })).toBeDefined();
  });

  it('keeps the desktop openspec audit submenu open when clicking inside the portal submenu', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
    ws.emit({
      type: 'fs.ls_response',
      requestId: 'openspec-request',
      status: 'ok',
      resolvedPath: '/repo/openspec/changes',
      entries: [
        { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
      ],
    });
    await flushAsync();

    fireEvent.click(screen.getByRole('button', { name: 'audit_action' }));

    const submenu = document.querySelector('.openspec-submenu') as HTMLElement;
    expect(submenu).toBeTruthy();

    fireEvent.mouseDown(within(submenu).getByRole('button', { name: 'audit_implementation_action' }));

    expect(document.querySelector('.openspec-submenu')).toBeTruthy();
    expect(screen.getByRole('button', { name: /openspec/i })).toBeDefined();
  });

  it('collapses openspec actions behind a disclosure toggle on mobile', async () => {
    const innerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });

    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
      ws.emit({
        type: 'fs.ls_response',
        requestId: 'openspec-request',
        status: 'ok',
        resolvedPath: '/repo/openspec/changes',
        entries: [
          { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
        ],
      });
      await flushAsync();

      expect(screen.queryByRole('button', { name: 'implement_action' })).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'expand change-a' }));

      expect(screen.getByRole('button', { name: 'implement_action' })).toBeDefined();
      expect(screen.getByRole('button', { name: 'collapse change-a' })).toBeDefined();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
    }
  });

  it('keeps the OpenSpec Auto Deliver launcher outside the mobile change-list scroller', async () => {
    const innerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });

    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
      ws.emit({
        type: 'fs.ls_response',
        requestId: 'openspec-request',
        status: 'ok',
        resolvedPath: '/repo/openspec/changes',
        entries: [
          { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
          { name: 'change-b', path: '/repo/openspec/changes/change-b', isDir: true, hidden: false },
          { name: 'change-c', path: '/repo/openspec/changes/change-c', isDir: true, hidden: false },
        ],
      });
      await flushAsync();

      fireEvent.click(screen.getByRole('button', { name: 'expand change-a' }));
      fireEvent.click(screen.getByRole('button', { name: 'Auto' }));

      const launcher = screen.getByTestId('openspec-auto-launcher');
      const mobileSheet = document.querySelector('.menu-dropdown-openspec-inline') as HTMLElement;
      const scrollArea = document.querySelector('.openspec-dropdown-scroll') as HTMLElement;
      expect(launcher).toBeDefined();
      expect(mobileSheet).toBeTruthy();
      expect(scrollArea).toBeTruthy();
      expect(scrollArea.contains(launcher)).toBe(false);
      expect(launcher.parentElement).toBe(mobileSheet);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
    }
  });

  it('anchors the openspec audit submenu to the audit button on mobile', async () => {
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function mockRect() {
      const el = this as HTMLElement;
      if (el.classList?.contains('shortcuts-model')) {
        return {
          x: 250, y: 0, top: 720, left: 250, right: 360, bottom: 752, width: 110, height: 32,
          toJSON() { return {}; },
        } as DOMRect;
      }
      if (el.textContent?.trim() === 'audit_action') {
        return {
          x: 260, y: 0, top: 648, left: 260, right: 328, bottom: 676, width: 68, height: 28,
          toJSON() { return {}; },
        } as DOMRect;
      }
      return {
        x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0,
        toJSON() { return {}; },
      } as DOMRect;
    });

    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
      ws.emit({
        type: 'fs.ls_response',
        requestId: 'openspec-request',
        status: 'ok',
        resolvedPath: '/repo/openspec/changes',
        entries: [
          { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
        ],
      });
      await flushAsync();

      fireEvent.click(screen.getByRole('button', { name: 'expand change-a' }));
      fireEvent.click(screen.getByRole('button', { name: 'audit_action' }));

      const submenu = document.querySelector('.openspec-submenu') as HTMLElement;
      expect(submenu).toBeTruthy();
      expect(submenu.className).toContain('openspec-submenu-inline');
      expect(within(submenu).getByRole('button', { name: 'audit_implementation_action' })).toBeDefined();
      expect(within(submenu).getByRole('button', { name: 'audit_spec_action' })).toBeDefined();
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
    }
  });

  it('renders the openspec change list inline in compact mobile mode', async () => {
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function mockRect() {
      const el = this as HTMLElement;
      if (el.classList?.contains('shortcuts-model')) {
        return {
          x: 300, y: 0, top: 708, left: 300, right: 372, bottom: 740, width: 72, height: 32,
          toJSON() { return {}; },
        } as DOMRect;
      }
      if (el.getAttribute('title') === 'OpenSpec changes') {
        return {
          x: 314, y: 0, top: 708, left: 314, right: 372, bottom: 740, width: 58, height: 32,
          toJSON() { return {}; },
        } as DOMRect;
      }
      return {
        x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0,
        toJSON() { return {}; },
      } as DOMRect;
    });

    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
          compact={true}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
      ws.emit({
        type: 'fs.ls_response',
        requestId: 'openspec-request',
        status: 'ok',
        resolvedPath: '/repo/openspec/changes',
        entries: [
          { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
        ],
      });
      await flushAsync();

      const dropdown = document.querySelector('.menu-dropdown-openspec') as HTMLElement;
      expect(dropdown).toBeTruthy();
      expect(dropdown.className).toContain('menu-dropdown-openspec-inline');
      expect(dropdown.style.position).toBe('');
      expect(within(dropdown).getByRole('button', { name: 'change-a' })).toBeDefined();
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
    }
  });

  it('renders the openspec change list inline on mobile for the main session', async () => {
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });

    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'main-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
      ws.emit({
        type: 'fs.ls_response',
        requestId: 'openspec-request',
        status: 'ok',
        resolvedPath: '/repo/openspec/changes',
        entries: [
          { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
        ],
      });
      await flushAsync();

      const dropdown = document.querySelector('.menu-dropdown-openspec') as HTMLElement;
      expect(dropdown).toBeTruthy();
      expect(dropdown.className).toContain('menu-dropdown-openspec-inline');
      expect(within(dropdown).getByRole('button', { name: 'change-a' })).toBeDefined();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
    }
  });

  it('anchors the openspec propose submenu to the propose button on mobile', async () => {
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function mockRect() {
      const el = this as HTMLElement;
      if (el.classList?.contains('shortcuts-model')) {
        return {
          x: 250, y: 0, top: 720, left: 250, right: 360, bottom: 752, width: 110, height: 32,
          toJSON() { return {}; },
        } as DOMRect;
      }
      if (el.textContent?.trim() === 'propose_action') {
        return {
          x: 265, y: 0, top: 662, left: 265, right: 375, bottom: 694, width: 110, height: 32,
          toJSON() { return {}; },
        } as DOMRect;
      }
      return {
        x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0,
        toJSON() { return {}; },
      } as DOMRect;
    });

    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
      ws.emit({
        type: 'fs.ls_response',
        requestId: 'openspec-request',
        status: 'ok',
        resolvedPath: '/repo/openspec/changes',
        entries: [],
      });
      await flushAsync();

      fireEvent.click(screen.getByRole('button', { name: 'propose_action' }));

      const submenu = document.querySelector('.openspec-submenu') as HTMLElement;
      expect(submenu).toBeTruthy();
      expect(submenu.className).toContain('openspec-submenu-inline');
      expect(within(submenu).getByRole('button', { name: 'propose_from_discussion_action' })).toBeDefined();
      expect(within(submenu).getByRole('button', { name: 'propose_from_description_action' })).toBeDefined();
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
    }
  });

  it('opens the openspec audit submenu below the trigger when the trigger is high in the viewport', async () => {
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function mockRect() {
      const el = this as HTMLElement;
      if (el.classList?.contains('shortcuts-model')) {
        return {
          x: 250, y: 0, top: 720, left: 250, right: 360, bottom: 752, width: 110, height: 32,
          toJSON() { return {}; },
        } as DOMRect;
      }
      if (el.textContent?.trim() === 'audit_action') {
        return {
          x: 248, y: 0, top: 92, left: 248, right: 328, bottom: 120, width: 80, height: 28,
          toJSON() { return {}; },
        } as DOMRect;
      }
      return {
        x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0,
        toJSON() { return {}; },
      } as DOMRect;
    });

    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session', projectDir: '/repo', agentType: 'codex' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: /openspec/i }));
      ws.emit({
        type: 'fs.ls_response',
        requestId: 'openspec-request',
        status: 'ok',
        resolvedPath: '/repo/openspec/changes',
        entries: [
          { name: 'change-a', path: '/repo/openspec/changes/change-a', isDir: true, hidden: false },
        ],
      });
      await flushAsync();

      fireEvent.click(screen.getByRole('button', { name: 'expand change-a' }));
      fireEvent.click(screen.getByRole('button', { name: 'audit_action' }));

      const submenu = document.querySelector('.openspec-submenu') as HTMLElement;
      expect(submenu).toBeTruthy();
      expect(submenu.className).toContain('openspec-submenu-inline');
      expect(within(submenu).getByRole('button', { name: 'audit_implementation_action' })).toBeDefined();
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight });
    }
  });

  it('clears input after send', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'hello world';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    expect(input.textContent).toBe('');
  });

  it('ignores legacy pendingMessages when pending entries are empty', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          runtimeType: 'transport',
          transportPendingMessages: ['queued first', 'queued second'],
          transportPendingMessageEntries: [],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(document.querySelector('.controls-queued-hint')).toBeFalsy();
    expect(screen.queryByText('queued first')).toBeNull();
    expect(screen.queryByText('queued second')).toBeNull();
  });

  it('does not resurrect stale pendingMessages when a versioned empty entries snapshot is present', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          runtimeType: 'transport',
          transportPendingMessages: ['stale queued'],
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 12,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(document.querySelector('.controls-queued-hint')).toBeFalsy();
    expect(screen.queryByText('stale queued')).toBeNull();
  });

  it('does not create or clear a queued card from legacy pendingMessages', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessages: ['legacy stale send'],
          transportPendingMessageEntries: [],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.queryByText('legacy stale send')).toBeNull();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'transport-user:real-command-id',
          sessionId: 'qwen-session',
          type: 'user.message',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: { text: 'legacy stale send', commandId: 'real-command-id' },
        },
      });
    });

    expect(screen.queryByText('legacy stale send')).toBeNull();
  });

  it('clears the queued card when a drained user.message carries commandId != clientMessageId (recovery drain)', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessages: ['commit&push'],
          transportPendingMessageEntries: [{ clientMessageId: 'cmid-1', text: 'commit&push' }],
          transportPendingMessageVersion: 1,
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('commit&push')).toBeDefined();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'transport-user:cmid-1',
          sessionId: 'qwen-session',
          type: 'user.message',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          // Recovery/resend drain shape: BOTH ids, commandId != clientMessageId.
          // Settling only commandId (the regression) left the card up.
          payload: { text: 'commit&push', commandId: 'daemon-cmd-xyz', clientMessageId: 'cmid-1', pendingMessageVersion: 2 },
        },
      });
    });

    expect(screen.queryByText('commit&push')).toBeNull();
  });

  it('suppresses a stale editable queue card from the materialized timeline after a live queue frame is missed', () => {
    const ws = makeWs();
    const activeSession = makeSession({
      name: 'qwen-session',
      runtimeType: 'transport',
      state: 'running',
      transportPendingMessageEntries: [{ clientMessageId: 'queued-before-drain', text: 'old queued text' }],
      transportPendingMessageVersion: 8,
    });
    const { rerender } = render(
      <SessionControls
        ws={ws as any}
        activeSession={activeSession}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('old queued text')).toBeDefined();

    // The sub-session timeline has already materialized the daemon's delivery,
    // but the parent SessionInfo is intentionally stale and no live WS event is
    // emitted to SessionControls. This is the production failure that left an
    // editable card whose edit later failed with "Queued message not found".
    rerender(
      <SessionControls
        ws={ws as any}
        activeSession={activeSession}
        quickData={makeQuickData() as any}
        transportTimelineEvents={[{
          eventId: 'transport-user:queued-before-drain',
          sessionId: 'qwen-session',
          type: 'user.message',
          ts: Date.now(),
          seq: 2,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            text: 'old queued text',
            clientMessageId: 'queued-before-drain',
            pendingMessageVersion: 9,
          },
        }]}
      />,
    );

    expect(screen.queryByText('old queued text')).toBeNull();
    expect(document.querySelector('.controls-queued-hint')).toBeFalsy();
  });

  it('treats partial queued transport entries as authoritative', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessages: ['queued first', 'queued second'],
          transportPendingMessageEntries: [
            { clientMessageId: 'msg-1', text: 'queued first' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByText('queued first')).toBeDefined();
    expect(screen.queryByText('queued second')).toBeNull();
  });

  it('renders shared actor labels on queued transport messages', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessages: ['shared queued'],
          transportPendingMessageEntries: [
            {
              clientMessageId: 'msg-shared',
              text: 'shared queued',
              sharedActor: {
                actorUserId: 'user-shared',
                actorDisplayName: 'Ada Shared',
                effectiveActorRole: 'participant',
                origin: 'shared-tab',
                actionId: 'action-shared',
                primaryShareId: 'share-1',
                authorizedAt: 1,
                snapshot: {
                  target: { kind: 'main', serverId: 'srv-1', sessionName: 'qwen-session' },
                  effectiveRole: 'participant',
                  historyCutoffAt: 1,
                  authorizedAt: 1,
                  primaryShareId: 'share-1',
                  coveringShareIds: ['share-1'],
                  expiresAt: null,
                  nextCoverageRecheckAt: null,
                },
              },
            },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByText('shared queued')).toBeDefined();
    expect(screen.getByText('Ada Shared · Participant')).toBeDefined();
  });

  it('renders server-member actor labels on queued transport messages', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessages: ['member queued'],
          transportPendingMessageEntries: [
            {
              clientMessageId: 'msg-member',
              text: 'member queued',
              sharedActor: {
                actorUserId: 'user-member',
                actorDisplayName: 'Mira Member',
                effectiveActorRole: 'server-member',
                origin: 'server-member',
                actionId: 'action-member',
                primaryShareId: null,
                authorizedAt: 1,
                snapshot: {
                  target: { kind: 'main', serverId: 'srv-1', sessionName: 'qwen-session' },
                  effectiveRole: 'participant',
                  historyCutoffAt: 0,
                  authorizedAt: 1,
                  primaryShareId: null,
                  coveringShareIds: [],
                  nextCoverageRecheckAt: null,
                },
              },
            },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByText('member queued')).toBeDefined();
    expect(screen.getByText('Mira Member · Server member')).toBeDefined();
  });

  it('does not offer edit or delete actions for legacy queued fallback entries', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessages: ['queued first'],
          transportPendingMessageEntries: [],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.queryByRole('button', { name: /edit/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /delete/i })).toBeNull();
  });

  it('stop action requires 3-level inline confirmation for main session without window.confirm', () => {
    const ws = makeWs();
    const confirmSpy = vi.spyOn(window, 'confirm');
    const onErrorToast = vi.fn();
    try {
      render(<SessionControls ws={ws as any} onErrorToast={onErrorToast} activeSession={makeSession({ name: 'my-session', project: 'my-project' })} quickData={makeQuickData() as any} />);
      // Open the ⋯ menu
      fireEvent.click(screen.getByTitle('actions'));
      const actionsMenu = document.querySelector('.session-actions-menu') as HTMLElement;
      // Click 1: triggers level 1 (warn)
      const stopBtn = within(actionsMenu).getByRole('button', { name: /stop/i });
      fireEvent.click(stopBtn);
      expect(ws.sendSessionCommand).not.toHaveBeenCalled();
      // Click 2: triggers level 2 (danger)
      const warnBtn = within(actionsMenu).getByRole('button', { name: /stop/i });
      fireEvent.click(warnBtn);
      expect(ws.sendSessionCommand).not.toHaveBeenCalled();
      // Click 3: executes stop directly without blocking window.confirm
      const dangerBtn = within(actionsMenu).getByRole('button', { name: /stop/i });
      fireEvent.click(dangerBtn);
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('stop', { project: 'my-project' });
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(onErrorToast).not.toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('restart action executes on 2nd inline confirmation click without window.confirm', () => {
    const ws = makeWs();
    const confirmSpy = vi.spyOn(window, 'confirm');
    try {
      render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session', project: 'my-project' })} quickData={makeQuickData() as any} />);
      fireEvent.click(screen.getByTitle('actions'));
      const actionsMenu = document.querySelector('.session-actions-menu') as HTMLElement;
      const restartBtn = within(actionsMenu).getByRole('button', { name: /restart/i });
      fireEvent.click(restartBtn);
      expect(ws.sendSessionCommand).not.toHaveBeenCalled();
      fireEvent.click(within(actionsMenu).getByRole('button', { name: /confirm_restart/i }));
      expect(ws.sendSessionCommand).toHaveBeenCalledWith('restart', { project: 'my-project' });
      expect(confirmSpy).not.toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('input changes on typing', () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'typed text';
    fireEvent.input(input);
    expect(input.textContent).toBe('typed text');
  });

  it('send button is disabled when ws is null', () => {
    render(<SessionControls ws={null} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const sendBtn = screen.getByRole('button', { name: /send/i }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);
  });

  it('input has contenteditable false when activeSession is null', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={null} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    expect(input.getAttribute('contenteditable')).toBe('false');
  });

  it('pressing Enter submits the message', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'enter message';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: 'enter message',
    });
  });

  it('typing /stop in a transport input sends direct urgent cancel instead of chat text', () => {
    const ws = makeWs();
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({ name: 'qwen-session', agentType: 'qwen', state: 'running' })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '/stop';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    // STOP must stay on the urgent lane. A regular session.cancel would be
    // gated by ws-client probe state and can be dropped during tab/focus
    // resume, which is the regression this test locks down.
    expectUrgentCancelPayload(ws, { sessionName: 'qwen-session' });
    expect(gatherSendCalls(ws)).not.toContainEqual(expect.objectContaining({ text: '/stop' }));
    expect(onSend).not.toHaveBeenCalled();
  });

  it('puts a running Append-mode send straight into the timeline instead of the queue strip', () => {
    const ws = makeWs();
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    // Append is the account default -- no toggle needed.
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'steer the running turn';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    const payload = gatherSendCalls(ws)[0];
    expect(payload).toMatchObject({
      sessionName: 'qwen-session',
      text: 'steer the running turn',
      deliveryMode: SESSION_SEND_DELIVERY_MODES.APPEND,
    });
    // Optimistic timeline bubble, keyed by the same id the daemon echoes.
    expect(onSend).toHaveBeenCalledOnce();
    expect(onSend.mock.calls[0]![1]).toBe('steer the running turn');
    expect(onSend.mock.calls[0]![2]).toMatchObject({
      commandId: payload.commandId,
      extra: { deliveryMode: SESSION_SEND_DELIVERY_MODES.APPEND },
    });
    // ...and no local queue card for it.
    expect(screen.queryByText('steer the running turn')).toBeNull();
  });

  it('shows a running transport send in the queue instead of injecting a timeline bubble', () => {
    const ws = makeWs();
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'queue this while busy';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expectSendPayload(ws, {
      sessionName: 'qwen-session',
      text: 'queue this while busy',
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText('queue this while busy')).toBeDefined();
  });

  it('uses active thinking as a busy signal for transport sends even before session.state catches up', () => {
    const ws = makeWs();
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'idle',
        })}
        activeThinking={true}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'queue from thinking';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expectSendPayload(ws, {
      sessionName: 'qwen-session',
      text: 'queue from thinking',
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText('queue from thinking')).toBeDefined();
  });

  it('uses active timeline turn as a busy signal for transport sends after assistant text starts', () => {
    const ws = makeWs();
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'idle',
        })}
        activeTransportTurn={true}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'queue after assistant text';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expectSendPayload(ws, {
      sessionName: 'qwen-session',
      text: 'queue after assistant text',
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText('queue after assistant text')).toBeDefined();
  });

  it('surfaces a normal send as locally failed when the socket write throws', () => {
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementation(() => {
      throw new Error('WebSocket not connected');
    });
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'idle',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'must not vanish';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(onSend).toHaveBeenCalledWith('qwen-session', 'must not vanish', expect.objectContaining({
      commandId: expect.any(String),
      localFailure: 'WebSocket not connected',
    }));
  });

  it('falls back to HTTP send when the socket write throws and serverId is available', () => {
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementation(() => {
      throw new Error('WebSocket not connected');
    });
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'idle',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
        serverId="server-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'fallback send';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(sendSessionViaHttpMock).toHaveBeenCalledWith('server-1', expect.objectContaining({
      sessionName: 'qwen-session',
      text: 'fallback send',
      commandId: expect.any(String),
    }));
    expect(onSend).toHaveBeenCalledWith('qwen-session', 'fallback send', expect.not.objectContaining({
      localFailure: expect.any(String),
    }));
  });

  it('falls back to HTTP send when ws is temporarily unavailable', () => {
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={null}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'idle',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
        serverId="server-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'http only send';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(sendSessionViaHttpMock).toHaveBeenCalledWith('server-1', expect.objectContaining({
      sessionName: 'qwen-session',
      text: 'http only send',
      commandId: expect.any(String),
    }));
    expect(onSend).toHaveBeenCalledWith('qwen-session', 'http only send', expect.objectContaining({
      commandId: expect.any(String),
    }));
  });

  it('forwards explicit companion or primary-override accountUserId on HTTP send and cancel fallback only when defined', () => {
    for (const accountUserId of [undefined, 'usr-comp', null] as const) {
      sendSessionViaHttpMock.mockClear();
      cancelSessionViaHttpMock.mockClear();
      const ws = {
        ...makeWs(),
        getExplicitAccountUserId: () => accountUserId,
      };
      ws.sendSessionCommandUrgent.mockImplementation(() => {
        throw new Error('WebSocket not connected');
      });
      const { unmount } = render(
        <SessionControls
          ws={ws as any}
          activeSession={makeTransportSession({
            name: 'qwen-session',
            agentType: 'qwen',
            state: 'running',
          })}
          quickData={makeQuickData() as any}
          onSend={vi.fn()}
          serverId="server-1"
        />,
      );

      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = `scoped ${String(accountUserId)}`;
      fireEvent.input(input);
      fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

      if (accountUserId === undefined) {
        expect(sendSessionViaHttpMock.mock.calls[0]).toHaveLength(2);
        expect(sendSessionViaHttpMock).toHaveBeenCalledWith(
          'server-1',
          expect.objectContaining({ sessionName: 'qwen-session', text: 'scoped undefined' }),
        );
      } else {
        expect(sendSessionViaHttpMock).toHaveBeenCalledWith(
          'server-1',
          expect.objectContaining({ sessionName: 'qwen-session', text: `scoped ${String(accountUserId)}` }),
          { accountUserId },
        );
      }

      const stopBtn = screen.getByRole('button', { name: /^stop$/i }) as HTMLButtonElement;
      fireEvent.click(stopBtn);
      if (accountUserId === undefined) {
        expect(cancelSessionViaHttpMock.mock.calls[0]).toHaveLength(2);
        expect(cancelSessionViaHttpMock).toHaveBeenCalledWith(
          'server-1',
          expect.objectContaining({ sessionName: 'qwen-session' }),
        );
      } else {
        expect(cancelSessionViaHttpMock).toHaveBeenCalledWith(
          'server-1',
          expect.objectContaining({ sessionName: 'qwen-session' }),
          { accountUserId },
        );
      }
      unmount();
    }
  });

  it('keeps a running transport send visible as failed when the socket write throws', () => {
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementation(() => {
      throw new Error('WebSocket not connected');
    });
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'failed queued send';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByText('failed queued send')).toBeDefined();
    expect(screen.getByLabelText('sendFailedLabel')).toBeDefined();
    expect(screen.getByRole('button', { name: 'retrySend' })).toBeDefined();
  });

  it('keeps an optimistic queue entry across transient non-running session snapshots', () => {
    const ws = makeWs();
    const onSend = vi.fn();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'do not disappear';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(screen.getByText('do not disappear')).toBeDefined();

    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'idle',
          transportPendingMessages: [],
          transportPendingMessageEntries: [],
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    expect(screen.getByText('do not disappear')).toBeDefined();
  });

  it('does not clear a new local queue entry when an older daemon queue drains', () => {
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: ['old daemon queued'],
          transportPendingMessageEntries: [{ clientMessageId: 'old-daemon-id', text: 'old daemon queued' }],
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('old daemon queued')).toBeDefined();

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'new local send must stay';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(screen.getByText('new local send must stay')).toBeDefined();

    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: [],
          transportPendingMessageEntries: [],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.queryByText('old daemon queued')).toBeNull();
    expect(screen.getByText('new local send must stay')).toBeDefined();
  });

  it('clears optimistic queue entries when daemon sends an authoritative empty pending snapshot', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'queued then drained';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(screen.getByText('queued then drained')).toBeDefined();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'state-empty-pending',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 1,
            pendingMessageEntries: [],
          },
        },
      });
    });

    expect(screen.queryByText('queued then drained')).toBeNull();
  });

  it('drops an incoming queued entry once its message reaches the timeline even if the snapshot still lists it', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          // Daemon snapshot still lists the message as pending — the stale
          // snapshot the resend / auto-deliver "queued" emit leaves until idle.
          transportPendingMessages: ['stuck message'],
          transportPendingMessageEntries: [{ clientMessageId: 'stuck-1', text: 'stuck message' }],
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('stuck message')).toBeDefined();

    // The message reaches the timeline → delivered, no longer queued.
    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'um-stuck-1',
          sessionId: 'qwen-session',
          type: 'user.message',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: { text: 'stuck message', commandId: 'stuck-1' },
        },
      });
    });

    // The daemon pending snapshot (prop) STILL lists it, but the timeline is
    // authoritative — the zombie queued entry is gone.
    expect(screen.queryByText('stuck message')).toBeNull();
  });

  it('applies a realtime empty queue snapshot even when activeSession props still carry stale queued entries', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: ['stale prop queued'],
          transportPendingMessageEntries: [{ clientMessageId: 'stale-prop-1', text: 'stale prop queued' }],
          transportPendingMessageVersion: 3,
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('stale prop queued')).toBeDefined();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'state-empty-pending-live',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 2,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 4,
            pendingMessageEntries: [],
          },
        },
      });
    });

    expect(screen.queryByText('stale prop queued')).toBeNull();
  });

  it('applies realtime empty queue snapshots for sub-session controls too', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          project: 'my-project',
          role: 'w1',
          agentType: 'codex-sdk',
          state: 'running',
          transportPendingMessages: ['sub stale queued'],
          transportPendingMessageEntries: [{ clientMessageId: 'sub-stale-1', text: 'sub stale queued' }],
          transportPendingMessageVersion: 5,
        })}
        subSessionId="worker"
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('sub stale queued')).toBeDefined();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'sub-state-empty-pending-live',
          sessionId: 'deck_sub_worker',
          type: 'session.state',
          ts: Date.now(),
          seq: 3,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 6,
            pendingMessageEntries: [],
          },
        },
      });
    });

    expect(screen.queryByText('sub stale queued')).toBeNull();
  });

  it('keeps the sub-session queue listener mounted across parent session-state rerenders', () => {
    const ws = makeWs();
    const queuedEntry = { clientMessageId: 'sub-burst-1', text: 'sub burst queued' };
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_burst',
          project: 'my-project',
          role: 'w1',
          agentType: 'codex-sdk',
          state: 'stopping',
          transportPendingMessageEntries: [queuedEntry],
          transportPendingMessageVersion: 7,
        })}
        subSessionId="burst"
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('sub burst queued')).toBeDefined();
    const queueListenerRegistrationCount = () => ws.onMessage.mock.calls.filter(
      ([handler]) => (handler as { name?: string }).name === 'handleRealtimeQueueMessage',
    ).length;
    expect(queueListenerRegistrationCount()).toBe(1);

    // The parent queue/session projection handles the first state event before
    // SessionControls and supplies a new SessionInfo object. This used to
    // unsubscribe/re-subscribe the queue listener, creating a gap in which the
    // next frames in the same daemon burst could be missed.
    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_burst',
          project: 'my-project',
          role: 'w1',
          agentType: 'codex-sdk',
          state: 'idle',
          transportPendingMessageEntries: [queuedEntry],
          transportPendingMessageVersion: 7,
        })}
        subSessionId="burst"
        quickData={makeQuickData() as any}
      />,
    );
    expect(queueListenerRegistrationCount()).toBe(1);

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'sub-burst-empty-v8',
          sessionId: 'deck_sub_burst',
          type: 'session.state',
          ts: Date.now(),
          seq: 822,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'idle',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 8,
            pendingMessageEntries: [],
          },
        },
      });
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'sub-burst-user-message',
          sessionId: 'deck_sub_burst',
          type: 'user.message',
          ts: Date.now() + 1,
          seq: 827,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            text: 'sub burst queued',
            commandId: 'sub-burst-1',
            clientMessageId: 'sub-burst-1',
          },
        },
      });
    });

    expect(screen.queryByText('sub burst queued')).toBeNull();
    expect(queueListenerRegistrationCount()).toBe(1);
  });

  it('applies session_list empty queue snapshots without waiting for parent props to refresh', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [{ clientMessageId: 'stale-list-1', text: 'stale list queued' }],
          transportPendingMessageVersion: 7,
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('stale list queued')).toBeDefined();

    act(() => {
      ws.emit({
        type: 'session_list',
        sessions: [{
          name: 'qwen-session',
          project: 'my-project',
          role: 'brain',
          agentType: 'qwen',
          state: 'running',
          runtimeType: 'transport',
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          pendingMessageVersion: 8,
          transportPendingMessageVersion: 8,
          pendingMessageEntries: [],
          transportPendingMessageEntries: [],
        }],
      });
    });

    expect(screen.queryByText('stale list queued')).toBeNull();
  });

  it('applies subsession.sync empty queue snapshots without waiting for a window refresh', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          project: 'my-project',
          role: 'w1',
          state: 'running',
          transportPendingMessageEntries: [{ clientMessageId: 'stale-sub-sync-1', text: 'stale sub sync queued' }],
          transportPendingMessageVersion: 9,
        })}
        subSessionId="worker"
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('stale sub sync queued')).toBeDefined();

    act(() => {
      ws.emit({
        type: 'subsession.sync',
        id: 'worker',
        sessionName: 'deck_sub_worker',
        state: 'running',
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 10,
        transportPendingMessageVersion: 10,
        pendingMessageEntries: [],
        transportPendingMessageEntries: [],
      });
    });

    expect(screen.queryByText('stale sub sync queued')).toBeNull();
  });

  it('clears a local queued entry when reconnect snapshot advances to an empty queue', () => {
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: [],
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 0,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'sent while browser was offline';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(screen.getByText('sent while browser was offline')).toBeDefined();

    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: [],
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 2,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.queryByText('sent while browser was offline')).toBeNull();
  });

  it('keeps a new local queue entry when the empty daemon baseline has not advanced', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: [],
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 7,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'new send after empty baseline';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(screen.getByText('new send after empty baseline')).toBeDefined();
  });

  it('clears a local queued entry when an empty daemon baseline advances after the send', async () => {
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: [],
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 7,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'fast drained local send';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(screen.getByText('fast drained local send')).toBeDefined();

    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: [],
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 8,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    await waitFor(() => expect(screen.queryByText('fast drained local send')).toBeNull());
  });

  it('does not clear an optimistic queue entry by text when the authoritative user.message lacks ids', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'queued text fallback';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(screen.getByText('queued text fallback')).toBeDefined();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'user-message-no-id',
          sessionId: 'qwen-session',
          type: 'user.message',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: { text: 'queued   text fallback' },
        },
      });
    });

    expect(screen.getByText('queued text fallback')).toBeDefined();
  });

  it('marks a local queued send failed instead of removing it when command.failed arrives', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'failed but visible';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    const sent = gatherSendCalls(ws)[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'command.failed',
        session: 'qwen-session',
        commandId: sent.commandId,
        reason: 'daemon_offline',
        retryable: true,
      });
    });

    expect(screen.getByText('failed but visible')).toBeDefined();
    expect(screen.getByLabelText('sendFailedLabel')).toBeDefined();
    expect(screen.getByRole('button', { name: 'retrySend' })).toBeDefined();
  });

  it('lets an authoritative daemon queue snapshot replace optimistic queue entries', () => {
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'local only';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    const sent = gatherSendCalls(ws)[0] as { commandId: string };
    expect(screen.getByText('local only')).toBeDefined();

    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessages: ['daemon queued'],
          transportPendingMessageEntries: [{ clientMessageId: sent.commandId, text: 'daemon queued' }],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByText('daemon queued')).toBeDefined();
    expect(screen.queryByText('local only')).toBeNull();
  });

  it('does not queue transport slash commands while running', () => {
    const ws = makeWs();
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '/clear';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expectSendPayload(ws, {
      sessionName: 'qwen-session',
      text: '/clear',
    });
    expect(onSend).toHaveBeenCalledWith('qwen-session', '/clear', expect.objectContaining({
      commandId: expect.any(String),
    }));
    expect(screen.queryByRole('button', { name: '1 queued' })).toBeNull();
  });

  it('sends /compact without creating an optimistic user bubble', () => {
    const ws = makeWs();
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'idle',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '/compact';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expectSendPayload(ws, {
      sessionName: 'qwen-session',
      text: '/compact',
    });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('qwen oauth model dropdown only shows coder-model even if stale model list exists', () => {
    render(<SessionControls
      ws={makeWs() as any}
      activeSession={makeSession({
        agentType: 'qwen',
        qwenAuthType: 'qwen-oauth',
        qwenModel: 'coder-model',
        qwenAvailableModels: ['coder-model', 'qwen3-coder-plus', 'qwen3-max-2026-01-23'],
      })}
      quickData={makeQuickData() as any}
    />);
    fireEvent.click(screen.getByRole('button', { name: /qwen_tier_free/i }));
    expect(screen.getByText(/coder-model/)).toBeDefined();
    expect(screen.queryByText(/qwen3-coder-plus/)).toBeNull();
    expect(screen.queryByText(/qwen3-max-2026-01-23/)).toBeNull();
  });

  it('discovers and switches models within an active CC SDK preset session', async () => {
    localStorage.setItem('imcodes-model', 'opus[1M]');
    const ws = makeWs();

    render(<SessionControls
      ws={ws as any}
      activeSession={makeSession({
        name: 'deck_sub_minimax',
        agentType: 'claude-code-sdk',
        runtimeType: 'transport',
        ccPreset: 'minimax',
        requestedModel: 'MiniMax-M3',
        activeModel: 'MiniMax-M3',
        modelDisplay: 'MiniMax-M3',
      })}
      quickData={makeQuickData() as any}
    />);

    const request = await waitFor(() => {
      const found = ws.send.mock.calls
        .map((call) => call[0])
        .find((message) => (
          message?.type === 'transport.list_models'
          && message?.agentType === 'claude-code-sdk'
          && message?.ccPreset === 'minimax'
        ));
      expect(found).toBeDefined();
      return found;
    });
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'claude-code-sdk',
      ccPreset: 'minimax',
      requestId: request.requestId,
      models: [{ id: 'MiniMax-M3' }, { id: 'MiniMax-M2.7' }],
      defaultModel: 'MiniMax-M3',
    }));
    fireEvent.click(screen.getByRole('button', { name: /^MiniMax-M3$/i }));
    expect(screen.getByRole('button', { name: /^● MiniMax-M3$/i })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: /^○ MiniMax-M2.7$/i }));
    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'deck_sub_minimax',
      text: '/model MiniMax-M2.7',
    }));
    expect(screen.queryByRole('button', { name: /opus/i })).toBeNull();
  });

  it('uses the claude-code-sdk active model when sub-session preset metadata is absent', () => {
    localStorage.setItem('imcodes-model', 'opus[1M]');

    render(<SessionControls
      ws={makeWs() as any}
      activeSession={makeSession({
        name: 'deck_sub_minimax',
        agentType: 'claude-code-sdk',
        runtimeType: 'transport',
        requestedModel: 'MiniMax-M3',
        activeModel: 'MiniMax-M3',
        modelDisplay: 'MiniMax-M3',
      })}
      quickData={makeQuickData() as any}
    />);

    fireEvent.click(screen.getByRole('button', { name: /^MiniMax-M3$/i }));
    expect(screen.getByRole('button', { name: /^● MiniMax-M3$/i })).toBeDefined();
    expect(screen.queryByRole('button', { name: /opus/i })).toBeNull();
  });

  it('shows level control for qwen and sends /thinking', () => {
    const ws = makeWs();
    render(<SessionControls
      ws={ws as any}
      activeSession={makeSession({
        name: 'qwen-session',
        agentType: 'qwen',
        runtimeType: 'transport',
        effort: 'medium',
      })}
      quickData={makeQuickData() as any}
    />);

    fireEvent.click(screen.getByRole('button', { name: /^medium$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^○ high$/i }));
    expectSendPayload(ws, {
      sessionName: 'qwen-session',
      text: '/thinking high',
    });
  });

  it('forces qwen compatible API sessions to high thinking mode', () => {
    render(<SessionControls
      ws={makeWs() as any}
      activeSession={makeSession({
        name: 'qwen-compatible-session',
        agentType: 'qwen',
        runtimeType: 'transport',
        effort: 'high',
        ccPreset: 'MiniMax',
        qwenAuthType: 'api-key',
      })}
      quickData={makeQuickData() as any}
    />);

    expect(screen.getByRole('button', { name: /^high$/i })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: /^high$/i }));
    expect(screen.queryByRole('button', { name: /^○ off$/i })).toBeNull();
  });


  it('shows queued transport messages at the bottom', () => {
    const runningSession = makeSession({
      name: 'qwen-session',
      agentType: 'qwen',
      runtimeType: 'transport',
      state: 'running',
      transportPendingMessages: ['queued send', 'second queued send'],
      transportPendingMessageEntries: [
        { clientMessageId: 'msg-1', text: 'queued send' },
        { clientMessageId: 'msg-2', text: 'second queued send' },
      ],
    });
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={runningSession}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('transport_send_queued')).toBeDefined();
    expect(screen.getByText('queued send')).toBeDefined();
    expect(screen.getByText('second queued send')).toBeDefined();
  });

  it('can hide queued transport messages into a compact count pill', () => {
    const runningSession = makeSession({
      name: 'qwen-session',
      agentType: 'qwen',
      runtimeType: 'transport',
      state: 'running',
      transportPendingMessages: ['queued send', 'second queued send'],
      transportPendingMessageEntries: [
        { clientMessageId: 'msg-1', text: 'queued send' },
        { clientMessageId: 'msg-2', text: 'second queued send' },
      ],
    });
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={runningSession}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByText('queued send')).toBeDefined();
    expect(screen.getByText('second queued send')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'hide' }));

    expect(screen.getByRole('button', { name: '2 queued' })).toBeDefined();
    expect(screen.queryByText('queued send')).toBeNull();
    expect(screen.queryByText('second queued send')).toBeNull();
    expect(screen.queryByText('2 queued · showing latest only')).toBeNull();
  });

  it('appends one queued message into the active turn without cancelling it', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'msg-1', text: 'append this' },
            { clientMessageId: 'msg-2', text: 'leave this queued' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const append = screen.getAllByRole('button', { name: 'transport_queue_append' })[0];
    expect(append.parentElement?.firstElementChild).toBe(append);
    fireEvent.click(append);

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.append_queued_messages',
      sessionName: 'qwen-session',
      clientMessageIds: ['msg-1'],
      commandId: expect.any(String),
    }));
    expect(ws.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'session.cancel' }));
    expect(screen.queryByText('append this')).toBeNull();
    expect(screen.getByText('leave this queued')).toBeDefined();
  });

  it('puts Append all at the far left and appends every queued message', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'msg-1', text: 'first append' },
            { clientMessageId: 'msg-2', text: 'second append' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const appendAll = screen.getByRole('button', { name: 'transport_queue_append_all' });
    const hide = screen.getByRole('button', { name: 'hide' });
    expect(appendAll.parentElement).toBe(hide.parentElement);
    expect(appendAll.parentElement?.firstElementChild).toBe(appendAll);
    fireEvent.click(appendAll);

    expect(ws.send, 'the first click only arms the inline confirmation').not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session.append_queued_messages' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append_all_confirm' }));

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.append_queued_messages',
      sessionName: 'qwen-session',
      clientMessageIds: ['msg-1', 'msg-2'],
      commandId: expect.any(String),
    }));
    expect(ws.send.mock.calls.filter(([payload]) => (
      (payload as { type?: string }).type === 'session.append_queued_messages'
    ))).toHaveLength(1);
    expect(screen.queryByText('first append')).toBeNull();
    expect(screen.queryByText('second append')).toBeNull();
  });

  it('cancels an armed Append all when its context changes', () => {
    const ws = makeWs();
    const controls = (sessionName: string, entries: SessionInfo['transportPendingMessageEntries'], subSessionId?: string) => (
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: sessionName,
          state: 'running',
          transportPendingMessageEntries: entries,
          transportPendingMessageVersion: entries?.length ?? 0,
        })}
        subSessionId={subSessionId}
        quickData={makeQuickData() as any}
      />
    );
    const view = render(controls('qwen-session', [
      { clientMessageId: 'msg-1', text: 'first append' },
      { clientMessageId: 'msg-2', text: 'second append' },
    ]));
    const arm = (): void => {
      fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append_all' }));
      expect(screen.getByRole('button', { name: 'transport_queue_append_all_confirm' })).toBeDefined();
    };
    const expectNotSent = (): void => {
      expect(ws.send).not.toHaveBeenCalledWith(expect.objectContaining({
        type: 'session.append_queued_messages',
      }));
    };

    arm();
    fireEvent.click(document.body);
    expect(screen.getByRole('button', { name: 'transport_queue_append_all' })).toBeDefined();

    arm();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('button', { name: 'transport_queue_append_all' })).toBeDefined();

    arm();
    view.rerender(controls('qwen-session', [
      { clientMessageId: 'msg-1', text: 'first append' },
      { clientMessageId: 'msg-2', text: 'second append' },
      { clientMessageId: 'msg-3', text: 'new queue content' },
    ]));
    expect(screen.getByRole('button', { name: 'transport_queue_append_all' })).toBeDefined();

    arm();
    view.rerender(controls('qwen-session', [
      { clientMessageId: 'msg-1', text: 'first append' },
      { clientMessageId: 'msg-2', text: 'second append' },
      { clientMessageId: 'msg-3', text: 'new queue content' },
    ], 'sub-2'));
    expect(screen.getByRole('button', { name: 'transport_queue_append_all' })).toBeDefined();

    arm();
    view.rerender(controls('other-session', [
      { clientMessageId: 'msg-1', text: 'first append' },
    ], 'sub-2'));
    expect(screen.getByRole('button', { name: 'transport_queue_append_all' })).toBeDefined();
    expectNotSent();
  });

  it('cancels an armed Append all when the server changes under it', () => {
    // serverId is part of the confirmation scope but was the one context change
    // the cancel test never varied. Confirming into a different server would
    // append this queue on a machine the user never looked at.
    const ws = makeWs();
    const controls = (serverId: string) => (
      <SessionControls
        ws={ws as any}
        serverId={serverId}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          state: 'running',
          transportPendingMessageEntries: [{ clientMessageId: 'msg-1', text: 'first append' }],
          transportPendingMessageVersion: 1,
        })}
        quickData={makeQuickData() as any}
      />
    );
    const view = render(controls('server-a'));

    fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append_all' }));
    expect(screen.getByRole('button', { name: 'transport_queue_append_all_confirm' })).toBeDefined();

    view.rerender(controls('server-b'));
    expect(screen.getByRole('button', { name: 'transport_queue_append_all' })).toBeDefined();
    expect(ws.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.append_queued_messages',
    }));
  });

  it('does not claim Stop append admission from a websocket send alone', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({
      name: 'qwen-session', agentType: 'qwen', runtimeType: 'transport', state: 'running',
      transportPendingMessageEntries: [{ clientMessageId: 'stop-pending', text: '待发送消息' }],
    })} quickData={makeQuickData() as any} />);
    fireEvent.click(screen.getByRole('button', { name: /^stop$/i }));
    expect(screen.queryByText('Queued messages appended; the session is still running.')).toBeNull();
  });

  it.each([
    ['accepted', 'stopped_and_dispatched', 'stop_queue_stopped'],
    ['accepted', undefined, 'stop_queue_unconfirmed'],
    ['error', undefined, 'stop_queue_unconfirmed'],
  ])('Stop uses matching actual outcome, retaining ids across old/rejected/out-of-order receipts (%s/%s)', async (status, outcome, label) => {
    const ws = makeWs();
    const session = makeSession({ name: 'qwen-session', agentType: 'qwen', runtimeType: 'transport', state: 'running',
      transportPendingMessageEntries: [{ clientMessageId: 'stop-receipt-B', text: 'retain original' }] });
    const view = render(<SessionControls ws={ws as any} activeSession={session} quickData={makeQuickData() as any} />);
    fireEvent.click(screen.getByRole('button', { name: /^stop$/i }));
    const request = gatherCancelCalls(ws)[0];
    expect(request.stopAndSendPendingMessageIds).toEqual(['stop-receipt-B']);
    view.rerender(<SessionControls ws={ws as any} activeSession={{ ...session, transportPendingMessageEntries: [
      ...session.transportPendingMessageEntries!, { clientMessageId: 'new-arrival', text: 'new during Stop' },
    ] }} quickData={makeQuickData() as any} />);
    fireEvent.click(screen.getByRole('button', { name: /^stop$/i }));
    expect(gatherCancelCalls(ws)).toHaveLength(1);
    await act(async () => ws.emit({ type: 'command.ack', session: 'other-target', commandId: request.commandId, status: 'accepted', stopQueueOutcome: 'appended' }));
    await act(async () => ws.emit({ type: 'command.ack', session: 'qwen-session', commandId: 'foreign-command', status: 'accepted', stopQueueOutcome: 'appended' }));
    expect(screen.queryByText('Queued messages appended; the session is still running.')).toBeNull();
    await act(async () => ws.emit({ type: 'command.ack', session: 'qwen-session', commandId: request.commandId, status, stopQueueOutcome: outcome }));
    expect(screen.getByText(label)).toBeDefined();
    expect(screen.getByText('retain original')).toBeDefined();
    expect(screen.getByText('new during Stop')).toBeDefined();
    expect(gatherSendCalls(ws)).toEqual([]);
    await act(async () => ws.emit({ type: 'command.ack', session: 'qwen-session', commandId: request.commandId, status: 'accepted', stopQueueOutcome: 'appended' }));
    expect(screen.queryByText('Queued messages appended; the session is still running.')).toBeNull();
  });

  it('a partial command rejection reconciles only its survivor without restoring accepted neighbours or claiming all appended', async () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeTransportSession({
      name: 'qwen-session', agentType: 'qwen', state: 'running',
      transportPendingMessageEntries: [
        { clientMessageId: 'mixed-before', text: 'accepted before' },
        { clientMessageId: 'mixed-command', text: 'command 原文' },
        { clientMessageId: 'mixed-after', text: 'accepted after' },
      ], transportPendingMessageVersion: 7,
      queueEpoch: 'queue-epoch-1', queueAuthorityId: 'queue-authority-1',
    })} quickData={makeQuickData() as any} />);
    confirmAppendAll();
    const request = ws.send.mock.calls.find(([frame]) => frame?.type === TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES)?.[0] as { commandId: string };
    await act(async () => ws.emit({
      type: 'command.ack', session: 'qwen-session', commandId: request.commandId, status: 'error',
      error: 'This provider cannot append to the active turn',
      queueEpoch: 'queue-epoch-1', queueAuthorityId: 'queue-authority-1', pendingMessageVersion: 10,
      queueReconcilesCommandId: request.commandId,
      pendingMessageEntries: [{ clientMessageId: 'mixed-command', text: 'command 原文', appendFallbackReason: 'unsupported' }],
      failedMessageEntries: [],
    }));
    await waitFor(() => expect(screen.queryByText('accepted before')).toBeNull());
    expect(screen.queryByText('accepted after')).toBeNull();
    expect(screen.getByText('command 原文')).toBeDefined();
    expect(screen.getAllByText('transport_append_fallback').length).toBeGreaterThan(0);
    expect(screen.queryByText('Queued messages appended; the session is still running.')).toBeNull();
  });

  it.each([
    [{ deliveryMode: 'append' }, 'transport_append_pending'],
    [{ deliveryMode: 'append', appendFallbackReason: 'unsupported' }, 'transport_append_fallback'],
    [{ deliveryMode: 'queue' }, 'transport_send_queued'],
  ])('queue card distinguishes pending native admission from true idle fallback (%j)', (policy, label) => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession({
      name: 'qwen-session', agentType: 'qwen', runtimeType: 'transport', state: 'running',
      transportPendingMessageEntries: [{ clientMessageId: 'policy-row', text: 'normal pending', ...policy }],
    })} quickData={makeQuickData() as any} />);
    expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    expect(screen.queryByText('Queued messages appended; the session is still running.')).toBeNull();
  });

  it('uses priority Stop selection and reports native append only after actual admission', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'msg-1', text: 'append before stopping' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const stop = screen.getByRole('button', { name: /^stop$/i });
    expect(within(stop).getByText('1').classList.contains('shortcut-btn-stop-queue-count')).toBe(true);
    fireEvent.pointerDown(stop);
    fireEvent.click(stop, { detail: 1 });

    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('cancel', expect.objectContaining({
      sessionName: 'qwen-session',
      stopAndSendPendingMessageIds: ['msg-1'],
      commandId: expect.any(String),
    }));
    expect(gatherCancelCalls(ws)).toHaveLength(1);
    expect(ws.sendSessionCommandUrgent.mock.calls.filter(([kind]) => kind === 'cancel')).toHaveLength(1);
    expect(screen.queryByText('Queued messages appended; the session is still running.')).toBeNull();
    const request = gatherCancelCalls(ws)[0];
    await act(async () => ws.emit({ type: 'command.ack', session: 'qwen-session', commandId: request.commandId, status: 'accepted', stopQueueOutcome: 'appended' }));
    const notice = screen.getByText('Queued messages appended; the session is still running.').closest('[role="status"]')!;
    expect(notice.textContent).toContain('Queued messages appended; the session is still running.');
    expect(notice.classList.contains('queue-append-success-toast')).toBe(true);
  });

  it('does not duplicate the priority Stop selection after a delayed click', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({
            name: 'qwen-session',
            agentType: 'qwen',
            runtimeType: 'transport',
            state: 'running',
            transportPendingMessageEntries: [
              { clientMessageId: 'msg-delayed-click', text: 'append despite delayed click' },
            ],
          })}
          quickData={makeQuickData() as any}
        />,
      );

      const stop = screen.getByRole('button', { name: /^stop$/i });
      fireEvent.pointerDown(stop);
      expect(screen.getByText('append despite delayed click')).toBeDefined();

      // Simulate streaming/main-thread jank beyond the old 600 ms guard.
      now.mockReturnValue(1_701);
      fireEvent.click(stop, { detail: 1 });

      expect(ws.sendSessionCommandUrgent.mock.calls.filter(([kind]) => kind === 'cancel')).toHaveLength(1);
      expect(gatherCancelCalls(ws)).toHaveLength(1);
    } finally {
      now.mockRestore();
    }
  });

  it('offers immediate append for a locally queued message before daemon synchronization', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'append before daemon echo';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    const send = gatherSendCalls(ws).at(-1);
    expect(send?.commandId).toEqual(expect.any(String));

    const append = screen.getByRole('button', { name: 'transport_queue_append' });
    fireEvent.click(append);

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.append_queued_messages',
      sessionName: 'qwen-session',
      clientMessageIds: [send?.commandId],
    }));
    expect(gatherCancelCalls(ws)).toEqual([]);
  });

  it('projects a manually appended queue row into the timeline immediately and removes it on rejection', async () => {
    const ws = makeWs();
    const onSend = vi.fn();
    const onRemoveOptimisticMessage = vi.fn();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'manual-append-1', text: 'show me immediately' },
          ],
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
        onRemoveOptimisticMessage={onRemoveOptimisticMessage}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append' }));
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    // This callback owns the timeline projection and runs in the click turn,
    // before any daemon/provider response can arrive.
    expect(onSend).toHaveBeenCalledWith('qwen-session', 'show me immediately', {
      commandId: 'manual-append-1',
      queueAppend: true,
    });
    expect(onRemoveOptimisticMessage).not.toHaveBeenCalled();

    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          state: 'running',
          // Simulate the lagging parent/session snapshot in the screenshot.
          transportPendingMessageEntries: [
            { clientMessageId: 'manual-append-1', text: 'show me immediately' },
          ],
          transportPendingMessageVersion: 1,
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
        onRemoveOptimisticMessage={onRemoveOptimisticMessage}
      />,
    );
    expect(screen.queryByText('show me immediately')).toBeNull();

    await act(async () => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'provider rejected append',
      });
    });

    expect(onRemoveOptimisticMessage).toHaveBeenCalledWith('manual-append-1');
    expect(screen.getByText('show me immediately')).toBeDefined();
  });

  it('keeps Stop in append mode while a local queue row is still synchronizing', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'stop must append immediately';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    const send = gatherSendCalls(ws).at(-1);

    const stop = screen.getByRole('button', { name: /^stop$/i });
    expect(within(stop).getByText('1')).toBeDefined();
    fireEvent.pointerDown(stop);
    fireEvent.click(stop);

    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('cancel', expect.objectContaining({
      sessionName: 'qwen-session',
      stopAndSendPendingMessageIds: [send?.commandId],
    }));
    expect(gatherCancelCalls(ws)).toHaveLength(1);
  });

  it('keeps a failed local queue row out of Append and lets Stop remain a real cancel', () => {
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementationOnce(() => {
      throw new Error('WebSocket not connected');
    });
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'failed rows must not append';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(screen.getByRole('button', { name: 'retrySend' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'transport_queue_append' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'transport_queue_append_all' })).toBeNull();
    const stop = screen.getByRole('button', { name: /^stop$/i });
    expect(stop.querySelector('.shortcut-btn-stop-queue-count')).toBeNull();

    fireEvent.click(stop);
    expectUrgentCancelPayload(ws, { sessionName: 'qwen-session' });
    expect(ws.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.append_queued_messages',
    }));
  });

  it('uses Stop to cancel when there are no appendable queued messages', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageEntries: [],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const stop = screen.getByRole('button', { name: /^stop$/i });
    expect(stop.querySelector('.shortcut-btn-stop-queue-count')).toBeNull();
    fireEvent.click(stop);

    expectUrgentCancelPayload(ws, { sessionName: 'qwen-session' });
    expect(ws.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.append_queued_messages',
    }));
  });

  it('restores queued messages in their original order when an active-turn append is rejected', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'msg-1', text: 'restore after rejection' },
            { clientMessageId: 'msg-2', text: 'remains queued behind it' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getAllByRole('button', { name: 'transport_queue_append' })[0]);
    const mutation = ws.send.mock.calls.at(-1)?.[0] as { commandId: string };
    expect(screen.queryByText('restore after rejection')).toBeNull();

    await act(async () => {
      // A newer authoritative snapshot can arrive while provider admission is
      // pending. It omits the reserved row and adds a newly queued message;
      // rollback must reconstruct the original prefix before that new tail.
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'append-inflight-queue-update',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'queued',
            queueEpoch: 'queue-epoch-append',
            queueAuthorityId: 'queue-authority-append',
            pendingMessageVersion: 2,
            pendingMessageEntries: [
              { clientMessageId: 'msg-2', text: 'remains queued behind it', status: 'queued' },
              { clientMessageId: 'msg-3', text: 'arrived during append', status: 'queued' },
            ],
          },
        },
      });
    });
    expect([...document.querySelectorAll('.controls-queued-item-text')].map((node) => node.textContent)).toEqual([
      'remains queued behind it',
      'arrived during append',
    ]);

    await act(async () => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: mutation.commandId,
        status: 'error',
        error: 'provider does not support append',
      });
    });

    expect(screen.getByText('restore after rejection')).toBeDefined();
    expect([...document.querySelectorAll('.controls-queued-item-text')].map((node) => node.textContent)).toEqual([
      'restore after rejection',
      'remains queued behind it',
      'arrived during append',
    ]);
    expect(screen.getByText('provider does not support append')).toBeDefined();
  });

  it('remembers queued transport message visibility per session and defaults to visible', () => {
    const runningSession = makeSession({
      name: 'qwen-session',
      agentType: 'qwen',
      runtimeType: 'transport',
      state: 'running',
      transportPendingMessages: ['queued send', 'second queued send'],
      transportPendingMessageEntries: [
        { clientMessageId: 'msg-1', text: 'queued send' },
        { clientMessageId: 'msg-2', text: 'second queued send' },
      ],
    });
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={runningSession}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByText('queued send')).toBeDefined();
    expect(screen.getByText('second queued send')).toBeDefined();
    expect(screen.queryByText('2 queued · showing latest only')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'hide' }));
    expect(screen.getByRole('button', { name: '2 queued' })).toBeDefined();
    cleanup();

    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={runningSession}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByRole('button', { name: '2 queued' })).toBeDefined();
    expect(screen.queryByText('queued send')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /2 queued/i }));
    expect(screen.getByText('queued send')).toBeDefined();
    expect(screen.getByText('second queued send')).toBeDefined();
  });

  it('edits a queued transport message through the queue controls', () => {
    const ws = makeWs();
    const runningSession = makeSession({
      name: 'qwen-session',
      agentType: 'qwen',
      runtimeType: 'transport',
      state: 'running',
      transportPendingMessages: ['queued send'],
      transportPendingMessageEntries: [
        { clientMessageId: 'msg-1', text: 'queued send' },
      ],
    });
    render(
      <SessionControls
        ws={ws as any}
        activeSession={runningSession}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /edit/i }));
    const input = screen.getByRole('textbox') as HTMLDivElement;
    expect(input.textContent).toBe('queued send');

    input.textContent = 'edited queued send';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.edit_queued_message',
      sessionName: 'qwen-session',
      clientMessageId: 'msg-1',
      text: 'edited queued send',
      commandId: expect.any(String),
    }));
    expect(screen.getByText('edited queued send')).toBeDefined();
    expect(screen.queryByText('queued send')).toBeNull();
  });

  it('removes a queued transport message through the queue controls', () => {
    const ws = makeWs();
    const runningSession = makeSession({
      name: 'qwen-session',
      agentType: 'qwen',
      runtimeType: 'transport',
      state: 'running',
      transportPendingMessages: ['queued send'],
      transportPendingMessageEntries: [
        { clientMessageId: 'msg-1', text: 'queued send' },
      ],
    });
    render(
      <SessionControls
        ws={ws as any}
        activeSession={runningSession}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /delete/i }));

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.undo_queued_message',
      sessionName: 'qwen-session',
      clientMessageId: 'msg-1',
      commandId: expect.any(String),
    }));
    expect(screen.queryByText('queued send')).toBeNull();
  });

  it('keeps a queued row visible when no authoritative delete command can be sent', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'msg-not-deleted', text: 'still authoritative' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );
    ws.send.mockClear();
    ws.send.mockImplementation(() => { throw new Error('socket rotated'); });

    fireEvent.click(screen.getByRole('button', { name: /delete/i }));

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.undo_queued_message',
      clientMessageId: 'msg-not-deleted',
    }));
    expect(screen.getByText('still authoritative')).toBeDefined();
  });

  it('renders the daemon authoritative failed state after bounded recovery is exhausted', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'idle',
          transportPendingMessageEntries: [],
          failedMessageEntries: [
            { clientMessageId: 'msg-exhausted', text: 'could not deliver after restart' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByText('could not deliver after restart')).toBeDefined();
    expect(screen.getByLabelText('sendFailedLabel')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: /retrySend/i }));
    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
      text: 'could not deliver after restart',
      commandId: expect.any(String),
    }));
    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.undo_queued_message',
      clientMessageId: 'msg-exhausted',
      commandId: expect.any(String),
    }));
    expect(screen.queryByLabelText('sendFailedLabel')).toBeNull();
  });

  it('keeps a failed row non-appendable when a later authoritative snapshot replaces an optimistic overlay', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 1,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          failedMessageEntries: [
            { clientMessageId: 'failed-authoritative', text: 'old failed text' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'new optimistic send';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'authoritative-failed-refresh',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 2,
            pendingMessageEntries: [
              { clientMessageId: 'authoritative-pending', text: 'still pending' },
            ],
            failedMessageEntries: [
              { clientMessageId: 'failed-authoritative', text: 'new failed text' },
            ],
          },
        },
      });
    });

    await waitFor(() => expect(screen.getByText('new failed text')).toBeDefined());
    const failedRow = screen.getByText('new failed text').closest('.controls-queued-item');
    expect(failedRow).toBeTruthy();
    expect(within(failedRow as HTMLElement).getByLabelText('sendFailedLabel')).toBeDefined();
    expect(within(failedRow as HTMLElement).getByRole('button', { name: 'retrySend' })).toBeDefined();
    expect(within(failedRow as HTMLElement).queryByRole('button', { name: 'transport_queue_append' })).toBeNull();
    expect(within(failedRow as HTMLElement).queryByRole('button', { name: /edit/i })).toBeNull();
  });

  it('lets an authoritative realtime snapshot clear failed rows from stale session props', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 3,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          failedMessageEntries: [
            { clientMessageId: 'stale-failed', text: 'stale failed card' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.getByText('stale failed card')).toBeDefined();

    act(() => {
      ws.emit({
        type: 'session_list',
        sessions: [{
          name: 'qwen-session',
          project: 'my-project',
          role: 'brain',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          pendingMessageVersion: 4,
          transportPendingMessageVersion: 4,
          pendingMessageEntries: [],
          transportPendingMessageEntries: [],
          failedMessageEntries: [],
        }],
      });
    });

    await waitFor(() => expect(screen.queryByText('stale failed card')).toBeNull());
    expect(document.querySelector('.controls-queued-hint')).toBeFalsy();
  });

  it('keeps a failed-row delete hidden until an authoritative snapshot removes that id', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [],
          transportPendingMessageVersion: 5,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          failedMessageEntries: [
            { clientMessageId: 'failed-being-deleted', text: 'failed delete stays hidden' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /delete/i }));
    expect(screen.queryByText('failed delete stays hidden')).toBeNull();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'authoritative-failed-still-present',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 3,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 6,
            pendingMessageEntries: [],
            failedMessageEntries: [
              { clientMessageId: 'failed-being-deleted', text: 'failed delete stays hidden' },
            ],
          },
        },
      });
    });

    await waitFor(() => expect(screen.queryByText('failed delete stays hidden')).toBeNull());
  });

  it('shows Send failed in the queue header instead of waiting to append when all queued entries are failed', () => {
    const ws = makeWs();
    const { container } = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [],
          pendingMessageEntries: [],
          transportPendingMessageVersion: 8,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          failedMessageEntries: [
            {
              clientMessageId: 'task-pair-nudge:tsk_8697b50d26:nudge:1',
              text: 'expired append nudge',
              status: 'failed',
              failureReason: 'expired',
              deliveryMode: 'append',
            },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const header = container.querySelector('.controls-queued-header');
    expect(header).toBeTruthy();
    expect(header?.textContent).toContain('sendFailedLabel');
    expect(header?.textContent).not.toContain('transport_append_pending');
  });

  it('reflects active queued append delivery in the queue header when failed and queued entries coexist', () => {
    const ws = makeWs();
    const { container } = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            {
              clientMessageId: 'queued-append-1',
              text: 'active append message',
              status: 'queued',
              deliveryMode: 'append',
            },
          ],
          transportPendingMessageVersion: 9,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          failedMessageEntries: [
            {
              clientMessageId: 'failed-append-1',
              text: 'expired append nudge',
              status: 'failed',
              failureReason: 'expired',
              deliveryMode: 'append',
            },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const header = container.querySelector('.controls-queued-header');
    expect(header).toBeTruthy();
    expect(header?.textContent).toContain('transport_append_pending');
    expect(header?.textContent).not.toContain('sendFailedLabel');
  });

  it('does not resurrect an absent card when not-found follows its authoritative queue snapshot', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'stale-append-id', text: 'stale append card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append' }));
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };
    expect(append.commandId).toBeTruthy();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'authoritative-after-not-found',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 3,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 8,
            pendingMessageEntries: [],
            failedMessageEntries: [],
            queueReconcilesCommandId: append.commandId,
          },
        },
      });
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
      });
    });

    await waitFor(() => expect(screen.queryByText('stale append card')).toBeNull());
    expect(document.querySelector('.controls-queued-hint')).toBeFalsy();
  });

  it('does not resurrect an absent card when ONLY the not-found ack arrives', async () => {
    // The field shape: the queue text was not in transport-queue.sqlite and the
    // daemon reported totalPendingCount=0, yet the card was still on screen and
    // clicking append answered "Queued message not found" and put the ghost
    // back. The authoritative snapshot travelled on a best-effort timeline
    // frame; only the ack is reliable/replayable. Drop the timeline frame and
    // the reconciliation signal is gone, so rollback restores the ghost.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'ghost-append-id', text: 'ghost append card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append' }));
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };
    expect(append.commandId).toBeTruthy();

    act(() => {
      // No timeline.event at all. The ack alone carries the authority.
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 8,
        pendingMessageEntries: [],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
      });
    });

    await waitFor(() => expect(screen.queryByText('ghost append card')).toBeNull());
    expect(document.querySelector('.controls-queued-hint')).toBeFalsy();
  });

  it('keeps the real survivor when ONLY the not-found ack arrives for a partly missing append', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'ghost-id', text: 'ghost card' },
            { clientMessageId: 'survivor-id', text: 'survivor card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    confirmAppendAll();
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 8,
        pendingMessageEntries: [
          {
            clientMessageId: 'survivor-id',
            text: 'survivor card',
            status: 'queued',
            placement: 'normal',
            ordinal: 0,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
      });
    });

    await waitFor(() => expect(screen.queryByText('ghost card')).toBeNull());
    expect(screen.queryByText('survivor card')).not.toBeNull();
  });

  it('does not restore a pre-click ghost when newer authority landed before a delayed not-found ack', async () => {
    // P1. Click at v7, so the rollback holds a pre-click queue that still lists
    // the ghost. A newer authoritative v9 snapshot then lands WITHOUT
    // queueReconcilesCommandId -- an ordinary broadcast, correct and accepted.
    // The not-found ack finally arrives carrying v8: its snapshot is rightly
    // rejected as stale, which means it is not treated as reconciliation, and
    // the error rollback then restored the v7 ghost on top of v9 -- stamping it
    // with v9's version so it looked authoritative. Authority that moved on
    // after the click supersedes the rollback.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'ghost-id', text: 'ghost card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append' }));
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'newer-authority-v9-empty',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 9,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 9,
            pendingMessageEntries: [],
            failedMessageEntries: [],
          },
        },
      });
    });

    act(() => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 8,
        pendingMessageEntries: [],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
      });
    });

    await waitFor(() => expect(screen.queryByText('ghost card')).toBeNull());
    expect(document.querySelector('.controls-queued-hint')).toBeFalsy();
  });

  it('keeps the newer authority survivor exactly once when a delayed not-found ack is stale', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'ghost-id', text: 'ghost card' },
            { clientMessageId: 'survivor-id', text: 'survivor card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    confirmAppendAll();
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'newer-authority-v9-survivor',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 9,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 9,
            pendingMessageEntries: [
              {
                clientMessageId: 'survivor-id',
                text: 'survivor card',
                status: 'queued',
                placement: 'normal',
                ordinal: 0,
                createdAt: 1,
                updatedAt: 1,
              },
            ],
            failedMessageEntries: [],
          },
        },
      });
    });

    act(() => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 8,
        pendingMessageEntries: [],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
      });
    });

    await waitFor(() => expect(screen.queryByText('ghost card')).toBeNull());
    expect(screen.getAllByText('survivor card')).toHaveLength(1);
  });

  it.each(['subsession.created', 'subsession.created.batch'] as const)(
    'supersedes append rollback when empty queue authority arrives via %s and parent rerenders',
    async (carrier) => {
      const ws = makeWs();
      const view = render(
        <SessionControls
          ws={ws as any}
          activeSession={makeTransportSession({
            name: 'deck_sub_qwen',
            agentType: 'qwen',
            state: 'running',
            transportPendingMessageEntries: [
              { clientMessageId: 'ghost-id', text: 'ghost card' },
            ],
            transportPendingMessageVersion: 7,
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
          })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append' }));
      const append = ws.send.mock.calls.find(([payload]) => (
        payload?.type === 'session.append_queued_messages'
      ))?.[0] as { commandId: string };

      act(() => {
        const targetItem = {
          type: 'subsession.created',
          id: 'qwen',
          sessionName: 'deck_sub_qwen',
          sessionType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          pendingMessageVersion: 9,
          pendingMessageEntries: [],
          failedMessageEntries: [],
        };
        const unrelatedItem = {
          ...targetItem,
          id: 'other',
          sessionName: 'deck_sub_other',
          pendingMessageEntries: [
            { clientMessageId: 'other-id', text: 'unrelated card' },
          ],
        };
        ws.emit(
          carrier === 'subsession.created'
            ? targetItem
            : { type: carrier, items: [unrelatedItem, targetItem] },
        );
      });

      view.rerender(
        <SessionControls
          ws={ws as any}
          activeSession={makeTransportSession({
            name: 'deck_sub_qwen',
            agentType: 'qwen',
            state: 'running',
            transportPendingMessageEntries: [],
            transportPendingMessageVersion: 9,
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
          })}
          quickData={makeQuickData() as any}
        />,
      );

      act(() => {
        ws.emit({
          type: 'command.ack',
          session: 'deck_sub_qwen',
          commandId: append.commandId,
          status: 'error',
          error: 'Queued message not found',
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          pendingMessageVersion: 8,
          pendingMessageEntries: [],
          failedMessageEntries: [],
          queueReconcilesCommandId: append.commandId,
        });
      });

      await waitFor(() => expect(screen.queryByText('ghost card')).toBeNull());
      expect(screen.queryByText('unrelated card')).toBeNull();
    },
  );

  it.each(['subsession.created', 'subsession.created.batch'] as const)(
    'preserves surviving entries without resurrecting removed ghost across %s',
    async (carrier) => {
      const ws = makeWs();
      const view = render(
        <SessionControls
          ws={ws as any}
          activeSession={makeTransportSession({
            name: 'deck_sub_qwen',
            agentType: 'qwen',
            state: 'running',
            transportPendingMessageEntries: [
              { clientMessageId: 'ghost-id', text: 'ghost card' },
              { clientMessageId: 'survivor-id', text: 'survivor card' },
            ],
            transportPendingMessageVersion: 7,
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
          })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.click(screen.getAllByRole('button', { name: 'transport_queue_append' })[0]);
      const append = ws.send.mock.calls.find(([payload]) => (
        payload?.type === 'session.append_queued_messages'
      ))?.[0] as { commandId: string };

      const survivorEntry = {
        clientMessageId: 'survivor-id',
        text: 'survivor card',
        createdAt: 1,
        updatedAt: 1,
      };
      act(() => {
        const targetItem = {
          type: 'subsession.created',
          id: 'qwen',
          sessionName: 'deck_sub_qwen',
          sessionType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          pendingMessageVersion: 9,
          pendingMessageEntries: [survivorEntry],
          failedMessageEntries: [],
        };
        ws.emit(
          carrier === 'subsession.created'
            ? targetItem
            : { type: carrier, items: [targetItem] },
        );
      });

      view.rerender(
        <SessionControls
          ws={ws as any}
          activeSession={makeTransportSession({
            name: 'deck_sub_qwen',
            agentType: 'qwen',
            state: 'running',
            transportPendingMessageEntries: [survivorEntry],
            transportPendingMessageVersion: 9,
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
          })}
          quickData={makeQuickData() as any}
        />,
      );

      act(() => {
        ws.emit({
          type: 'command.ack',
          session: 'deck_sub_qwen',
          commandId: append.commandId,
          status: 'error',
          error: 'Queued message not found',
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          pendingMessageVersion: 8,
          pendingMessageEntries: [],
          failedMessageEntries: [],
          queueReconcilesCommandId: append.commandId,
        });
      });

      await waitFor(() => expect(screen.queryByText('ghost card')).toBeNull());
      expect(screen.getAllByText('survivor card')).toHaveLength(1);
    },
  );

  it('ignores unrelated sessions and stale-version batch items in subsession.created.batch', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_qwen',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'active-id', text: 'active v7 card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-2',
          queueAuthorityId: 'queue-authority-2',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    act(() => {
      ws.emit({
        type: 'subsession.created.batch',
        items: [
          {
            type: 'subsession.created',
            id: 'other',
            sessionName: 'deck_sub_other',
            sessionType: 'qwen',
            runtimeType: 'transport',
            state: 'running',
            queueEpoch: 'queue-epoch-2',
            queueAuthorityId: 'queue-authority-other',
            pendingMessageVersion: 10,
            pendingMessageEntries: [{ clientMessageId: 'other-id', text: 'other session card' }],
            failedMessageEntries: [],
          },
          {
            type: 'subsession.created',
            id: 'qwen',
            sessionName: 'deck_sub_qwen',
            sessionType: 'qwen',
            runtimeType: 'transport',
            state: 'running',
            queueEpoch: 'queue-epoch-2',
            queueAuthorityId: 'queue-authority-2',
            pendingMessageVersion: 6,
            pendingMessageEntries: [],
            failedMessageEntries: [],
          },
        ],
      });
    });

    await waitFor(() => expect(screen.getByText('active v7 card')).toBeTruthy());
    expect(screen.queryByText('other session card')).toBeNull();
  });

  it('supersedes the append rollback when the newer authority arrived via session_list', async () => {
    // The audit named session_list alongside session.state as a carrier of
    // uncorrelated authority. Supersession must not depend on which frame
    // carried the snapshot, so assert the same P1 ordering through session_list.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'ghost-id', text: 'ghost card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append' }));
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'session_list',
        sessions: [{
          name: 'qwen-session',
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
          pendingMessageVersion: 9,
          pendingMessageEntries: [],
          failedMessageEntries: [],
        }],
      });
    });

    act(() => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 8,
        pendingMessageEntries: [],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
      });
    });

    await waitFor(() => expect(screen.queryByText('ghost card')).toBeNull());
  });

  it('does not restore a pre-click ghost across an accepted queue reset to a new epoch', async () => {
    // A runtime recreate resets the queue to a fresh epoch/authority. That
    // snapshot IS accepted because it declares a recognized resetReason, and a
    // not-found ack still in flight from the old epoch must not reinstate
    // anything the reset retired.
    //
    // Honest scope: this is a regression guard, NOT proof of the supersession
    // rule. It also passes on the pre-fix implementation, because the accepted
    // reset already clears the optimistic layer by itself. The two cases that
    // do discriminate are the v9 empty and v9 survivor tests above.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'ghost-id', text: 'ghost card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'transport_queue_append' }));
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'accepted-queue-reset',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 8,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-2',
            queueAuthorityId: 'queue-authority-2',
            pendingMessageVersion: 0,
            pendingMessageEntries: [],
            failedMessageEntries: [],
            resetReason: 'runtime_recreated',
          },
        },
      });
    });

    act(() => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 8,
        pendingMessageEntries: [],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
      });
    });

    await waitFor(() => expect(screen.queryByText('ghost card')).toBeNull());
  });

  it('fails closed on a stale pendingMessageVersion instead of clearing valid cards', async () => {
    // Version 6 is older than the rendered 7: a late or replayed ack must not roll the queue backwards.
    //
    // Discriminating shape: the rejected snapshot OMITS `kept-card-id`. If the
    // epoch/authority/version gate were bypassed and the snapshot applied, that
    // card would be retired by authority it has no right to exercise.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'appended-card-id', text: 'appended card' },
            { clientMessageId: 'kept-card-id', text: 'kept card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    confirmAppendAll();
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        pendingMessageEntries: [],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 6,
      });
    });

    await waitFor(() => expect(screen.queryByText('kept card')).not.toBeNull());
  });

  it('fails closed on a cross-epoch ack snapshot with no recognized reset', async () => {
    // A different epoch reusing the same authority id is unexplained history, not newer truth.
    //
    // Discriminating shape: the rejected snapshot OMITS `kept-card-id`. If the
    // epoch/authority/version gate were bypassed and the snapshot applied, that
    // card would be retired by authority it has no right to exercise.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'appended-card-id', text: 'appended card' },
            { clientMessageId: 'kept-card-id', text: 'kept card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    confirmAppendAll();
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        pendingMessageEntries: [],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
        queueEpoch: 'queue-epoch-2',
        queueAuthorityId: 'queue-authority-1',
        pendingMessageVersion: 9,
      });
    });

    await waitFor(() => expect(screen.queryByText('kept card')).not.toBeNull());
  });

  it('fails closed when the ack authority id does not match the rendered queue', async () => {
    // Same epoch, different authority means two writers for one queue, so neither may clear the other's cards.
    //
    // Discriminating shape: the rejected snapshot OMITS `kept-card-id`. If the
    // epoch/authority/version gate were bypassed and the snapshot applied, that
    // card would be retired by authority it has no right to exercise.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'appended-card-id', text: 'appended card' },
            { clientMessageId: 'kept-card-id', text: 'kept card' },
          ],
          transportPendingMessageVersion: 7,
          queueEpoch: 'queue-epoch-1',
          queueAuthorityId: 'queue-authority-1',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    confirmAppendAll();
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
        pendingMessageEntries: [],
        failedMessageEntries: [],
        queueReconcilesCommandId: append.commandId,
        queueEpoch: 'queue-epoch-1',
        queueAuthorityId: 'queue-authority-2',
        pendingMessageVersion: 9,
      });
    });

    await waitFor(() => expect(screen.queryByText('kept card')).not.toBeNull());
  });

  it('keeps only the authoritative survivor when a multi-append selection is partly missing', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'missing-selected', text: 'missing selected card' },
            { clientMessageId: 'real-selected', text: 'real selected card' },
          ],
          transportPendingMessageVersion: 11,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    confirmAppendAll();
    const append = ws.send.mock.calls.find(([payload]) => (
      payload?.type === 'session.append_queued_messages'
    ))?.[0] as { commandId: string };

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'authoritative-partial-not-found',
          sessionId: 'qwen-session',
          type: 'session.state',
          ts: Date.now(),
          seq: 4,
          epoch: 1,
          source: 'daemon',
          confidence: 'high',
          payload: {
            state: 'running',
            queueEpoch: 'queue-epoch-1',
            queueAuthorityId: 'queue-authority-1',
            pendingMessageVersion: 12,
            pendingMessageEntries: [
              { clientMessageId: 'real-selected', text: 'real selected card' },
            ],
            failedMessageEntries: [],
            queueReconcilesCommandId: append.commandId,
          },
        },
      });
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: append.commandId,
        status: 'error',
        error: 'Queued message not found',
      });
    });

    await waitFor(() => expect(screen.queryByText('missing selected card')).toBeNull());
    expect(screen.getAllByText('real selected card')).toHaveLength(1);
  });

  it('keeps mixed queue actions authoritative across refresh and late failure frames', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          queueEpoch: 'queue-epoch-current',
          queueAuthorityId: 'queue-authority-current',
          transportPendingMessageVersion: 12,
          transportPendingMessageEntries: [
            { clientMessageId: 'live-append-card', text: 'still truly appendable' },
          ],
          failedMessageEntries: [
            { clientMessageId: 'obsolete-retry-card', text: 'obsolete retry must retire' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByRole('button', { name: 'transport_queue_append' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'retrySend' })).toBeDefined();

    act(() => {
      ws.emit({
        type: 'timeline.event',
        event: {
          eventId: 'authoritative-mixed-v13', sessionId: 'qwen-session', type: 'session.state',
          ts: Date.now(), seq: 13, epoch: 1, source: 'daemon', confidence: 'high',
          payload: {
            state: 'running', queueEpoch: 'queue-epoch-current', queueAuthorityId: 'queue-authority-current',
            pendingMessageVersion: 13,
            pendingMessageEntries: [{ clientMessageId: 'live-append-card', text: 'still truly appendable' }],
            failedMessageEntries: [],
          },
        },
      });
      // A reconnect can replay an older session_list, and an outbox can deliver
      // an old error ack afterwards. Neither is queue authority over v13.
      ws.emit({
        type: 'session_list',
        sessions: [{
          name: 'qwen-session', project: 'my-project', role: 'brain', agentType: 'qwen',
          state: 'running', runtimeType: 'transport', queueEpoch: 'queue-epoch-current',
          queueAuthorityId: 'queue-authority-current', pendingMessageVersion: 12,
          transportPendingMessageVersion: 12,
          transportPendingMessageEntries: [{ clientMessageId: 'live-append-card', text: 'still truly appendable' }],
          failedMessageEntries: [{ clientMessageId: 'obsolete-retry-card', text: 'obsolete retry must retire' }],
        }],
      });
      ws.emit({
        type: 'command.ack', session: 'qwen-session', commandId: 'obsolete-retry-card',
        status: 'error', error: 'late delivery failure',
      });
    });

    await waitFor(() => expect(screen.queryByText('obsolete retry must retire')).toBeNull());
    expect(screen.queryByRole('button', { name: 'retrySend' })).toBeNull();
    expect(screen.getByText('still truly appendable')).toBeDefined();
    expect(screen.getByRole('button', { name: 'transport_queue_append' })).toBeDefined();
  });

  it('sends the backend undo when deleting a still-local optimistic queue entry', () => {
    // Regression: an optimistic entry is queued locally the instant you send it,
    // but the daemon has ALSO already enqueued it (the WS enqueue is ordered
    // before any delete). Deleting it during the window before the authoritative
    // snapshot echoes back used to remove ONLY the local copy and skip the backend
    // undo — so the message stayed queued server-side and reappeared on the next
    // snapshot. The delete must always reach the backend.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
        onSend={vi.fn()}
      />,
    );

    selectQueueDeliveryMode();
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'delete me from the backend too';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    expect(screen.getByText('delete me from the backend too')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: /delete/i }));

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.undo_queued_message',
      sessionName: 'qwen-session',
      clientMessageId: expect.any(String),
      commandId: expect.any(String),
    }));
    expect(screen.queryByText('delete me from the backend too')).toBeNull();
  });

  it('keeps a deleted item hidden while a stale multi-item queue snapshot remains', () => {
    const ws = makeWs();
    const runningSession = makeSession({
      name: 'qwen-session',
      agentType: 'qwen',
      runtimeType: 'transport',
      state: 'running',
      transportPendingMessages: ['same queued text', 'same queued text'],
      transportPendingMessageEntries: [
        { clientMessageId: 'msg-1', text: 'same queued text' },
        { clientMessageId: 'msg-2', text: 'same queued text' },
      ],
    });
    render(
      <SessionControls
        ws={ws as any}
        activeSession={runningSession}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getAllByText('same queued text')).toHaveLength(2);
    fireEvent.click(screen.getAllByRole('button', { name: /delete/i })[0]);

    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.undo_queued_message',
      sessionName: 'qwen-session',
      clientMessageId: 'msg-1',
      commandId: expect.any(String),
    }));
    // The parent session snapshot still contains both ids until the daemon's
    // deletion event arrives. The local tombstone must prevent msg-1 from being
    // merged straight back, which previously made Delete appear to do nothing.
    expect(screen.getAllByText('same queued text')).toHaveLength(1);
  });

  it('restores a tombstoned queue item when deletion is rejected', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageEntries: [
            { clientMessageId: 'msg-1', text: 'first queued text' },
            { clientMessageId: 'msg-2', text: 'second queued text' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getAllByRole('button', { name: /delete/i })[0]);
    expect(screen.queryByText('first queued text')).toBeNull();
    const mutation = ws.send.mock.calls.at(-1)?.[0] as { commandId: string };

    await act(async () => {
      ws.emit({
        type: 'command.ack',
        session: 'qwen-session',
        commandId: mutation.commandId,
        status: 'error',
        error: 'Queued message not found',
      });
    });

    expect(screen.getByText('first queued text')).toBeDefined();
    expect(screen.getByText('second queued text')).toBeDefined();
  });

  it('pressing Escape in a focused running transport input sends direct cancel', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    fireEvent.keyDown(input, { key: 'Escape' });

    // Transport sessions cancel the SDK turn directly instead of sending
    // `/stop` as chat text.
    expectUrgentCancelPayload(ws, { sessionName: 'qwen-session' });
    expect(screen.getByRole('button', { name: /^stop$/i }).classList.contains('shortcut-btn-stop-pending')).toBe(true);
    expect(gatherSendCalls(ws)).not.toContainEqual(expect.objectContaining({
      sessionName: 'qwen-session',
      text: '/stop',
    }));
    expect(ws.sendInput).not.toHaveBeenCalled();
  });

  it('uses Escape for the same priority Stop selection without optimistic admission', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession({
      name: 'qwen-session', agentType: 'qwen', runtimeType: 'transport', state: 'running',
      transportPendingMessageEntries: [{ clientMessageId: 'msg-escape-append', text: 'append from Escape' }],
    })} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    fireEvent.keyDown(input, { key: 'Escape' });
    expectUrgentCancelPayload(ws, { sessionName: 'qwen-session', stopAndSendPendingMessageIds: ['msg-escape-append'] });
    expect(gatherCancelCalls(ws)).toHaveLength(1);
    expect(screen.getByText('append from Escape')).toBeDefined();
    expect(screen.queryByText('Queued messages appended; the session is still running.')).toBeNull();
  });

  it('pressing Escape with window focus sends direct cancel for the active transport surface', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    (document.activeElement as HTMLElement | null)?.blur?.();
    fireEvent.keyDown(document, { key: 'Escape' });

    expectUrgentCancelPayload(ws, { sessionName: 'qwen-session' });
    expect(screen.getByRole('button', { name: /^stop$/i }).classList.contains('shortcut-btn-stop-pending')).toBe(true);
    expect(ws.sendInput).not.toHaveBeenCalled();
  });

  it('does not send window-level Escape cancel when the surface is not keyboard-active', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_inactive',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        subSessionId="inactive"
        keyboardActive={false}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(gatherCancelCalls(ws)).toEqual([]);
    expect(ws.sendInput).not.toHaveBeenCalled();
  });

  it('does not send direct cancel on Escape while the @ picker is open', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    const getSelectionSpy = vi.spyOn(window, 'getSelection').mockImplementation(() => ({
      anchorOffset: input.textContent?.length ?? 0,
    }) as any);

    try {
      input.textContent = '@';
      fireEvent.input(input);
      expect(screen.getByText('files')).toBeDefined();

      input.focus();
      fireEvent.keyDown(input, { key: 'Escape' });

      expect(gatherCancelCalls(ws)).toEqual([]);
      expect(ws.sendInput).not.toHaveBeenCalled();
    } finally {
      getSelectionSpy.mockRestore();
    }
  });

  it('does not send direct cancel on Escape while a modal preview owns the keyboard', () => {
    const ws = makeWs();
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    try {
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({
            name: 'qwen-session',
            agentType: 'qwen',
            runtimeType: 'transport',
            state: 'running',
          })}
          quickData={makeQuickData() as any}
        />,
      );

      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.focus();
      fireEvent.keyDown(input, { key: 'Escape' });

      expect(gatherCancelCalls(ws)).toEqual([]);
      expect(ws.sendInput).not.toHaveBeenCalled();
    } finally {
      dialog.remove();
    }
  });

  it('does not send direct cancel on Escape while an image lightbox owns the keyboard', () => {
    const ws = makeWs();
    const lightbox = document.createElement('div');
    lightbox.className = 'fb-lightbox';
    document.body.appendChild(lightbox);
    // ImageLightbox handles Escape on window. Keep this listener here to pin
    // both sides of the contract: the running session is untouched and the
    // event is still allowed through to close the preview.
    const closeLightbox = vi.fn();
    window.addEventListener('keydown', closeLightbox);
    try {
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({
            name: 'qwen-session',
            agentType: 'qwen',
            runtimeType: 'transport',
            state: 'running',
          })}
          quickData={makeQuickData() as any}
        />,
      );

      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.focus();
      fireEvent.keyDown(input, { key: 'Escape' });

      expect(gatherCancelCalls(ws)).toEqual([]);
      expect(closeLightbox).toHaveBeenCalledTimes(1);
      expect(ws.sendInput).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', closeLightbox);
      lightbox.remove();
    }
  });

  it('does not send direct cancel on Escape during IME composition', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'qwen-session',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });

    expect(gatherCancelCalls(ws)).toEqual([]);
    expect(ws.sendInput).not.toHaveBeenCalled();
  });

  it('pressing Escape in a focused running transport sub-session uses the same Stop feedback', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        subSessionId="worker"
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    fireEvent.keyDown(input, { key: 'Escape' });

    expectUrgentCancelPayload(ws, { sessionName: 'deck_sub_worker' });
    expect(screen.getByRole('button', { name: /^stop$/i }).classList.contains('shortcut-btn-stop-pending')).toBe(true);
    expect(gatherSendCalls(ws)).not.toContainEqual(expect.objectContaining({
      sessionName: 'deck_sub_worker',
      text: '/stop',
    }));
  });

  it('stops inline voice on Escape in focused textarea without stopping the running transport session, then allows normal Escape stop on second press', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        subSessionId="worker"
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    const desktopMic = document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
    fireEvent.click(desktopMic);
    expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
    expect(desktopMic.classList.contains('btn-voice-inline-active')).toBe(true);

    voiceOverlayMock.onResult?.('dictated text', false);
    expect(input.textContent).toBe('dictated text');

    fireEvent.keyDown(input, { key: 'Escape' });

    expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: false });
    expect(desktopMic.classList.contains('btn-voice-inline-active')).toBe(false);
    expect(input.textContent).toBe('dictated text');
    expect(gatherCancelCalls(ws)).toEqual([]);
    expect(screen.getByRole('button', { name: /^stop$/i }).classList.contains('shortcut-btn-stop-pending')).toBe(false);

    // Held-key auto-repeat from the same physical Escape must NOT cancel the running session.
    fireEvent.keyDown(input, { key: 'Escape', repeat: true });
    expect(gatherCancelCalls(ws)).toEqual([]);
    expect(screen.getByRole('button', { name: /^stop$/i }).classList.contains('shortcut-btn-stop-pending')).toBe(false);

    // Second distinct Escape press (repeat=false) after voice stopped triggers normal transport cancel.
    fireEvent.keyDown(input, { key: 'Escape', repeat: false });
    expectUrgentCancelPayload(ws, { sessionName: 'deck_sub_worker' });
    expect(screen.getByRole('button', { name: /^stop$/i }).classList.contains('shortcut-btn-stop-pending')).toBe(true);
  });

  it('stops inline voice on Escape from document/mic focus without stopping the running transport session', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        subSessionId="worker"
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    const desktopMic = document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
    fireEvent.click(desktopMic);
    expect(desktopMic.classList.contains('btn-voice-inline-active')).toBe(true);

    // Move focus away from the textarea onto the mic button; Escape must still stop inline voice only.
    desktopMic.focus();
    fireEvent.keyDown(desktopMic, { key: 'Escape' });

    expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: false });
    expect(desktopMic.classList.contains('btn-voice-inline-active')).toBe(false);
    expect(gatherCancelCalls(ws)).toEqual([]);

    // Held-key auto-repeat from the same Escape press on document must NOT trigger transport cancel.
    fireEvent.keyDown(document, { key: 'Escape', repeat: true });
    expect(gatherCancelCalls(ws)).toEqual([]);

    fireEvent.keyDown(document, { key: 'Escape', repeat: false });
    expectUrgentCancelPayload(ws, { sessionName: 'deck_sub_worker' });
  });

  it('suppresses auto-dictate immediate restart after stopping inline voice via Escape while focused', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    __resetPrefCacheForTests();
    getUserPrefMock.mockResolvedValue(true);
    try {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          serverId="srv-auto-esc"
          activeSession={makeTransportSession({
            name: 'deck_sub_worker',
            agentType: 'qwen',
            runtimeType: 'transport',
            state: 'running',
          })}
          subSessionId="worker"
          quickData={makeQuickData() as any}
        />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const input = screen.getByRole('textbox') as HTMLDivElement;

      fireEvent.click(input);
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);

      fireEvent.keyDown(input, { key: 'Escape' });
      expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: false });
      expect(gatherCancelCalls(ws)).toEqual([]);

      // Clicking inside the still-focused composer must not immediately restart auto-dictate.
      fireEvent.click(input);
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);

      // Blurring and re-clicking starts inline voice again cleanly.
      act(() => input.blur());
      fireEvent.click(input);
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(2);
    } finally {
      __resetPrefCacheForTests();
    }
  });

  it('closes an open inline picker before stopping inline voice and protects IME Escape during inline voice', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          agentType: 'qwen',
          runtimeType: 'transport',
          state: 'running',
        })}
        subSessionId="worker"
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    // Open inline alias picker (`;`), then start inline voice while picker is open.
    input.textContent = ';';
    fireEvent.input(input);
    expect(screen.getByRole('listbox')).toBeTruthy();

    const desktopMic = document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
    fireEvent.click(desktopMic);
    expect(desktopMic.classList.contains('btn-voice-inline-active')).toBe(true);

    // First Escape closes the picker without stopping voice or session.
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(voiceOverlayMock.stopListening).not.toHaveBeenCalled();
    expect(gatherCancelCalls(ws)).toEqual([]);

    // Held-key auto-repeat right after closing the picker must stop neither voice nor session.
    fireEvent.keyDown(input, { key: 'Escape', repeat: true });
    expect(voiceOverlayMock.stopListening).not.toHaveBeenCalled();
    expect(gatherCancelCalls(ws)).toEqual([]);

    // IME Escape while voice is active is also protected (stops neither voice nor session).
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(voiceOverlayMock.stopListening).not.toHaveBeenCalled();
    expect(gatherCancelCalls(ws)).toEqual([]);
  });

  it('keeps transport Stop enabled even when session state is idle', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          state: 'idle',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const stopBtn = screen.getByRole('button', { name: /^stop$/i }) as HTMLButtonElement;
    const stopIcon = stopBtn.querySelector('.shortcut-btn-stop-icon');
    expect(stopIcon).toBeTruthy();
    expect(stopIcon?.querySelector('.shortcut-btn-stop-ring')).toBeTruthy();
    expect(stopIcon?.querySelector('.shortcut-btn-stop-core')).toBeTruthy();
    expect(stopBtn.classList.contains('is-running')).toBe(false);
    expect(stopBtn.getAttribute('style')).toBeNull();
    expect(stopBtn.disabled).toBe(false);
    fireEvent.click(stopBtn);
    expectUrgentCancelPayload(ws, { sessionName: 'codex-sdk-session' });
    expect(gatherSendCalls(ws)).not.toContainEqual(expect.objectContaining({
      sessionName: 'codex-sdk-session',
      text: '/stop',
    }));
  });

  it('applies .is-running class without inline color style and formats 99+ queued badge on Stop button', () => {
    const ws = makeWs();
    const queuedEntries = Array.from({ length: 105 }, (_, idx) => ({
      clientMessageId: `q-${idx}`,
      text: `msg-${idx}`,
    }));
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          state: 'running',
          transportPendingMessageEntries: queuedEntries,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const stopBtn = screen.getByRole('button', { name: /^stop$/i }) as HTMLButtonElement;
    expect(stopBtn.classList.contains('is-running')).toBe(true);
    expect(stopBtn.getAttribute('style')).toBeNull();
    expect(stopBtn.querySelector('.shortcut-btn-stop-icon')).toBeTruthy();
    expect(stopBtn.querySelector('.shortcut-btn-stop-queue-count')?.textContent).toBe('99+');
  });

  it('keeps the mobile transport Stop outside the scrollable metadata controls', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const ws = makeWs();
    const { container } = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const stopButton = screen.getByRole('button', { name: /^stop$/i });
    const transportShortcuts = stopButton.closest('.shortcuts-transport');
    const metadataScroller = container.querySelector('.shortcuts-meta-scroll');

    expect(transportShortcuts).toBeTruthy();
    expect(metadataScroller).toBeTruthy();
    expect(transportShortcuts?.nextElementSibling).toBe(metadataScroller);
    expect(metadataScroller?.contains(stopButton)).toBe(false);
    expect(metadataScroller?.querySelector('.shortcuts-model')).toBeTruthy();
  });

  it('hides standalone supervision from the compact Auto dropdown while keeping audit available', () => {
    const ws = makeWs();
    fetchSupervisorDefaultsMock.mockResolvedValue({
      backend: 'codex-sdk',
      model: 'gpt-5.4',
      timeoutMs: 12000,
      promptVersion: 'supervision_decision_v1',
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [{
            agentType: 'codex-sdk',
            providerFamily: 'openai',
            runtimeType: 'transport',
            model: 'gpt-5.4',
          }],
          controls: {},
        },
        economyTaskPool: { configs: [], controls: {} },
      },
    });
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'codex-sdk-session',
          role: 'brain',
          state: 'idle',
        })}
        onSettings={vi.fn()}
        quickData={makeQuickData() as any}
      />,
    );

    const autoBtn = screen.getByRole('button', { name: /^Auto$/ });
    expect(autoBtn.textContent).toContain('Auto');
    expect(autoBtn.textContent).not.toContain('Supervised');
    expect(autoBtn.classList.contains('shortcut-btn-auto-off')).toBe(true);
    expect(autoBtn.classList.contains('shortcut-btn-auto-active')).toBe(false);
    fireEvent.click(autoBtn);
    expect(document.querySelector('.menu-dropdown-auto')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /(^|\s)supervised$/i })).toBeNull();
    expect(screen.getByRole('button', { name: /supervised_audit$/i })).toBeTruthy();
  });

  it('keeps the previous Auto mode and shows a specific synchronization error when saving fails', async () => {
    const ws = makeWs();
    fetchSupervisorDefaultsMock.mockResolvedValue({
      backend: 'codex-sdk',
      model: 'gpt-5.4',
      timeoutMs: 12000,
      promptVersion: 'supervision_decision_v1',
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [{
            agentType: 'codex-sdk',
            providerFamily: 'openai',
            runtimeType: 'transport',
            model: 'gpt-5.4',
          }],
          controls: {},
        },
        economyTaskPool: { configs: [], controls: {} },
      },
    });
    patchSessionSupervisionMock.mockRejectedValueOnce(new Error('relay_failed'));
    const onTransportConfigSaved = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'codex-sdk-session',
          role: 'brain',
          state: 'idle',
          transportConfig: {
            supervision: {
              mode: 'supervised',
              backend: 'codex-sdk',
              model: 'gpt-5.4',
              timeoutMs: 12000,
              promptVersion: 'supervision_decision_v1',
            },
          },
        })}
        onSettings={vi.fn()}
        onTransportConfigSaved={onTransportConfigSaved}
        quickData={makeQuickData() as any}
      />,
    );

    const autoBtn = screen.getByRole('button', { name: /^Auto$/ });
    fireEvent.click(autoBtn);
    expect(screen.queryByRole('button', { name: /(^|\s)supervised$/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /off$/i }));

    await waitFor(() => expect(screen.getByText('Automatic supervision could not be synchronized. Please retry.')).toBeTruthy());
    expect(autoBtn.classList.contains('shortcut-btn-auto-supervised')).toBe(true);
    expect(onTransportConfigSaved).not.toHaveBeenCalled();
    expect(screen.queryByTestId('supervision-mode-toast')).toBeNull();
  });

  it('uses a distinct active visual mode for supervised audit', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'deck_proj_brain',
          role: 'brain',
          state: 'idle',
          sessionInstanceId: 'brain-instance',
          runtimeEpoch: 'brain-runtime',
          activeModel: 'gpt-5.6',
          providerId: 'openai',
          transportConfig: {
            supervision: {
              mode: 'supervised_audit',
              backend: 'codex-sdk',
              model: 'gpt-5.6',
              timeoutMs: 12000,
              promptVersion: 'supervision_decision_v1',
              auditTargetSessionName: 'deck_sub_peer',
              auditTargetFingerprint: {
                sessionInstanceId: 'peer-instance',
                normalizedModelId: 'claude-opus',
                providerFamily: 'anthropic',
              },
              peerAuditPromptVersion: 'supervision_peer_audit_v1',
            },
          },
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const autoBtn = screen.getByRole('button', { name: /^Auto$/ });
    expect(autoBtn.textContent).toContain('Audit');
    expect(autoBtn.textContent).not.toContain('supervised_audit');
    expect(autoBtn.classList.contains('shortcut-btn-auto-audit')).toBe(true);
    expect(autoBtn.classList.contains('shortcut-btn-auto-supervised')).toBe(false);
    expect(autoBtn.classList.contains('shortcut-btn-auto-active')).toBe(true);
    expect(autoBtn.getAttribute('aria-haspopup')).toBe('menu');
    expect(autoBtn.getAttribute('aria-expanded')).toBe('false');
  });

  it('mounts the accessible Skills control on the left shortcuts bar next to Stop/Target Machine while Quick Audit lives inside Auto dropdown', () => {
    const view = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'deck_proj_brain',
          role: 'brain',
          sessionInstanceId: 'brain-instance',
          runtimeEpoch: 'brain-runtime',
          state: 'idle',
          transportConfig: { supervision: { mode: 'off' } },
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.queryByTestId('peer-audit-icon')).toBeNull();
    const skillsBtn = screen.getByTestId('quick-skills-btn');
    const auto = screen.getByRole('button', { name: /^Auto$/ });
    const leftShortcuts = view.container.querySelector('.shortcuts.shortcuts-transport');
    const targetMachine = leftShortcuts?.querySelector('.shortcuts-target-machine') ?? null;
    expect(skillsBtn.getAttribute('data-testid')).toBe('quick-skills-btn');
    expect(leftShortcuts).toBeTruthy();
    expect(skillsBtn.parentElement).toBe(leftShortcuts);
    expect(targetMachine?.nextElementSibling).toBe(skillsBtn);
    expect(skillsBtn.closest('.shortcuts-meta-scroll')).toBeNull();
    expect(skillsBtn.closest('.shortcuts-model-supervision')).toBeNull();
    expect(auto.previousElementSibling).toBeNull();
    expect(skillsBtn.getAttribute('aria-label')).toBeTruthy();
    expect(skillsBtn.textContent).toContain('skills_btn_label');
    expect(skillsBtn.querySelector('.shortcut-btn-skills-label')).not.toBeNull();
    expect(skillsBtn.querySelector('svg.shortcut-btn-skills-icon')).not.toBeNull();

    fireEvent.click(auto);
    expect(screen.getByTestId('peer-audit-menu-item')).toBeTruthy();

    // Compact non-shell process session keeps Skills inside .shortcuts-terminal-stop-group after Target Machine
    view.rerender(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        compact
        activeSession={{
          name: 'deck_proj_brain',
          project: 'proj',
          role: 'brain',
          agentType: 'claude-code',
          runtimeType: 'process',
          state: 'idle',
        }}
        quickData={makeQuickData() as any}
      />,
    );
    const compactStopGroup = view.container.querySelector('.shortcuts-terminal-stop-group');
    const compactSkills = screen.getByTestId('quick-skills-btn');
    const compactTarget = compactStopGroup?.querySelector('.shortcuts-target-machine') ?? null;
    expect(compactStopGroup).toBeTruthy();
    expect(compactSkills.parentElement).toBe(compactStopGroup);
    expect(compactTarget?.nextElementSibling).toBe(compactSkills);
    expect(compactSkills.closest('.shortcuts-meta-scroll')).toBeNull();

    // Missing serverId hides Skills and avoids empty .shortcuts-model-supervision wrapper when Auto is hidden
    view.rerender(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          role: 'w1',
          parentSession: 'deck_proj_brain',
          state: 'idle',
          transportConfig: { supervision: { mode: 'off' } },
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(screen.queryByTestId('quick-skills-btn')).toBeNull();
    expect(view.container.querySelector('.shortcuts-model-supervision')).toBeNull();
  });

  it('keeps Quick Audit inside Actions menu for a worker transport session without exposing automatic mode', () => {
    const view = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          role: 'w1',
          parentSession: 'deck_proj_brain',
          state: 'idle',
          transportConfig: { supervision: { mode: 'off' } },
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const skillsBtn = screen.getByTestId('quick-skills-btn');
    expect(skillsBtn).toBeTruthy();
    expect(skillsBtn.closest('.shortcuts')).toBeTruthy();
    expect(view.container.querySelector('.shortcuts-model-supervision')).toBeNull();
    expect(screen.queryByTestId('peer-audit-icon')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Auto$/ })).toBeNull();
    fireEvent.click(screen.getByTitle('actions'));
    expect(screen.getByTestId('peer-audit-menu-item')).toBeTruthy();
  });

  it('quick audit reuses ordinary @agent orchestration without local state gating', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'deck_proj_brain',
          role: 'brain',
          sessionInstanceId: undefined,
          runtimeEpoch: undefined,
          state: 'idle',
          transportConfig: { supervision: { mode: 'off' } },
        })}
        sessions={[]}
        subSessions={[{
          sessionName: 'deck_sub_reviewer',
          type: 'claude-code-sdk',
          label: 'Reviewer',
          state: 'unknown',
          parentSession: 'deck_proj_brain',
          activeModel: 'claude-opus-4-7',
        }]}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    expect(screen.getByTestId('quick-agent-delegation-dialog')).toBeDefined();
    expect(screen.getByText('Reviewer')).toBeDefined();
    expect(screen.getByText('claude-opus-4-7')).toBeDefined();
    expect(document.body.textContent).not.toContain('baseline_no_result');
    expect(document.body.textContent).not.toContain('consentTitle');

    fireEvent.click(screen.getByTestId('quick-agent-delegation-candidate'));

    const sent = gatherSendCalls(ws).at(-1)!;
    expect(sent.sessionName).toBe('deck_proj_brain');
    expect(sent.text).toContain('You are the current session orchestrator for an agent delegation.');
    expect(sent.text).toContain('Target ID (pass directly to send_message; do not look it up): deck_sub_reviewer');
    expect(sent.text).toContain('independently audit this session\'s most recent work');
    expect(sent.text).toContain('imcodes send --reply "deck_sub_reviewer"');
    expect(sent.text).toContain('<!-- IMCODES_AUTOMATIC_AUDIT: PASS -->');
    expect(sent.text).toContain('<!-- IMCODES_AUTOMATIC_AUDIT: REWORK -->');
    expect(sent.text).toContain('REWORK is not a stopping response');
    expect(sent.text).toContain('do not merely output REWORK and wait');
    expect(sent.text).toContain('prepare the next audit brief itself');
    expect(sent.text).toContain('send one fresh reply-enabled audit to the same Target ID');
    expect(sent.text).toContain('Repeat repair -> re-audit autonomously until PASS');
    expect(ws.send.mock.calls.some(([message]) => message?.type === 'peer_audit.quick_start')).toBe(false);
    expect(gatherSendCalls(ws).some((payload) => payload?.delegateTarget)).toBe(false);
  });

  it('uses the current UI locale for the full Quick Audit orchestration prompt', () => {
    mockI18n.language = 'zh-CN';
    mockI18n.resolvedLanguage = 'zh-CN';
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain' })}
        subSessions={[{
          sessionName: 'deck_sub_reviewer', type: 'codex-sdk', label: 'Reviewer', state: 'idle', parentSession: 'deck_proj_brain',
        }]}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    fireEvent.click(screen.getByTestId('quick-agent-delegation-candidate'));

    const sent = gatherSendCalls(ws).at(-1)!;
    expect(sent.text).toContain('你是当前会话的代理委派编排者');
    expect(sent.text).toContain('目标 ID（直接传给 send_message，不要再查询）：deck_sub_reviewer');
    expect(sent.text).toContain('独立审计本会话最近的工作');
    expect(sent.text).toContain('修复→复审');
    expect(sent.text).not.toContain('You are the current session orchestrator');
  });

  it('quick delegation bypasses queued-message editing instead of rewriting the queued row', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'deck_proj_brain',
          project: 'proj',
          role: 'brain',
          state: 'running',
          transportPendingMessages: ['queued original'],
          transportPendingMessageEntries: [{ clientMessageId: 'queued-1', text: 'queued original' }],
        })}
        sessions={[]}
        subSessions={[{
          sessionName: 'deck_sub_reviewer', type: 'claude-code-sdk', label: 'Reviewer', state: 'idle', parentSession: 'deck_proj_brain', activeModel: 'opus',
        }]}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /edit/i }));
    expect((screen.getByRole('textbox') as HTMLDivElement).textContent).toBe('queued original');
    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    fireEvent.click(screen.getByTestId('quick-agent-delegation-candidate'));

    expect(ws.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'session.edit_queued_message' }));
    const sent = gatherSendCalls(ws).at(-1)!;
    expect(sent.text).toContain('Target ID (pass directly to send_message; do not look it up): deck_sub_reviewer');
    expect((screen.getByRole('textbox') as HTMLDivElement).textContent).toBe('queued original');
    expect(screen.getByText(/queued · edit/i)).toBeDefined();
  });

  it('keeps the Quick dialog open with an inline error when dispatch is rejected locally', () => {
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementationOnce(() => { throw new Error('ws failed'); });
    sendSessionViaHttpMock.mockImplementationOnce(() => { throw new Error('http failed'); });
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain' })}
        subSessions={[{ sessionName: 'deck_sub_reviewer', type: 'codex-sdk', label: 'Reviewer', state: 'idle', parentSession: 'deck_proj_brain' }]}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    fireEvent.click(screen.getByTestId('quick-agent-delegation-candidate'));
    expect(screen.getByTestId('quick-agent-delegation-dialog')).toBeDefined();
    expect(screen.getByTestId('quick-agent-delegation-error').textContent).toBe('sendFailed');
  });

  it('rejects custom session-control text inside Quick without closing or sending', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain' })}
        subSessions={[{ sessionName: 'deck_sub_reviewer', type: 'codex-sdk', label: 'Reviewer', state: 'idle', parentSession: 'deck_proj_brain' }]}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    fireEvent.click(screen.getByText('custom'));
    fireEvent.input(screen.getByTestId('quick-agent-delegation-custom'), { target: { value: '/stop check this' } });
    fireEvent.click(screen.getByTestId('quick-agent-delegation-candidate'));
    expect(screen.getByTestId('quick-agent-delegation-error').textContent).toBe('warning_control_command');
    expect(gatherSendCalls(ws)).toHaveLength(0);
  });

  it('limits Quick candidates to the current session group, excluding same-project worker records and other roots', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain' })}
        sessions={[
          makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain', label: 'Self' }),
          makeTransportSession({ name: 'deck_proj_w1', project: 'proj', role: 'w1', label: 'Project peer' }),
          makeTransportSession({ name: 'deck_other_brain', project: 'other', role: 'brain', label: 'Other project' }),
          makeSession({ name: 'deck_proj_shell', project: 'proj', agentType: 'shell', label: 'Shell' }),
        ]}
        subSessions={[
          { sessionName: 'deck_sub_child', type: 'codex-sdk', label: 'Child', state: 'idle', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_busy', type: 'claude-code-sdk', label: 'Busy child', state: 'running', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_sibling', type: 'claude-code-sdk', label: 'Other root child', state: 'running', parentSession: 'deck_proj_w1' },
          { sessionName: 'deck_sub_other', type: 'codex-sdk', label: 'Other child', state: 'idle', parentSession: 'deck_other_brain' },
          { sessionName: 'deck_sub_child', type: 'codex-sdk', label: 'Duplicate child', state: 'idle', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_shell', type: 'shell', label: 'Sub shell', state: 'idle', parentSession: 'deck_proj_brain' },
        ]}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    const dialog = screen.getByTestId('quick-agent-delegation-dialog');
    expect(within(dialog).getAllByTestId('quick-agent-delegation-candidate')).toHaveLength(2);
    expect(dialog.textContent).toContain('Child');
    expect(dialog.textContent).toContain('Busy child');
    expect(dialog.textContent).not.toContain('Self');
    expect(dialog.textContent).not.toContain('Shell');
    expect(dialog.textContent).not.toContain('Project peer');
    expect(dialog.textContent).not.toContain('Other root child');
    expect(dialog.textContent).not.toContain('Other project');
    expect(dialog.textContent).not.toContain('Other child');
    expect(dialog.textContent).not.toContain('Duplicate child');
  });

  it('keeps stopped, error, unknown, and busy lifecycle snapshots selectable for manual Quick delegation', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain' })}
        subSessions={[
          { sessionName: 'deck_sub_stopped', type: 'codex-sdk', label: 'Stopped snapshot', state: 'stopped', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_error', type: 'claude-code-sdk', label: 'Error snapshot', state: 'error', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_unknown', type: 'codex-sdk', label: 'Unknown snapshot', state: 'unknown', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_busy', type: 'claude-code-sdk', label: 'Busy snapshot', state: 'running', parentSession: 'deck_proj_brain' },
        ]}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    const dialog = screen.getByTestId('quick-agent-delegation-dialog');
    const rows = within(dialog).getAllByTestId('quick-agent-delegation-candidate') as HTMLButtonElement[];
    expect(rows).toHaveLength(4);
    expect(rows.every((row) => !row.disabled)).toBe(true);
    expect(dialog.textContent).not.toContain('busy');
    expect(dialog.textContent).not.toContain('unavailable');
    expect(dialog.textContent).not.toContain('statePending');
  });

  it('offers the owning main session and direct siblings when Quick starts from a sub-session', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_sub_current', project: 'proj', role: 'w1' })}
        sessions={[
          makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain', label: 'Project main' }),
          makeTransportSession({ name: 'deck_proj_w1', project: 'proj', role: 'w1', label: 'Hidden worker' }),
        ]}
        subSessions={[
          { sessionName: 'deck_sub_current', type: 'codex-sdk', label: 'Current', state: 'idle', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_sibling', type: 'claude-code-sdk', label: 'Sibling', state: 'idle', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_other', type: 'codex-sdk', label: 'Other root', state: 'idle', parentSession: 'deck_other_brain' },
        ]}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByTitle('actions'));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    const dialog = screen.getByTestId('quick-agent-delegation-dialog');
    expect(within(dialog).getAllByTestId('quick-agent-delegation-candidate')).toHaveLength(2);
    expect(dialog.textContent).toContain('Project main');
    expect(dialog.textContent).toContain('Sibling');
    expect(dialog.textContent).not.toContain('Current');
    expect(dialog.textContent).not.toContain('Hidden worker');
    expect(dialog.textContent).not.toContain('Other root');
  });

  it('marks enabled Team members in the Quick delegation chooser', async () => {
    getUserPrefMock.mockImplementation(async (key: unknown) => {
      if (typeof key === 'string' && key.startsWith('p2p_session_config:')) {
        return JSON.stringify({
          sessions: {
            deck_sub_team: { enabled: true, mode: 'audit' },
            deck_sub_regular: { enabled: false, mode: 'review' },
          },
          rounds: 1,
        });
      }
      return null;
    });
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain' })}
        subSessions={[
          { sessionName: 'deck_sub_team', type: 'claude-code-sdk', label: 'Team reviewer', state: 'idle', parentSession: 'deck_proj_brain' },
          { sessionName: 'deck_sub_regular', type: 'codex-sdk', label: 'Regular reviewer', state: 'idle', parentSession: 'deck_proj_brain' },
        ]}
        quickData={makeQuickData() as any}
      />,
    );
    await flushAsync();
    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    const rows = within(screen.getByTestId('quick-agent-delegation-dialog'))
      .getAllByTestId('quick-agent-delegation-candidate');
    expect(rows[0]!.textContent).toContain('Team reviewer');
    expect(rows[0]!.textContent).toContain('p2p_tag');
    expect(rows[1]!.textContent).toContain('Regular reviewer');
    expect(rows[1]!.textContent).not.toContain('p2p_tag');
  });

  it('fails closed with an empty Quick candidate list for an orphaned sub-session', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_sub_orphan', project: 'proj' })}
        sessions={[makeTransportSession({ name: 'deck_other_brain', project: 'other', label: 'Other' })]}
        subSessions={[{
          sessionName: 'deck_sub_orphan', type: 'codex-sdk', label: 'Orphan', state: 'idle', parentSession: null,
        }]}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByTitle('actions'));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    expect(screen.getByTestId('quick-agent-delegation-empty')).toBeDefined();
    expect(screen.queryByTestId('quick-agent-delegation-candidate')).toBeNull();
  });

  it('does not consume composer text, quotes, or attachments during Quick delegation', async () => {
    uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/quick-proof.png' } });
    const ws = makeWs();
    const onRemoveQuote = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain' })}
        subSessions={[{ sessionName: 'deck_sub_reviewer', type: 'codex-sdk', label: 'Reviewer', state: 'idle', parentSession: 'deck_proj_brain' }]}
        quotes={['quoted context']}
        onRemoveQuote={onRemoveQuote}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'draft stays here';
    fireEvent.input(input);
    const file = new File(['png'], 'quick-proof.png', { type: 'image/png' });
    fireEvent.drop(input, { dataTransfer: { files: [file], types: ['Files'], dropEffect: 'copy' } });
    await waitFor(() => expect(document.querySelector('.attachment-badge-name')?.textContent).toBe('quick-proof.png'));

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    fireEvent.click(screen.getByTestId('quick-agent-delegation-candidate'));

    expect(input.textContent).toBe('draft stays here');
    expect(document.querySelector('.attachment-badge-name')?.textContent).toBe('quick-proof.png');
    expect(onRemoveQuote).not.toHaveBeenCalled();
    const sent = gatherSendCalls(ws).at(-1)!;
    expect(sent.text).not.toContain('quoted context');
    expect(sent.text).not.toContain('/tmp/quick-proof.png');
  });

  it('allows Quick delegation while an unrelated composer upload is still in flight', async () => {
    let resolveUpload: ((value: { attachment: { daemonPath: string } }) => void) | null = null;
    uploadFileMock.mockImplementationOnce(() => new Promise((resolve) => { resolveUpload = resolve; }));
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({ name: 'deck_proj_brain', project: 'proj', role: 'brain' })}
        subSessions={[{ sessionName: 'deck_sub_reviewer', type: 'codex-sdk', label: 'Reviewer', state: 'idle', parentSession: 'deck_proj_brain' }]}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const file = new File(['pending'], 'pending.txt', { type: 'text/plain' });
    fireEvent.drop(input, { dataTransfer: { files: [file], types: ['Files'], dropEffect: 'copy' } });
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
    fireEvent.click(screen.getByTestId('quick-agent-delegation-candidate'));
    expect(gatherSendCalls(ws)).toHaveLength(1);
    expect(screen.queryByTestId('quick-agent-delegation-error')).toBeNull();

    await act(async () => {
      resolveUpload?.({ attachment: { daemonPath: '/tmp/pending.txt' } });
      await flushAsync();
    });
  });

  it('enables automatic audit without a remembered manual auditor', async () => {
    const ws = makeWs();
    const onSettings = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'codex-sdk-session',
          role: 'brain',
          state: 'idle',
          transportConfig: {
            supervision: {
              mode: 'supervised',
              backend: 'codex-sdk',
              model: 'gpt-5.4',
              timeoutMs: 12000,
              promptVersion: 'supervision_decision_v1',
              maxParseRetries: 1,
            },
          },
        })}
        onSettings={onSettings}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByRole('button', { name: /supervised_audit$/i }));

    await waitFor(() => expect(patchSessionSupervisionMock).toHaveBeenCalledWith(
      'srv1',
      'codex-sdk-session',
      expect.objectContaining({ mode: 'supervised_audit' }),
    ));
    expect(onSettings).not.toHaveBeenCalled();
  });

  it('enables automatic audit without requiring the retired manual auditor fields', async () => {
    const ws = makeWs();
    const onSettings = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'codex-sdk-session',
          role: 'brain',
          state: 'idle',
          transportConfig: {
            supervision: {
              mode: 'supervised',
              backend: 'codex-sdk',
              model: 'gpt-5.4',
              timeoutMs: 12000,
              promptVersion: 'supervision_decision_v1',
              maxParseRetries: 1,
              auditMode: 'audit',
              maxAuditLoops: 0,
            },
          },
        })}
        onSettings={onSettings}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByRole('button', { name: /supervised_audit$/i }));

    await waitFor(() => expect(patchSessionSupervisionMock).toHaveBeenCalledWith(
      'srv1',
      'codex-sdk-session',
      expect.objectContaining({ mode: 'supervised_audit' }),
    ));
    expect(onSettings).not.toHaveBeenCalled();
  });

  it('retires a saved name-only auditor when automatic audit is enabled', async () => {
    const onSettings = vi.fn();
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'deck_proj_brain',
          role: 'brain',
          state: 'idle',
          transportConfig: {
            supervision: {
              mode: 'supervised',
              backend: 'codex-sdk',
              model: 'gpt-5.6',
              timeoutMs: 12000,
              promptVersion: 'supervision_decision_v1',
              auditTargetSessionName: 'deck_sub_peer',
              peerAuditPromptVersion: 'supervision_peer_audit_v1',
            },
          },
        })}
        onSettings={onSettings}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByRole('button', { name: /supervised_audit$/i }));
    await waitFor(() => expect(patchSessionSupervisionMock).toHaveBeenCalledWith(
      'srv1',
      'deck_proj_brain',
      expect.not.objectContaining({ auditTargetSessionName: 'deck_sub_peer' }),
    ));
    expect(patchSessionSupervisionMock.mock.calls.at(-1)?.[2]).toMatchObject({ mode: 'supervised_audit' });
    expect(onSettings).not.toHaveBeenCalled();
  });

  it('strips the current manual auditor when quick mode changes', async () => {
    const onSettings = vi.fn();
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'deck_proj_brain',
          role: 'brain',
          state: 'idle',
          transportConfig: {
            supervision: {
              mode: 'supervised_audit',
              backend: 'codex-sdk',
              model: 'gpt-5.6-sol',
              timeoutMs: 12000,
              promptVersion: 'supervision_decision_v1',
              auditTargetSessionName: 'deck_sub_peer',
              peerAuditPromptVersion: 'supervision_peer_audit_v1',
            },
          },
        })}
        onSettings={onSettings}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByRole('button', { name: /off$/i }));
    await waitFor(() => expect(patchSessionSupervisionMock).toHaveBeenLastCalledWith(
      'srv1',
      'deck_proj_brain',
      expect.not.objectContaining({ auditTargetSessionName: 'deck_sub_peer' }),
    ));
    expect(patchSessionSupervisionMock.mock.calls.at(-1)?.[2]).toMatchObject({ mode: 'off' });

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByRole('button', { name: /supervised_audit$/i }));
    await waitFor(() => expect(patchSessionSupervisionMock).toHaveBeenLastCalledWith(
      'srv1',
      'deck_proj_brain',
      expect.not.objectContaining({ auditTargetSessionName: 'deck_sub_peer' }),
    ));
    expect(patchSessionSupervisionMock.mock.calls.at(-1)?.[2]).toMatchObject({ mode: 'supervised_audit' });
    expect(onSettings).not.toHaveBeenCalled();
  });

  it('keeps legacy fingerprint metadata optional when compact audit is enabled', async () => {
    const onSettings = vi.fn();
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'deck_proj_brain',
          role: 'brain',
          state: 'idle',
          sessionInstanceId: 'brain-instance',
          runtimeEpoch: 'brain-runtime',
          activeModel: 'gpt-5.6',
          providerId: 'openai',
          transportConfig: {
            supervision: {
              mode: 'supervised',
              backend: 'codex-sdk',
              model: 'gpt-5.6',
              timeoutMs: 12000,
              promptVersion: 'supervision_decision_v1',
              auditTargetSessionName: 'deck_sub_peer',
              auditTargetFingerprint: {
                sessionInstanceId: 'peer-instance',
                normalizedModelId: 'claude-opus',
                providerFamily: 'anthropic',
              },
              peerAuditPromptVersion: 'supervision_peer_audit_v1',
            },
          },
        })}
        subSessions={[{
          sessionName: 'deck_sub_peer',
          type: 'claude-code-sdk',
          label: 'Peer',
          state: 'idle',
          parentSession: 'deck_proj_brain',
          sessionInstanceId: 'peer-instance',
          runtimeEpoch: 'peer-runtime',
          activeModel: 'claude-opus',
          providerId: 'anthropic',
        }]}
        onSettings={onSettings}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    fireEvent.click(screen.getByRole('button', { name: /supervised_audit$/i }));
    await waitFor(() => expect(patchSessionSupervisionMock).toHaveBeenCalledWith(
      'srv1',
      'deck_proj_brain',
      expect.objectContaining({ mode: 'supervised_audit' }),
    ));
    expect(onSettings).not.toHaveBeenCalled();
  });

  it('always shows Session Settings in the Auto dropdown when settings are available', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'codex-sdk-session',
          role: 'brain',
          state: 'idle',
          transportConfig: {
            supervision: {
              mode: 'supervised',
              backend: 'codex-sdk',
              model: 'gpt-5.4',
              timeoutMs: 12000,
              promptVersion: 'supervision_decision_v1',
              maxParseRetries: 1,
            },
          },
        })}
        onSettings={vi.fn()}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
    const autoMenu = document.querySelector('.menu-dropdown-auto');
    expect(autoMenu).toBeTruthy();
    expect(within(autoMenu as HTMLElement).getByRole('button', { name: /settings/i })).toBeDefined();
  });

  it('renders approval controls for active transport chat events', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'codex-sdk-session',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    await waitFor(() => {
      expect(ws.onMessage).toHaveBeenCalled();
    });
    await flushAsync();

    await act(async () => {
      for (const call of ws.onMessage.mock.calls) {
        const handler = call[0] as ((msg: unknown) => void) | undefined;
        handler?.({
          type: TRANSPORT_MSG.CHAT_APPROVAL,
          sessionId: 'codex-sdk-session',
          requestId: 'approval-1',
          description: 'Allow file write',
          tool: 'shell',
          provider: 'qoder-sdk',
          providerGeneration: 3,
          providerToolUseId: 'tool-approve',
          inputPreview: '{"command":"pwd"}',
        });
      }
    });

    await waitFor(() => {
      expect(screen.getByText('Approval required')).toBeDefined();
      expect(screen.getByText('shell wants approval')).toBeDefined();
      expect(screen.getByText('Allow file write')).toBeDefined();
      expect(screen.getByText('qoder-sdk generation 3 tool tool-approve')).toBeDefined();
      expect(screen.getByText('Input: {"command":"pwd"}')).toBeDefined();
    });

    fireEvent.click(screen.getByRole('button', { name: /^Allow$/ }));
    expect(ws.respondTransportApproval).toHaveBeenCalledWith('codex-sdk-session', 'approval-1', true);
  });

  it('clears stale approval banners when switching between transport sessions', async () => {
    const ws = makeWs();
    const { rerender } = render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'transport-a',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    await waitFor(() => {
      expect(ws.onMessage).toHaveBeenCalled();
    });

    await act(async () => {
      for (const call of ws.onMessage.mock.calls) {
        const handler = call[0] as ((msg: unknown) => void) | undefined;
        handler?.({
          type: TRANSPORT_MSG.CHAT_APPROVAL,
          sessionId: 'transport-a',
          requestId: 'approval-stale',
          description: 'Allow file write',
          tool: 'shell',
        });
      }
    });

    await waitFor(() => {
      expect(screen.getByText('Approval required')).toBeDefined();
    });

    rerender(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeTransportSession({
          name: 'transport-b',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByText('Approval required')).toBeNull();
      expect(screen.queryByText('shell wants approval')).toBeNull();
    });
  });

  it('treats copilot-sdk sessions as transport even when runtimeType is omitted', async () => {
    const ws = makeWs();

    render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        activeSession={makeSession({
          name: 'copilot-session',
          agentType: 'copilot-sdk',
          state: 'running',
          runtimeType: undefined,
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByRole('button', { name: /^Stop$/ })).toBeDefined();
  });

  it('pressing Shift+Enter does not submit', () => {
    const ws = makeWs();
    render(<SessionControls ws={ws as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'multiline';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
  });

  it('ArrowUp/ArrowDown navigates the same history source and restores the draft', () => {
    const ws = makeWs();
    const quickData = makeQuickData();
    quickData.data = {
      history: ['global newest'],
      sessionHistory: {
        'my-session': ['session newest', 'session older'],
      },
      commands: [],
      phrases: [],
    };
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={quickData as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;

    input.textContent = 'draft text';
    fireEvent.input(input);

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.textContent).toBe('session newest');

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.textContent).toBe('session older');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.textContent).toBe('session newest');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.textContent).toBe('draft text');
  });

  it('ignores input keyboard shortcuts while IME composition is active', async () => {
    const ws = makeWs();
    const quickData = makeQuickData();
    quickData.data = {
      history: ['session newest'],
      sessionHistory: {
        'my-session': ['session newest'],
      },
      commands: [],
      phrases: [],
    };
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={quickData as any} />);
    await act(async () => {
      await Promise.resolve();
    });
    const input = screen.getByRole('textbox') as HTMLDivElement;

    input.textContent = '拼';
    fireEvent.input(input);
    input.dispatchEvent(new Event('compositionstart', { bubbles: true, cancelable: true }));

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.textContent).toBe('拼');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    input.dispatchEvent(new Event('compositionend', { bubbles: true, cancelable: true }));
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.textContent).toBe('session newest');
  });

  it('ignores history navigation when keydown itself is marked composing', () => {
    const ws = makeWs();
    const quickData = makeQuickData();
    quickData.data = {
      history: ['session newest'],
      sessionHistory: {
        'my-session': ['session newest'],
      },
      commands: [],
      phrases: [],
    };
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={quickData as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;

    input.textContent = 'pin';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'ArrowUp', isComposing: true, keyCode: 229 });
    expect(input.textContent).toBe('pin');
  });

  describe('multiline caret boundary and history edit preservation', () => {
    const placeCollapsedCaret = (node: Node, offset: number) => {
      const sel = window.getSelection();
      const range = document.createRange();
      range.setStart(node, offset);
      range.collapse(true);
      sel?.removeAllRanges();
      sel?.addRange(range);
    };

    const mockRangeClientRects = (impl: (this: Range) => DOMRectList): (() => void) => {
      const proto = Range.prototype as Range & { getClientRects?: (this: Range) => DOMRectList };
      const hadOwn = Object.prototype.hasOwnProperty.call(proto, 'getClientRects');
      const prev = proto.getClientRects;
      proto.getClientRects = impl;
      return () => {
        if (hadOwn && prev) {
          proto.getClientRects = prev;
        } else {
          delete proto.getClientRects;
        }
      };
    };

    const makeRect = (top: number, bottom: number, width = 40): DOMRect => ({
      x: 10,
      y: top,
      top,
      bottom,
      left: 10,
      right: 10 + width,
      width,
      height: bottom - top,
      toJSON: () => ({}),
    } as DOMRect);

    it('detects structural line boundaries across newlines, <br>, <div>/<p>, trailing sentinel <br>, and non-collapsed selection', () => {
      const root = document.createElement('div');
      document.body.appendChild(root);
      try {
        // Text node with explicit \n
        root.textContent = 'line1\nline2';
        placeCollapsedCaret(root.firstChild!, 2);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(true);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(false);
        placeCollapsedCaret(root.firstChild!, 8);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(false);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(true);

        // <div> blocks (Range.toString() lacks '\n')
        root.innerHTML = '<div>first</div><div>second</div>';
        placeCollapsedCaret(root.children[0].firstChild!, 3);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(true);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(false);
        placeCollapsedCaret(root.children[1].firstChild!, 2);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(false);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(true);

        // <p> blocks
        root.innerHTML = '<p>p1</p><p>p2</p>';
        placeCollapsedCaret(root.children[1].firstChild!, 1);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(false);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(true);

        // <br> separator vs trailing sentinel <br>
        root.innerHTML = 'alpha<br>beta';
        placeCollapsedCaret(root.childNodes[0], 2);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(true);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(false);
        placeCollapsedCaret(root.childNodes[2], 2);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(false);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(true);

        // Single line with trailing sentinel <br> does not trap ArrowDown
        root.innerHTML = 'single<br>';
        placeCollapsedCaret(root.childNodes[0], 6);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(true);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(true);

        // Empty trailing <div><br></div> allows ArrowUp to previous line and ArrowDown to exit
        root.innerHTML = '<div>top</div><div><br></div>';
        placeCollapsedCaret(root.children[1], 0);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(false);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(true);

        // Non-collapsed selection inside multiline composer prevents unexpected history jump
        root.textContent = 'first\nsecond';
        const sel = window.getSelection();
        const nonCollapsed = document.createRange();
        nonCollapsed.setStart(root.firstChild!, 0);
        nonCollapsed.setEnd(root.firstChild!, root.firstChild!.textContent!.length);
        sel?.removeAllRanges();
        sel?.addRange(nonCollapsed);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(false);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(false);
      } finally {
        root.remove();
        window.getSelection()?.removeAllRanges();
      }
    });

    it('detects visually wrapped first/middle/last lines using client rects without explicit newlines', () => {
      const root = document.createElement('div');
      document.body.appendChild(root);
      root.textContent = 'word1 word2 word3 wrapped line';
      const textNode = root.firstChild!;
      // Simulate 3 visual lines: [0..10] at y=10..26, [10..20] at y=30..46, [20..30] at y=50..66
      const restoreRects = mockRangeClientRects(function (this: Range) {
        const len = textNode.textContent?.length ?? 0;
        const start = this.startContainer === textNode ? this.startOffset : 0;
        const end = this.endContainer === textNode ? this.endOffset : len;
        if (this.collapsed) {
          if (start < 10) return [makeRect(10, 26, 0)] as unknown as DOMRectList;
          if (start < 20) return [makeRect(30, 46, 0)] as unknown as DOMRectList;
          return [makeRect(50, 66, 0)] as unknown as DOMRectList;
        }
        const rects: DOMRect[] = [];
        if (start < 10 && end > 0) rects.push(makeRect(10, 26));
        if (start < 20 && end > 10) rects.push(makeRect(30, 46));
        if (end > 20) rects.push(makeRect(50, 66));
        return rects as unknown as DOMRectList;
      });
      try {
        placeCollapsedCaret(textNode, 4);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(true);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(false);

        placeCollapsedCaret(textNode, 14);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(false);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(false);

        placeCollapsedCaret(textNode, 25);
        expect(isCaretAtComposerLineBoundary(root, 'up')).toBe(false);
        expect(isCaretAtComposerLineBoundary(root, 'down')).toBe(true);
      } finally {
        restoreRects();
        root.remove();
        window.getSelection()?.removeAllRanges();
      }
    });

    it('stays in history navigation when moving inside multiline messages and switches only from first/last line', () => {
      const ws = makeWs();
      const quickData = makeQuickData();
      quickData.data = {
        history: [],
        sessionHistory: {
          'my-session': ['newest line 1\nnewest line 2', 'older line 1\nolder line 2'],
        },
        commands: [],
        phrases: [],
      };
      render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={quickData as any} />);
      const input = screen.getByRole('textbox') as HTMLDivElement;

      input.textContent = 'my draft';
      fireEvent.input(input);
      placeCollapsedCaret(input.firstChild!, 8);

      // Step up from draft -> loads newest multiline item with caret at end (line 2)
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('newest line 1\nnewest line 2');

      // ArrowUp while still on line 2 must NOT switch to older item or break history state
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('newest line 1\nnewest line 2');

      // Simulate browser moving caret up to line 1, then pressing ArrowUp -> switches to older item
      placeCollapsedCaret(input.firstChild!, 3);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('older line 1\nolder line 2');

      // Simulate moving caret to line 1 of older item: ArrowDown on line 1 stays in older item
      placeCollapsedCaret(input.firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('older line 1\nolder line 2');

      // Move caret to line 2 of older item: ArrowDown returns to newest item, then draft
      placeCollapsedCaret(input.firstChild!, 'older line 1\nolder line 2'.length - 1);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('newest line 1\nnewest line 2');

      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('my draft');
    });

    it('navigates DOM multiline (<div> and <br>) and visually wrapped entries properly', () => {
      const ws = makeWs();
      const quickData = makeQuickData();
      quickData.data = {
        history: [],
        sessionHistory: {
          'my-session': ['latest wrapped long message content', 'previous'],
        },
        commands: [],
        phrases: [],
      };
      render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={quickData as any} />);
      const input = screen.getByRole('textbox') as HTMLDivElement;

      // <div> / <br> DOM structure in composer before leaving draft
      input.innerHTML = '<div>draft1</div><div>draft2</div>';
      placeCollapsedCaret(input.children[1].firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.innerHTML).toBe('<div>draft1</div><div>draft2</div>');

      placeCollapsedCaret(input.children[0].firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('latest wrapped long message content');

      // Visually wrapped recalled history entry via mocked client rects
      const restoreRects = mockRangeClientRects(function (this: Range) {
        const textNode = input.firstChild;
        const text = textNode?.textContent ?? '';
        if (!text.includes('latest wrapped')) return [] as unknown as DOMRectList;
        const start = this.startContainer === textNode ? this.startOffset : 0;
        const end = this.endContainer === textNode ? this.endOffset : text.length;
        if (this.collapsed) {
          return (start < 15 ? [makeRect(10, 26, 0)] : [makeRect(30, 46, 0)]) as unknown as DOMRectList;
        }
        const rects: DOMRect[] = [];
        if (start < 15 && end > 0) rects.push(makeRect(10, 26));
        if (end > 15) rects.push(makeRect(30, 46));
        return rects as unknown as DOMRectList;
      });
      try {
        // Caret on wrapped line 2 -> ArrowUp stays inside entry
        placeCollapsedCaret(input.firstChild!, 22);
        fireEvent.keyDown(input, { key: 'ArrowUp' });
        expect(input.textContent).toBe('latest wrapped long message content');

        // Caret on wrapped line 1 -> ArrowUp moves to older entry
        placeCollapsedCaret(input.firstChild!, 4);
        fireEvent.keyDown(input, { key: 'ArrowUp' });
        expect(input.textContent).toBe('previous');
      } finally {
        restoreRects();
      }
    });

    it('preserves independent edits on visited history items and keeps original draft and stored history intact', () => {
      const ws = makeWs();
      const quickData = makeQuickData();
      quickData.data = {
        history: [],
        sessionHistory: {
          'my-session': ['msg 0', 'msg 1'],
        },
        commands: [],
        phrases: [],
      };
      render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={quickData as any} />);
      const input = screen.getByRole('textbox') as HTMLDivElement;

      // Start with unsent draft
      input.textContent = 'original draft';
      fireEvent.input(input);
      placeCollapsedCaret(input.firstChild!, 'original draft'.length);

      // Navigate up to index 0, move caret left, and edit index 0
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('msg 0');
      fireEvent.keyDown(input, { key: 'ArrowLeft' });
      input.textContent = 'msg 0 edited';
      fireEvent.input(input);
      placeCollapsedCaret(input.firstChild!, 2);

      // Navigate up to index 1 and edit index 1
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('msg 1');
      input.textContent = 'msg 1 edited';
      fireEvent.input(input);
      placeCollapsedCaret(input.firstChild!, 2);

      // Navigate back down to index 0 -> preserves edit to index 0
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('msg 0 edited');

      // Navigate down to draft -> preserves untouched draft
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('original draft');

      // Navigate back up twice -> preserves BOTH edited index 0 and edited index 1
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('msg 0 edited');
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('msg 1 edited');

      // Underlying stored history was never mutated
      expect(quickData.data.sessionHistory['my-session']).toEqual(['msg 0', 'msg 1']);

      // Sending clears temporary navigation edits
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith(
        'send',
        expect.objectContaining({ sessionName: 'my-session', text: 'msg 1 edited' }),
      );
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('msg 0');
    });

    it('preserves trailing empty lines, consecutive blank lines (<br><br>, empty <div><br></div>), and omits sentinel single<br> during lossless edit round-trips', () => {
      // 1. Unit assertions for preserveEditingLines serializer vs normalized default
      const probe = document.createElement('div');
      probe.textContent = 'draft\n\n';
      expect(readComposerElementText(probe)).toBe('draft');
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('draft\n\n');

      probe.innerHTML = 'a<br><br>b';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('a\n\nb');

      probe.innerHTML = '<div>a</div><div><br></div><div>b</div>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('a\n\nb');

      probe.innerHTML = '<div>a</div><div><br></div>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('a\n');

      probe.innerHTML = 'single<br>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('single');

      probe.innerHTML = '<br>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('');

      // 2. Counterexample A & B + DOM blank-line & sentinel round-trips in rendered SessionControls
      const ws = makeWs();
      const quickData = makeQuickData();
      quickData.data = {
        history: [],
        sessionHistory: {
          'my-session': ['newest original', 'older original'],
        },
        commands: [],
        phrases: [],
      };
      render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={quickData as any} />);
      const input = screen.getByRole('textbox') as HTMLDivElement;

      // Counterexample B: unsent draft with trailing empty lines ('draft\n\n')
      input.textContent = 'draft\n\n';
      fireEvent.input(input);
      placeCollapsedCaret(input.firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('newest original');

      // Counterexample A: edit history[0] to have trailing empty lines ('newest edited\n\n')
      input.textContent = 'newest edited\n\n';
      fireEvent.input(input);
      placeCollapsedCaret(input.firstChild!, 3);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('older original');

      // Also test DOM empty block blank lines on history[1]: <div>x</div><div><br></div><div>y</div>
      input.innerHTML = '<div>x</div><div><br></div><div>y</div>';
      fireEvent.input(input);
      placeCollapsedCaret(input.children[0].firstChild!, 1);

      // Step down to 0 -> preserves 'newest edited\n\n'
      placeCollapsedCaret(input.children[2].firstChild!, 1);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('newest edited\n\n');

      // Step down to -1 -> preserves original draft 'draft\n\n'
      placeCollapsedCaret(input.firstChild!, 'newest edited\n\n'.length);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('draft\n\n');

      // Step back up to 0, then 1 -> preserves 'newest edited\n\n' and 'x\n\ny'
      placeCollapsedCaret(input.firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('newest edited\n\n');
      placeCollapsedCaret(input.firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('x\n\ny');

      // Consecutive <br><br> blank line round-trip on history[0]
      placeCollapsedCaret(input.firstChild!, input.firstChild!.textContent!.length);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      input.innerHTML = 'a<br><br>b';
      fireEvent.input(input);
      placeCollapsedCaret(input.childNodes[0], 1);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('x\n\ny');
      placeCollapsedCaret(input.firstChild!, input.firstChild!.textContent!.length);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('a\n\nb');

      // Positive control: single<br> sentinel does NOT inject a fake trailing newline
      input.innerHTML = 'single<br>';
      fireEvent.input(input);
      placeCollapsedCaret(input.childNodes[0], 3);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      placeCollapsedCaret(input.firstChild!, input.firstChild!.textContent!.length);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('single');

      // Stored history remains untouched and send resets temporary edits
      expect(quickData.data.sessionHistory['my-session']).toEqual(['newest original', 'older original']);
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith(
        'send',
        expect.objectContaining({ sessionName: 'my-session', text: 'single' }),
      );
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('newest original');
    });

    it('treats <br> inside nested inline wrappers as a real line break when followed in the same block while preserving block boundaries and trailing sentinel control', () => {
      // 1. Serializer parity across inline-wrapped <br> shapes
      const probe = document.createElement('div');
      probe.innerHTML = '<span>first<br></span>second';
      expect(readComposerElementText(probe)).toBe('first\nsecond');
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('first\nsecond');

      probe.innerHTML = '<b><i>first<br></i></b>second';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('first\nsecond');

      probe.innerHTML = '<div><span>a<br></span></div><div>b</div>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('a\nb');

      probe.innerHTML = '<div><b><i>a<br></i></b><span>b</span></div>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('a\nb');

      probe.innerHTML = '<span>a<br></span><br>b';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('a\n\nb');

      probe.innerHTML = '<span>single<br></span>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('single');

      probe.innerHTML = '<span>a<br></span><span></span>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('a');

      probe.innerHTML = '<b><i><br></i></b>';
      expect(readComposerElementText(probe, { preserveEditingLines: true })).toBe('');

      // 2. Rendered SessionControls round-trip + structural caret boundary checks
      const ws = makeWs();
      const quickData = makeQuickData();
      quickData.data = {
        history: [],
        sessionHistory: {
          'my-session': ['newest original', 'older original'],
        },
        commands: [],
        phrases: [],
      };
      render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'my-session' })} quickData={quickData as any} />);
      const input = screen.getByRole('textbox') as HTMLDivElement;

      // Recall history[0] and edit to <span>first<br></span>second
      input.textContent = 'draft';
      fireEvent.input(input);
      placeCollapsedCaret(input.firstChild!, 5);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('newest original');

      input.innerHTML = '<span>first<br></span>second';
      fireEvent.input(input);

      // Caret on line 1 ("first") + ArrowDown stays in composer; caret on line 2 ("second") + ArrowUp stays in composer
      placeCollapsedCaret(input.querySelector('span')!.firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.innerHTML).toContain('<span>first<br></span>second');

      placeCollapsedCaret(input.lastChild!, 3);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.innerHTML).toContain('<span>first<br></span>second');

      // ArrowUp from first line switches to history[1]
      placeCollapsedCaret(input.querySelector('span')!.firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('older original');

      // Edit history[1] with 2-level inline ancestors <b><i>alpha<br></i></b>beta
      input.innerHTML = '<b><i>alpha<br></i></b>beta';
      fireEvent.input(input);

      // Caret on last line -> ArrowDown back to history[0] preserves 'first\nsecond'
      placeCollapsedCaret(input.lastChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('first\nsecond');

      // ArrowUp back to history[1] preserves 'alpha\nbeta'
      placeCollapsedCaret(input.firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('alpha\nbeta');

      // Block-end inline <br> followed by next block does not inject extra blank line
      placeCollapsedCaret(input.firstChild!, 'alpha\nbeta'.length);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      input.innerHTML = '<div><span>block1<br></span></div><div>block2</div>';
      fireEvent.input(input);
      placeCollapsedCaret(input.children[0].querySelector('span')!.firstChild!, 2);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('alpha\nbeta');
      placeCollapsedCaret(input.firstChild!, 'alpha\nbeta'.length);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('block1\nblock2');

      // Positive control: inline-wrapped sentinel <span>single<br></span> still strips sentinel BR
      input.innerHTML = '<span>single<br></span>';
      fireEvent.input(input);
      placeCollapsedCaret(input.querySelector('span')!.firstChild!, 3);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      placeCollapsedCaret(input.firstChild!, 'alpha\nbeta'.length);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input.textContent).toBe('single');

      // Stored history remains untouched and send resets temporary edits
      expect(quickData.data.sessionHistory['my-session']).toEqual(['newest original', 'older original']);
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith(
        'send',
        expect.objectContaining({ sessionName: 'my-session', text: 'single' }),
      );
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('newest original');
    });

    it('clears temporary per-entry navigation edits on session switch and respects modifier/picker guards', () => {
      const ws = makeWs();
      const quickData = makeQuickData();
      quickData.data = {
        history: [],
        sessionHistory: {
          'sess-a': ['a0', 'a1'],
          'sess-b': ['b0', 'b1'],
        },
        commands: [],
        phrases: [],
      };
      const { rerender } = render(
        <SessionControls ws={ws as any} activeSession={makeSession({ name: 'sess-a' })} quickData={quickData as any} />,
      );
      const input = screen.getByRole('textbox') as HTMLDivElement;

      // Modifier keys never hijack history navigation
      input.textContent = 'draft';
      fireEvent.input(input);
      fireEvent.keyDown(input, { key: 'ArrowUp', shiftKey: true });
      fireEvent.keyDown(input, { key: 'ArrowUp', ctrlKey: true });
      fireEvent.keyDown(input, { key: 'ArrowUp', metaKey: true });
      fireEvent.keyDown(input, { key: 'ArrowUp', altKey: true });
      expect(input.textContent).toBe('draft');

      // Edit sess-a history[0]
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('a0');
      input.textContent = 'a0 edited';
      fireEvent.input(input);

      // Switch to sess-b then back to sess-a -> edits were cleared cleanly
      rerender(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'sess-b' })} quickData={quickData as any} />);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('b0');

      rerender(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'sess-a' })} quickData={quickData as any} />);
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(input.textContent).toBe('a0');
    });
  });

  it('keeps the @ picker open and searches files as soon as the user types', () => {
    render(<SessionControls ws={makeWs() as any} activeSession={makeSession()} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const getSelectionSpy = vi.spyOn(window, 'getSelection').mockImplementation(() => ({
      anchorOffset: input.textContent?.length ?? 0,
    }) as any);

    input.textContent = '@';
    fireEvent.input(input);
    expect(screen.getByText('files')).toBeDefined();

    input.textContent = '@hello';
    fireEvent.input(input);
    // The chooser is gone, but the picker stays open searching for `hello` —
    // previously this closed the picker and the user had to reopen it and pick
    // "files" by hand before any search happened.
    expect(screen.queryByText('agents')).toBeNull();
    const search = screen.getByTestId('at-picker-search');
    expect(search.getAttribute('data-query')).toBe('hello');

    getSelectionSpy.mockRestore();
  });

  it('does not send immediately after selecting agent and mode; sends an orchestration prompt to the current session after further editing', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const getSelectionSpy = vi.spyOn(window, 'getSelection').mockImplementation(() => ({
      anchorOffset: input.textContent?.length ?? 0,
    }) as any);

    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('agents'));
    fireEvent.click(screen.getByText('w1'));
    expect(screen.getByText('chip_label')).toBeDefined();
    expect(input.textContent).toBe('');

    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });
    input.textContent = 'please review';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'deck_my-project_brain',
      text: expect.stringContaining('You are the current session orchestrator for an agent delegation.'),
    }));
    const sent = gatherSendCalls(ws).at(-1)!;
    expect(sent.text).toContain('Target ID (pass directly to send_message; do not look it up): deck_sub_w1');
    expect(sent.text).toContain('Task: please review');
    expect(sent.text).toContain('Prepare one concise, self-contained brief from the current context');
    expect(sent.text).toContain('Do not forward the raw task alone.');
    expect(sent.text).toContain('send_message(target="deck_sub_w1", reply=true)');
    expect(sent.text).toContain('imcodes send --reply "deck_sub_w1"');
    expect(sent).not.toHaveProperty('delegateTarget');

    getSelectionSpy.mockRestore();
  });

  it('inserts session-name-based token even when display label has spaces', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_worker-alpha', type: 'codex', label: 'Worker Alpha', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const getSelectionSpy = vi.spyOn(window, 'getSelection').mockImplementation(() => ({
      anchorOffset: input.textContent?.length ?? 0,
    }) as any);

    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('agents'));
    fireEvent.click(screen.getByText('Worker Alpha'));

    // Agent delegation is shown as a separate chip, not a P2P token in the input.
    expect(input.textContent).toBe('');
    expect(screen.getByText('chip_label')).toBeDefined();
    getSelectionSpy.mockRestore();
  });

  it('shows the selected mode in the inserted label for single-agent mentions', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const getSelectionSpy = vi.spyOn(window, 'getSelection').mockImplementation(() => ({
      anchorOffset: input.textContent?.length ?? 0,
    }) as any);

    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('agents'));
    fireEvent.click(screen.getByText('w1'));

    expect(input.textContent).toBe('');
    expect(screen.queryByText('discuss')).toBeNull();
    expect(screen.getByText('chip_label')).toBeDefined();
    getSelectionSpy.mockRestore();
  });

  it('@@ opens the Team dropdown (combos/workflows) and strips the trigger, keeping the topic', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'audit this module @@';
    fireEvent.input(input);
    // The @@ trigger is stripped; the preceding text is kept as the discussion topic.
    expect(input.textContent).toBe('audit this module ');
    // The Team dropdown (combos/workflows) opens — not the single-agent picker.
    expect(screen.getByTestId('p2p-dropdown-tab-combos')).toBeDefined();
  });

  it('selecting agents from the picker asks the current session to orchestrate delegation instead of direct target dispatch', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const getSelectionSpy = vi.spyOn(window, 'getSelection').mockImplementation(() => ({
      anchorOffset: input.textContent?.length ?? 0,
    }) as any);

    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('agents'));
    fireEvent.click(screen.getByText('w1'));

    input.textContent = 'please review';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    const sent = gatherSendCalls(ws).at(-1)!;
    expect(sent).toMatchObject({
      sessionName: 'deck_my-project_brain',
    });
    expect(sent.text).toContain('You are the current session orchestrator for an agent delegation.');
    expect(sent.text).toContain('Target label: w1');
    expect(sent.text).toContain('Target ID (pass directly to send_message; do not look it up): deck_sub_w1');
    expect(sent.text).toContain('Task: please review');
    expect(sent.text).not.toContain('Quick Audit cycle after each delegated reply:');
    expect(sent.text).not.toContain('<!-- IMCODES_AUTOMATIC_AUDIT:');
    expect(sent).toHaveProperty('text');
    expect(sent).not.toHaveProperty('delegateTarget');
    expect(sent).not.toHaveProperty('p2pAtTargets');

    getSelectionSpy.mockRestore();
  });

  it('blocks empty delegated tasks with a delegation warning', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('agents'));
    fireEvent.click(screen.getByText('w1'));
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(screen.getByText('warning_empty_task')).toBeDefined();
    expect(ws.sendSessionCommand).not.toHaveBeenCalledWith('send', expect.anything());
  });

  it('blocks legacy P2P control tokens while an agent delegation is pending', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('agents'));
    fireEvent.click(screen.getByText('w1'));
    input.textContent = '@@all(audit) please review';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(screen.getByText('warning_p2p_tokens')).toBeDefined();
    expect(ws.sendSessionCommand).not.toHaveBeenCalledWith('send', expect.anything());
  });

  it('blocks delegated session control commands without local-canceling the origin', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'deck_my-project_brain',
          project: 'my-project',
          role: 'brain',
          label: 'brain',
          state: 'running',
        })}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('agents'));
    fireEvent.click(screen.getByText('w1'));

    input.textContent = '/stop';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(screen.getByText('warning_control_command')).toBeDefined();
    expect(gatherSendCalls(ws)).toHaveLength(0);
    expect(gatherCancelCalls(ws)).toHaveLength(0);
  });

  it('manual @@label(mode) text sends p2pAtTargets when exactly one target resolves', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_plan', type: 'codex', label: 'plan', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '@@plan(Audit) check this';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'deck_my-project_brain',
      text: 'check this',
      p2pAtTargets: [
        { session: 'deck_sub_plan', mode: 'audit' },
      ],
    }));
  });

  it('manual @@label(mode) text sends p2pAtTargets when multiple targets resolve', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={mainSession}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_plan', type: 'codex', label: 'plan', state: 'idle', parentSession: 'deck_my-project_brain' },
          { sessionName: 'deck_sub_planx', type: 'codex', label: 'planx', state: 'idle', parentSession: 'deck_my-project_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '@@plan(Audit) @@planx(Audit) compare';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'deck_my-project_brain',
      text: 'compare',
      p2pAtTargets: [
        { session: 'deck_sub_plan', mode: 'audit' },
        { session: 'deck_sub_planx', mode: 'audit' },
      ],
    }));
  });

  it('when active session is a sub-session, agent picker still shows same-root peers', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={subSession('deck_sub_w2', 'w2')}
        quickData={makeQuickData() as any}
        sessions={[mainSession]}
        subSessions={[
          { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
          { sessionName: 'deck_sub_w2', type: 'codex', label: 'w2', state: 'idle', parentSession: 'deck_my-project_brain' },
          { sessionName: 'deck_sub_other', type: 'codex', label: 'other', state: 'idle', parentSession: 'deck_other_brain' },
        ]}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    const getSelectionSpy = vi.spyOn(window, 'getSelection').mockImplementation(() => ({
      anchorOffset: input.textContent?.length ?? 0,
    }) as any);

    input.textContent = '@';
    fireEvent.input(input);
    fireEvent.click(screen.getByText('agents'));

    expect(screen.getByText('brain')).toBeDefined();
    expect(screen.getByText('w1')).toBeDefined();
    expect(screen.getByRole('button', { name: 'w2' })).toBeDefined();
    expect(screen.queryByText('other')).toBeNull();

    getSelectionSpy.mockRestore();
  });

  // ── File upload tests ─────────────────────────────────────────────────────

  it('shows upload button in compact card composer when serverId is provided', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession()}
        quickData={makeQuickData() as any}
        serverId="srv-1"
        compact
      />,
    );
    expect(screen.getByTitle('upload_file')).toBeDefined();
  });

  it('shows upload button in regular chat composer when serverId is provided', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession()}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );
    expect(screen.getByTitle('upload_file')).toBeDefined();
  });

  it('does not show desktop paste-upload hint in compact card composer', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession()}
        quickData={makeQuickData() as any}
        compact
      />,
    );
    expect(document.querySelector('.controls-input')?.getAttribute('data-placeholder')).toBe('Send to my-project…');
  });

  it('keeps normal plain-text paste inline for short clipboard content', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession()}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    fireEvent.paste(input, {
      clipboardData: {
        getData: (type: string) => type === 'text/plain' ? 'short inline paste' : '',
      },
    });

    expect(execCommandMock).toHaveBeenCalledWith('insertText', false, 'short inline paste');
    expect(input.textContent).toBe('short inline paste');
    expect(uploadFileMock).not.toHaveBeenCalled();
  });

  it('converts pasted [RemoteDesktop: <name> | id=<id>] citations to ^^(<id>)-(<name>) in the composer', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession()}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    fireEvent.paste(input, {
      clipboardData: {
        getData: (type: string) => (
          type === 'text/plain'
            ? 'Check [RemoteDesktop: 211 | id=9535523706] and [RemoteDesktop: Host (win) | id=5338050480]'
            : ''
        ),
      },
    });

    expect(execCommandMock).toHaveBeenCalledWith(
      'insertText',
      false,
      'Check ^^(9535523706)-(211) and ^^(5338050480)-(Host (win))',
    );
    expect(input.textContent).toBe('Check ^^(9535523706)-(211) and ^^(5338050480)-(Host (win))');
    expect(uploadFileMock).not.toHaveBeenCalled();
  });

  it('converts pasted [RemoteDesktop: <name> | id=<id>] with unmatched parens and Markdown punctuation into round-trippable ^^(<id>)-(<name>)', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession()}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    fireEvent.paste(input, {
      clipboardData: {
        getData: (type: string) => (
          type === 'text/plain'
            ? 'Run on [RemoteDesktop: Host (west *prod* | id=9535523706] and [RemoteDesktop: legacy-alias | id=legacy-alias]'
            : ''
        ),
      },
    });

    expect(execCommandMock).toHaveBeenCalledWith(
      'insertText',
      false,
      'Run on ^^(9535523706)-(Host \uFF08west *prod*) and ^^(legacy-alias)',
    );
    expect(input.textContent).toBe('Run on ^^(9535523706)-(Host \uFF08west *prod*) and ^^(legacy-alias)');
  });

  it('uploads dropped files through the same composer attachment path as paste', async () => {
    uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/dropped-image.png' } });
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession()}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    const droppedFile = new File(['png'], 'dropped-image.png', { type: 'image/png' });
    const dataTransfer = {
      files: [droppedFile],
      types: ['Files'],
      dropEffect: 'none',
    };

    fireEvent.dragEnter(input, { dataTransfer });
    expect(input.classList.contains('controls-input-file-drag-over')).toBe(true);
    expect(dataTransfer.dropEffect).toBe('copy');

    fireEvent.drop(input, { dataTransfer });

    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));
    expect(uploadFileMock.mock.calls[0]?.[0]).toBe('srv-1');
    expect(uploadFileMock.mock.calls[0]?.[1]).toBe(droppedFile);
    await waitFor(() => {
      expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
      expect(document.querySelector('.attachment-badge-name')?.textContent).toBe('dropped-image.png');
    });
    expect(input.classList.contains('controls-input-file-drag-over')).toBe(false);
  });

  it('uploads files dropped anywhere in the session drop target with a visible overlay', async () => {
    uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/session-drop.pdf' } });
    function Harness() {
      const dropTargetRef = useRef<HTMLDivElement>(null);
      return (
        <div ref={dropTargetRef} data-testid="session-drop-target">
          <div data-testid="session-body">chat body</div>
          <SessionControls
            ws={makeWs() as any}
            activeSession={makeSession()}
            quickData={makeQuickData() as any}
            serverId="srv-1"
            fileDropTargetRef={dropTargetRef}
          />
        </div>
      );
    }

    render(<Harness />);

    const target = screen.getByTestId('session-drop-target') as HTMLDivElement;
    const droppedFile = new File(['pdf'], 'session-drop.pdf', { type: 'application/pdf' });
    const dataTransfer = {
      files: [droppedFile],
      types: ['Files'],
      dropEffect: 'none',
    };

    fireEvent.dragEnter(target, { dataTransfer });

    expect(document.querySelector('.session-file-drop-overlay')).toBeTruthy();
    expect(document.querySelector('.session-file-drop-title')?.textContent).toBe('Drop files to upload');
    expect(dataTransfer.dropEffect).toBe('copy');

    fireEvent.drop(target, { dataTransfer });

    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));
    expect(uploadFileMock.mock.calls[0]?.[0]).toBe('srv-1');
    expect(uploadFileMock.mock.calls[0]?.[1]).toBe(droppedFile);
    await waitFor(() => expect(document.querySelector('.session-file-drop-overlay')).toBeFalsy());
  });

  it('converts oversized plain-text paste into an attachment upload', async () => {
    uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/pasted-text.txt' } });
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    const longText = 'x'.repeat(13000);
    fireEvent.paste(input, {
      clipboardData: {
        getData: (type: string) => type === 'text/plain' ? longText : '',
      },
    });

    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));
    const uploadedFile = uploadFileMock.mock.calls[0]?.[1] as File;
    expect(uploadedFile).toBeInstanceOf(File);
    expect(uploadedFile.name).toMatch(/^pasted-text-.*\.txt$/);
    expect(await readBlobText(uploadedFile)).toBe(longText);
    expect(execCommandMock).not.toHaveBeenCalled();
    expect(input.textContent).toBe('');
    await waitFor(() => {
      expect(document.querySelector('.attachment-badge-name')?.textContent).toMatch(/^pasted-text-.*\.txt$/);
    });

    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    // R3 v2 PR-ρ/υ — attachment text-prefix keeps the short tag and
    // maps it to the full daemon path so the LLM can open the file.
    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: '#1:(/tmp/pasted-text.txt)',
    });
  });

  describe('voice notepad send', () => {
    // Its own session name: a failed upload deliberately stays in the
    // composer's module-level upload list, which is keyed by session, and must
    // not leak into the upload tests that use 'my-session'.
    const SESSION = 'notepad-session';
    beforeEach(resetPendingUploadRecoveryForTests);

    function renderForNotepad(ws: ReturnType<typeof makeWs>) {
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: SESSION })}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      fireEvent.click(screen.getByTitle('voice_input'));
    }

    function reviewedNotepad(transcript: string) {
      const onAccepted = vi.fn();
      voiceOverlayMock.notepad = { instruction: 'Summarize it', transcript, onAccepted };
      voiceOverlayMock.result = null;
      return onAccepted;
    }

    it('sends a transcript at the inline limit as one ordinary message to its own session', async () => {
      const ws = makeWs();
      renderForNotepad(ws);
      const transcript = 'x'.repeat(INLINE_PASTE_TEXT_CHAR_LIMIT);
      const onAccepted = reviewedNotepad(transcript);

      fireEvent.click(screen.getByText('voice-notepad-send'));
      await expect(voiceOverlayMock.result).resolves.toBe('accepted');

      expect(uploadFileMock).not.toHaveBeenCalled();
      expectSendPayload(ws, {
        sessionName: SESSION,
        text: `Summarize it\n\nnotepad_transcript_label\n\n${transcript}`,
      });
      expect(onAccepted).toHaveBeenCalledTimes(1);
    });

    it('uploads a longer transcript as Markdown and sends the instruction referencing that file', async () => {
      uploadFileMock.mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/voice-notepad.md' } });
      const ws = makeWs();
      renderForNotepad(ws);
      const transcript = 'y'.repeat(INLINE_PASTE_TEXT_CHAR_LIMIT + 1);
      const onAccepted = reviewedNotepad(transcript);

      fireEvent.click(screen.getByText('voice-notepad-send'));
      await expect(voiceOverlayMock.result).resolves.toBe('accepted');

      expect(uploadFileMock).toHaveBeenCalledTimes(1);
      expect(uploadFileMock.mock.calls[0]?.[0]).toBe('srv-1');
      const uploaded = uploadFileMock.mock.calls[0]?.[1] as File;
      expect(uploaded.name).toMatch(/^voice-notepad-.*\.md$/);
      expect(await readBlobText(uploaded)).toBe(transcript);
      // The transcript itself never rides in the message: only its reference.
      expectSendPayload(ws, {
        sessionName: SESSION,
        text: `#1:(/tmp/voice-notepad.md) Summarize it\n\nTranscript attached as ${uploaded.name}`,
      });
      expect(gatherSendCalls(ws).some((call) => String((call as { text?: unknown }).text).includes(transcript)))
        .toBe(false);
      expect(onAccepted).toHaveBeenCalledTimes(1);
    });

    it('sends nothing and reports failure when the transcript upload fails', async () => {
      uploadFileMock.mockRejectedValueOnce(new Error('network down'));
      const ws = makeWs();
      renderForNotepad(ws);
      const onAccepted = reviewedNotepad('z'.repeat(INLINE_PASTE_TEXT_CHAR_LIMIT + 1));

      fireEvent.click(screen.getByText('voice-notepad-send'));
      await expect(voiceOverlayMock.result).resolves.toBe('rejected');
      expect(gatherSendCalls(ws)).toHaveLength(0);
      expect(onAccepted).not.toHaveBeenCalled();
    });

    it('binds the notepad draft to the session it was opened from, main and sub-sessions alike', () => {
      render(
        <SessionControls
          ws={makeWs() as any}
          activeSession={makeSession({ name: SESSION })}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      expect(voiceOverlayMock.props?.draftScope).toBe(`srv-1:session:${SESSION}`);
      expect(voiceOverlayMock.props?.sessionLabel).toBeTruthy();

      cleanup();
      render(
        <SessionControls
          ws={makeWs() as any}
          activeSession={makeSession({ name: 'deck_sub_worker' })}
          subSessionId="worker-1"
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      expect(voiceOverlayMock.props?.draftScope).toBe('srv-1:sub:worker-1');
    });

    // Another file still uploading makes the composer refuse a send, leaving
    // the notepad's uploaded transcript behind: the realistic way it outlives
    // the attempt that uploaded it.
    async function openNotepadWithAnUploadInFlight(ws: ReturnType<typeof makeWs>) {
      let failSlowUpload!: (error: Error) => void;
      uploadFileMock.mockImplementationOnce(() => new Promise((_resolve, reject) => {
        failSlowUpload = reject;
      }));
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: SESSION })}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      fireEvent.paste(screen.getByRole('textbox'), {
        clipboardData: {
          files: [new File(['slow'], 'slow.txt', { type: 'text/plain' })],
          getData: () => '',
        },
      });
      await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByTitle('voice_input'));
      // Dismiss the failed upload so the next send can use the retained notepad.
      return async () => {
        await act(async () => {
          failSlowUpload(new Error('slow upload failed'));
          await Promise.resolve();
        });
        fireEvent.click(screen.getByRole('button', { name: /dismiss_failure: slow\.txt/ }));
      };
    }

    async function sendNotepad(transcript: string) {
      reviewedNotepad(transcript);
      fireEvent.click(screen.getByText('voice-notepad-send'));
      return voiceOverlayMock.result;
    }

    function attachedNames(): string[] {
      return Array.from(document.querySelectorAll('.attachment-badge-name')).map((node) => node.textContent ?? '');
    }

    function notepadUploads(): File[] {
      return uploadFileMock.mock.calls
        .map((call) => call[1] as File)
        .filter((file) => /^voice-notepad-.*\.md$/.test(file.name));
    }

    it('reuses the uploaded transcript when the same notepad is sent again', async () => {
      const ws = makeWs();
      const unblock = await openNotepadWithAnUploadInFlight(ws);
      uploadFileMock.mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/notepad-a.md' } });
      const transcript = 'q'.repeat(INLINE_PASTE_TEXT_CHAR_LIMIT + 1);

      await expect(sendNotepad(transcript)).resolves.toBe('rejected');
      await unblock();
      await expect(sendNotepad(transcript)).resolves.toBe('accepted');

      expect(notepadUploads()).toHaveLength(1);
      expectLastSendPayload(ws, {
        sessionName: SESSION,
        text: `#1:(/tmp/notepad-a.md) Summarize it\n\nTranscript attached as ${notepadUploads()[0]!.name}`,
      });
    });

    it('replaces the uploaded transcript when the notepad was edited, never sending both', async () => {
      const ws = makeWs();
      const unblock = await openNotepadWithAnUploadInFlight(ws);
      uploadFileMock
        .mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/notepad-a.md' } })
        .mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/notepad-b.md' } });

      await expect(sendNotepad('a'.repeat(INLINE_PASTE_TEXT_CHAR_LIMIT + 1))).resolves.toBe('rejected');
      await unblock();
      await expect(sendNotepad('b'.repeat(INLINE_PASTE_TEXT_CHAR_LIMIT + 1))).resolves.toBe('accepted');

      expect(notepadUploads()).toHaveLength(2);
      expect(deleteAttachmentMock).toHaveBeenCalledWith('srv-1', 'notepad-a.md');
      expectLastSendPayload(ws, {
        sessionName: SESSION,
        text: `#1:(/tmp/notepad-b.md) Summarize it\n\nTranscript attached as ${notepadUploads()[1]!.name}`,
      });
    });

    it('drops the uploaded transcript when the edited notepad is now short enough to go inline', async () => {
      const ws = makeWs();
      const unblock = await openNotepadWithAnUploadInFlight(ws);
      uploadFileMock.mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/notepad-a.md' } });

      await expect(sendNotepad('a'.repeat(INLINE_PASTE_TEXT_CHAR_LIMIT + 1))).resolves.toBe('rejected');
      await unblock();
      await expect(sendNotepad('short now')).resolves.toBe('accepted');

      expect(deleteAttachmentMock).toHaveBeenCalledWith('srv-1', 'notepad-a.md');
      expectLastSendPayload(ws, {
        sessionName: SESSION,
        text: 'Summarize it\n\nnotepad_transcript_label\n\nshort now',
      });
    });

    it('removes the uploaded transcript from the composer when the overlay closes without sending', async () => {
      const ws = makeWs();
      await openNotepadWithAnUploadInFlight(ws);
      uploadFileMock.mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/notepad-a.md' } });

      await expect(sendNotepad('a'.repeat(INLINE_PASTE_TEXT_CHAR_LIMIT + 1))).resolves.toBe('rejected');
      await waitFor(() => expect(attachedNames()).toContain(notepadUploads()[0]!.name));
      fireEvent.click(screen.getByText('voice-overlay-close'));

      await waitFor(() => expect(attachedNames()).not.toContain(notepadUploads()[0]!.name));
      expect(deleteAttachmentMock).toHaveBeenCalledWith('srv-1', 'notepad-a.md');
      expect(gatherSendCalls(ws)).toHaveLength(0);
    });

    it('marks the voice button while an unfinished notepad is saved for this session', () => {
      localStorage.setItem(voiceNotepadDraftKey(`srv-1:session:${SESSION}`), JSON.stringify({
        version: 1,
        scope: `srv-1:session:${SESSION}`,
        text: 'left over',
        segments: [],
        startedAt: 1,
        updatedAt: 2,
      }));
      render(
        <SessionControls
          ws={makeWs() as any}
          activeSession={makeSession({ name: SESSION })}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      const button = screen.getByTitle('notepad_draft_indicator');
      expect(button.getAttribute('data-notepad-draft')).toBe('true');
    });
  });

  /*
   * R3 v2 PR-ρ — User feedback: "上传或者文件的时候, 要增加个 id-[number]
   * 的功能, 方便发文字的时候引用那个文件" + "id 还是原来的 id 只是加一
   * 个下划线和数字, 每次上传递增. 发送后从1重新开始. #1图片 #2图片
   * 这样 llm 可以快速理解并引用图片". Each composer attachment now
   * carries a sequential `seq` (1, 2, 3, ...) surfaced as a `#N`
   * prefix in the badge AND folded into the send-payload text as
   * `#N:(full path)` so the LLM can resolve each short reference to
   * an actual readable file path. Counter resets on send (the
   * attachments array is wiped by `clearComposer`).
   */
  it('R3 v2 PR-ρ/υ — multi-attachment uploads get sequential #N tags + full-path text references', async () => {
    let nextDaemonPath = '/tmp/file-a.png';
    uploadFileMock.mockImplementation(async () => ({ attachment: { daemonPath: nextDaemonPath } }));
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    // Upload via paste — same code path as the file input but the
    // ClipboardEvent lets us deliver fresh File objects on each call
    // without re-defining a non-configurable `files` property on the
    // hidden file input.
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();

    const fileA = new File(['aaa'], 'screenshot.png', { type: 'image/png' });
    fireEvent.paste(input, {
      clipboardData: {
        files: [fileA],
        getData: () => '',
      },
    });
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
    });

    nextDaemonPath = '/tmp/file-b.png';
    const fileB = new File(['bbb'], 'logs.txt', { type: 'text/plain' });
    fireEvent.paste(input, {
      clipboardData: {
        files: [fileB],
        getData: () => '',
      },
    });
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(2));
    await waitFor(() => {
      expect(screen.getByTestId('attachment-tag-2').textContent).toBe('#2');
    });

    input.textContent = 'compare #1 and #2';
    fireEvent.input(input);

    // Send → text should carry both #N:(full path) references in upload order.
    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: '#1:(/tmp/file-a.png) #2:(/tmp/file-b.png) compare #1 and #2',
    });

    // After send the attachments array is wiped → counter naturally resets.
    await waitFor(() => {
      expect(screen.queryByTestId('attachment-tag-1')).toBeNull();
    });
    nextDaemonPath = '/tmp/file-c.png';
    const fileC = new File(['ccc'], 'next.md', { type: 'text/markdown' });
    fireEvent.paste(input, {
      clipboardData: {
        files: [fileC],
        getData: () => '',
      },
    });
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(3));
    await waitFor(() => {
      expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
    });
  });

  it('sends the current attachment snapshot through the voice composer path', async () => {
    uploadFileMock.mockResolvedValue({ attachment: { id: 'f670d9589bc3d1b2647a7cd4a98efdeb', daemonPath: '/tmp/voice-proof.png' } });
    const ws = makeWs();
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'voice-attachment-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-voice"
        onSend={onSend}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    fireEvent.paste(input, {
      clipboardData: {
        files: [new File(['voice'], 'voice-proof.png', { type: 'image/png' })],
        getData: () => '',
      },
    });
    await waitFor(() => expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1'));

    fireEvent.click(screen.getByTitle('voice_input'));
    fireEvent.click(screen.getByText('voice-overlay-send'));

    expectSendPayload(ws, {
      sessionName: 'voice-attachment-session',
      text: '#1:(/tmp/voice-proof.png) voice combo message',
    });
    expect(onSend).toHaveBeenCalledWith(
      'voice-attachment-session',
      '#1:(/tmp/voice-proof.png) voice combo message',
      expect.objectContaining({
        attachments: [expect.objectContaining({
          id: 'f670d9589bc3d1b2647a7cd4a98efdeb',
          daemonPath: '/tmp/voice-proof.png',
        })],
      }),
    );
    expect(screen.queryByTestId('attachment-tag-1')).toBeNull();
    expect(screen.queryByText('voice-overlay-send')).toBeNull();
  });

  it('keeps voice text and uploaded attachments retryable while another upload is active', async () => {
    let resolveSecondUpload!: (value: { attachment: { daemonPath: string } }) => void;
    uploadFileMock
      .mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/voice-ready.png' } })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecondUpload = resolve; }));
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'voice-upload-active' })}
        quickData={makeQuickData() as any}
        serverId="srv-voice"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    fireEvent.paste(input, {
      clipboardData: { files: [new File(['ready'], 'ready.png', { type: 'image/png' })], getData: () => '' },
    });
    await waitFor(() => expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1'));
    fireEvent.paste(input, {
      clipboardData: { files: [new File(['pending'], 'pending.png', { type: 'image/png' })], getData: () => '' },
    });
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByTitle('voice_input'));
    fireEvent.click(screen.getByText('voice-overlay-send'));

    expect(gatherSendCalls(ws)).toHaveLength(0);
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
    expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
    resolveSecondUpload({ attachment: { daemonPath: '/tmp/voice-pending.png' } });
  });

  it('keeps the voice transcript open when the active session disappears before payload construction', () => {
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'voice-session-removed' })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByTitle('voice_input'));
    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={null}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByText('voice-overlay-send'));

    expect(gatherSendCalls(ws)).toHaveLength(0);
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
  });

  it('keeps the voice transcript and attachment snapshot after a synchronous local send rejection', async () => {
    const sessionName = 'voice-local-rejection';
    sessionStorage.setItem(`rcc_draft_attachments_session:${sessionName}`, JSON.stringify([{
      path: '/tmp/voice-retry.png',
      name: 'voice-retry.png',
      seq: 1,
    }]));
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementationOnce(() => { throw new Error('local voice send failed'); });
    const onSend = vi.fn();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: sessionName })}
        quickData={makeQuickData() as any}
        onSend={onSend}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1'));

    fireEvent.click(screen.getByTitle('voice_input'));
    fireEvent.click(screen.getByText('voice-overlay-send'));

    expect(onSend).toHaveBeenCalledWith(
      sessionName,
      '#1:(/tmp/voice-retry.png) voice combo message',
      expect.objectContaining({ localFailure: 'local voice send failed' }),
    );
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
    expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
  });

  it('keeps a voice combo retryable when confirmation is cancelled', async () => {
    const ws = makeWs();
    const { dialog } = await openVoiceComboConfirmation(ws, 'voice-combo-cancel');

    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
    expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
    expect(gatherSendCalls(ws)).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole('button', { name: /^cancel$/i }));

    expect(screen.queryByText('combo_send_confirm_title')).toBeNull();
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
    expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
    expect(gatherSendCalls(ws)).toHaveLength(0);
  });

  it('closes a confirmed voice combo exactly once and cannot resend its old transcript', async () => {
    const ws = makeWs();
    const { attachmentPath, dialog, onSend } = await openVoiceComboConfirmation(ws, 'voice-combo-success');
    const confirm = within(dialog).getByRole('button', { name: /^send$/i });

    fireEvent.click(confirm);
    fireEvent.click(confirm);

    expectLastSendPayload(ws, {
      sessionName: 'voice-combo-success',
      text: `#1:(${attachmentPath}) voice combo message`,
      p2pMode: 'audit>review>plan',
    });
    expect(gatherSendCalls(ws)).toHaveLength(1);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('voice-overlay-send')).toBeNull();
    expect(screen.queryByTestId('attachment-tag-1')).toBeNull();
  });

  it('retains a voice combo and attachments when confirmed local send rejects', async () => {
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementationOnce(() => { throw new Error('confirmed voice combo failed'); });
    const { dialog, onSend } = await openVoiceComboConfirmation(ws, 'voice-combo-reject');

    fireEvent.click(within(dialog).getByRole('button', { name: /^send$/i }));

    expect(onSend).toHaveBeenCalledWith(
      'voice-combo-reject',
      expect.stringContaining('voice combo message'),
      expect.objectContaining({ localFailure: 'confirmed voice combo failed' }),
    );
    expect(screen.getByText('voice-overlay-send')).toBeTruthy();
    expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
  });

  it('renders independent progress rows for a concurrent multi-file upload batch', async () => {
    type UploadResolver = (value: { attachment: { daemonPath: string } }) => void;
    const pendingUploads: Array<{
      file: File;
      onProgress?: (pct: number) => void;
      resolve: UploadResolver;
    }> = [];
    uploadFileMock.mockImplementation((_serverId: string, file: File, onProgress?: (pct: number) => void) => (
      new Promise<{ attachment: { daemonPath: string } }>((resolve) => {
        pendingUploads.push({ file, onProgress, resolve });
      })
    ));
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    const alpha = new File(['aaa'], 'alpha.txt', { type: 'text/plain' });
    const beta = new File(['bbb'], 'beta.txt', { type: 'text/plain' });
    fireEvent.paste(input, {
      clipboardData: {
        files: [alpha, beta],
        getData: () => '',
      },
    });

    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(2));
    expect(pendingUploads.map((entry) => entry.file.name)).toEqual(['alpha.txt', 'beta.txt']);
    expect(screen.queryByText('Measuring speed')).toBeNull();
    expect(screen.queryByText('Calculating ETA')).toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 300));
    await act(async () => {
      pendingUploads[0].onProgress?.(24);
      pendingUploads[1].onProgress?.(68);
      pendingUploads[0].onProgress?.(12);
    });

    const rows = screen.getAllByTestId('composer-upload-row');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('alpha.txt')).toBeDefined();
    expect(within(rows[1]).getByText('beta.txt')).toBeDefined();
    const transportBadges = screen.getAllByTestId('composer-upload-transport');
    expect(transportBadges.map((node) => node.textContent)).toEqual([
      'relay',
      'relay',
    ]);
    expect(transportBadges.every((node) => (
      node.getAttribute('data-transport') === 'relay'
      && node.classList.contains('composer-upload-transport-relay')
    ))).toBe(true);
    expect(rows.every((row) => (
      row.getAttribute('data-transport') === 'relay'
      && row.classList.contains('composer-upload-row-relay')
    ))).toBe(true);
    const progressBars = screen.getAllByRole('progressbar');
    expect(progressBars.map((bar) => bar.getAttribute('aria-valuenow'))).toEqual(['24', '68']);
    expect(progressBars.every((bar) => bar.classList.contains('composer-upload-progress-track'))).toBe(true);
    const stats = screen.getAllByTestId('composer-upload-stats');
    expect(stats).toHaveLength(2);
    expect(stats[0].textContent).toContain('/s');
    expect(stats[0].textContent).toContain('Elapsed');
    expect(stats[0].textContent).toContain('ETA');

    await act(async () => {
      pendingUploads[1].resolve({ attachment: { daemonPath: '/tmp/beta.txt' } });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getAllByRole('progressbar').map((bar) => bar.getAttribute('aria-valuenow'))).toEqual(['24', '100']);
    });
    expect(screen.getByRole('button', { name: 'Stop uploading alpha.txt' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Stop uploading beta.txt' })).toBeNull();

    await act(async () => {
      pendingUploads[0].resolve({ attachment: { daemonPath: '/tmp/alpha.txt' } });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryAllByTestId('composer-upload-row')).toHaveLength(0);
      expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1');
      expect(screen.getByTestId('attachment-tag-2').textContent).toBe('#2');
    });
    const badges = document.querySelectorAll('.attachment-badge');
    expect(badges[0].querySelector('.attachment-badge-name')?.textContent).toBe('alpha.txt');
    expect(badges[1].querySelector('.attachment-badge-name')?.textContent).toBe('beta.txt');
  });

  it('disables sending while an attachment upload is still in flight', async () => {
    let resolveUpload: ((value: { attachment: { daemonPath: string } }) => void) | null = null;
    uploadFileMock.mockImplementation(() => new Promise((resolve) => {
      resolveUpload = resolve;
    }));
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'send after upload';
    fireEvent.input(input);
    fireEvent.paste(input, {
      clipboardData: {
        files: [new File(['aaa'], 'pending.txt', { type: 'text/plain' })],
        getData: () => '',
      },
    });

    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));
    const sendBtn = screen.getByRole('button', { name: /send/i }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);
    fireEvent.click(sendBtn);
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();

    await act(async () => {
      resolveUpload?.({ attachment: { daemonPath: '/tmp/pending.txt' } });
      await Promise.resolve();
    });

    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    fireEvent.click(sendBtn);
    expectSendPayload(ws, {
      sessionName: 'my-session',
      text: '#1:(/tmp/pending.txt) send after upload',
    });
  });

  it('requires confirmation before stopping an upload and aborts without showing a failure', async () => {
    let observedSignal: AbortSignal | undefined;
    uploadFileMock.mockImplementation((_serverId, _file, _onProgress, _clientUploadId, signal: AbortSignal) => {
      observedSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const error = new Error('upload_canceled');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    });
    const confirmSpy = vi.spyOn(window, 'confirm');
    try {
      render(
        <SessionControls
          ws={makeWs() as any}
          activeSession={makeSession({ name: 'my-session' })}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );

      const input = screen.getByRole('textbox');
      fireEvent.paste(input, {
        clipboardData: {
          files: [new File(['pending'], 'pending.txt', { type: 'text/plain' })],
          getData: () => '',
        },
      });

      const stop = await screen.findByRole('button', { name: 'Stop uploading pending.txt' });
      fireEvent.click(stop);
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(observedSignal?.aborted).toBe(false);
      expect(stop.getAttribute('aria-label')).toBe('Stop uploading pending.txt?');

      fireEvent.click(stop);
      await waitFor(() => expect(document.querySelector('[data-testid="composer-upload-row"]')).toBeNull());
      expect(observedSignal?.aborted).toBe(true);
      expect(screen.queryByText('Upload failed')).toBeNull();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('keeps a failed 99%-phase upload visible and retries the same File instead of failing silently', async () => {
    const file = new File(['resume me'], 'failed-at-99.txt', { type: 'text/plain', lastModified: 123 });
    uploadFileMock
      .mockImplementationOnce((_serverId: string, _file: File, onProgress?: (pct: number) => void) => {
        onProgress?.(99);
        return Promise.reject(new Error('transient network failure'));
      })
      .mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/failed-at-99.txt' } });
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [file], getData: () => '' },
    });

    const retry = await screen.findByRole('button', { name: 'retry: failed-at-99.txt' });
    const failedRow = screen.getByText('failed-at-99.txt').closest('[data-testid="composer-upload-row"]') as HTMLElement;
    expect(within(failedRow).getByText('failed-at-99.txt')).toBeTruthy();
    expect(within(failedRow).getByTestId('composer-upload-progress').textContent).toBe('99%');
    expect(uploadFileMock).toHaveBeenCalledTimes(1);

    fireEvent.click(retry);
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(2));
    expect(uploadFileMock.mock.calls[0]?.[1]).toBe(file);
    expect(uploadFileMock.mock.calls[1]?.[1]).toBe(file);
    await waitFor(() => {
      expect(screen.queryByTestId('composer-upload-row')).toBeNull();
      expect(document.querySelector('.attachment-badge-name')?.textContent).toBe('failed-at-99.txt');
    });
  });

  it.each([
    ['status recovery', '/tmp/recovered-status.txt'],
    ['relay fallback', '/tmp/recovered-relay.txt'],
    ['retry', '/tmp/recovered-retry.txt'],
    ['reconnect', '/tmp/recovered-reconnect.txt'],
  ])('projects the final daemon path for a %s completion before send', async (completionPath, daemonPath) => {
    // The transport-level tests prove each completion mode returns an
    // attachment. This component-level seam proves every returned completion
    // (including STATUS_RECOVERY) is committed to the composer before Send
    // serializes it, rather than only updating the transient progress row.
    directFileTransferMocks.useUploadFileWithDirectFallbackMock = true;
    directFileTransferMocks.uploadFileWithDirectFallback.mockResolvedValue({
      attachment: { id: `attachment-${completionPath}`, serverId: 'srv-1', daemonPath },
    });
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: `completion-${completionPath}` })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = `send ${completionPath}`;
    fireEvent.input(input);
    fireEvent.paste(input, {
      clipboardData: { files: [new File(['x'], `${completionPath}.txt`, { type: 'text/plain' })], getData: () => '' },
    });

    await waitFor(() => expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1'));
    expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    expectSendPayload(ws, {
      sessionName: `completion-${completionPath}`,
      text: `#1:(${daemonPath}) send ${completionPath}`,
    });
  });

  describe('a committed upload is never reported as failed by post-transfer bookkeeping', () => {
    function renderForUpload(name: string) {
      directFileTransferMocks.useUploadFileWithDirectFallbackMock = true;
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name })}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = 'keep this text';
      fireEvent.input(input);
      return { ws, input };
    }

    it('still attaches the file when sessionStorage refuses the attachment draft write', async () => {
      directFileTransferMocks.uploadFileWithDirectFallback.mockResolvedValue({
        attachment: { id: 'attachment-quota', serverId: 'srv-1', daemonPath: '/tmp/quota-proof.txt' },
      });
      const realSetItem = Storage.prototype.setItem;
      // Only the attachment draft key fails, like a full/restricted store;
      // unrelated writes (text draft) keep working.
      const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
        if (key.startsWith('rcc_draft_attachments_')) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        return realSetItem.call(this, key, value);
      });
      try {
        const { ws, input } = renderForUpload('storage-quota-session');
        fireEvent.paste(input, {
          clipboardData: { files: [new File(['x'], 'quota-proof.txt', { type: 'text/plain' })], getData: () => '' },
        });
        await waitFor(() => expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1'));
        expect(screen.queryByText('upload_failed')).toBeNull();
        expect(screen.queryByTestId('composer-upload-row')).toBeNull();
        expect(input.textContent).toBe('keep this text');
        fireEvent.click(screen.getByRole('button', { name: /send/i }));
        expectSendPayload(ws, {
          sessionName: 'storage-quota-session',
          text: '#1:(/tmp/quota-proof.txt) keep this text',
        });
      } finally {
        setItem.mockRestore();
      }
    });

    it('still attaches an image when the preview object URL cannot be created', async () => {
      directFileTransferMocks.uploadFileWithDirectFallback.mockResolvedValue({
        attachment: { id: 'attachment-preview', serverId: 'srv-1', daemonPath: '/tmp/preview-proof.png' },
      });
      const original = URL.createObjectURL;
      URL.createObjectURL = vi.fn(() => { throw new Error('createObjectURL unavailable'); }) as typeof URL.createObjectURL;
      try {
        const { input } = renderForUpload('preview-failure-session');
        fireEvent.paste(input, {
          clipboardData: { files: [new File(['x'], 'preview-proof.png', { type: 'image/png' })], getData: () => '' },
        });
        await waitFor(() => expect(screen.getByTestId('attachment-tag-1').textContent).toBe('#1'));
        expect(screen.queryByText('upload_failed')).toBeNull();
        expect(screen.queryByTestId('composer-upload-row')).toBeNull();
      } finally {
        URL.createObjectURL = original;
      }
    });
  });

  it('does not send text-only when a completed transfer has no daemon path', async () => {
    // A malformed completion must fail closed just like a transport failure.
    // This covers recovery/fallback adapters returning an incomplete
    // attachment object: the visible failure keeps the composer text intact
    // instead of allowing Send to serialize an empty attachment list.
    uploadFileMock.mockResolvedValue({ attachment: {} });
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'missing-path-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'keep this text';
    fireEvent.input(input);
    fireEvent.paste(input, {
      clipboardData: { files: [new File(['x'], 'missing-path.txt', { type: 'text/plain' })], getData: () => '' },
    });

    const retryButton = await screen.findByRole('button', { name: 'retry: missing-path.txt' });
    const failedRow = retryButton.closest('[data-testid="composer-upload-row"]') as HTMLElement;
    expect(failedRow).toBeTruthy();
    expect(within(failedRow).getByRole('button', { name: 'retry: missing-path.txt' })).toBeTruthy();
    expect(input.textContent).toBe('keep this text');
    expect(screen.getAllByText('upload_failed').length).toBeGreaterThan(0);
    expect(gatherSendCalls(ws)).toHaveLength(0);
  });

  it('maps DirectFileTransferFailure insufficient_capacity to the capacity UI error (not upload_failed)', async () => {
    // Causal: daemon/direct ENOSPC now surfaces as DirectFileTransferFailure.code=
    // insufficient_capacity. Composer must show the dedicated capacity string so
    // disk-full is not disguised as a generic upload_failed.
    directFileTransferMocks.useUploadFileWithDirectFallbackMock = true;
    directFileTransferMocks.uploadFileWithDirectFallback.mockRejectedValueOnce(
      new DirectFileTransferFailure(DIRECT_FILE_TRANSFER_ERROR.INSUFFICIENT_CAPACITY, false),
    );
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'capacity-direct-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: {
        files: [new File(['x'], 'full-disk.bin', { type: 'application/octet-stream' })],
        getData: () => '',
      },
    });

    await waitFor(() => {
      expect(screen.getAllByText('insufficient_capacity').length).toBeGreaterThan(0);
    });
    expect(screen.queryByText('upload_failed')).toBeNull();
    expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1);
  });

  it('maps legacy ENOSPC / API 507 body text to the capacity UI error', async () => {
    // Old clients and HTTP relay still deliver ENOSPC as plain Error message text.
    uploadFileMock.mockRejectedValueOnce(new Error('API 507: insufficient_capacity'));
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'capacity-legacy-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: {
        files: [new File(['x'], 'legacy-enospc.txt', { type: 'text/plain' })],
        getData: () => '',
      },
    });

    await waitFor(() => {
      expect(screen.getAllByText('insufficient_capacity').length).toBeGreaterThan(0);
    });
    expect(screen.queryByText('upload_failed')).toBeNull();
  });

  it('deletes the daemon upload when the existing attachment x is clicked without confirmation', async () => {
    uploadFileMock.mockResolvedValue({
      attachment: {
        id: 'abc123.txt',
        serverId: 'srv-1',
        daemonPath: '/tmp/abc123.txt',
      },
    });
    const confirmSpy = vi.spyOn(window, 'confirm');
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: {
        files: [new File(['done'], 'done.txt', { type: 'text/plain' })],
        getData: () => '',
      },
    });
    await waitFor(() => expect(document.querySelector('.attachment-badge-name')?.textContent).toBe('done.txt'));

    fireEvent.click(document.querySelector('.attachment-badge-remove') as HTMLButtonElement);

    await waitFor(() => expect(deleteAttachmentMock).toHaveBeenCalledWith('srv-1', 'abc123.txt'));
    await waitFor(() => expect(document.querySelector('.attachment-badge')).toBeNull());
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('keeps the completed attachment and draft when daemon deletion fails', async () => {
    uploadFileMock.mockResolvedValue({
      attachment: {
        id: 'keep-on-failure.txt',
        serverId: 'srv-1',
        daemonPath: '/tmp/keep-on-failure.txt',
      },
    });
    deleteAttachmentMock.mockRejectedValueOnce(new Error('delete failed'));
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: {
        files: [new File(['keep'], 'keep.txt', { type: 'text/plain' })],
        getData: () => '',
      },
    });
    await waitFor(() => expect(document.querySelector('.attachment-badge-name')?.textContent).toBe('keep.txt'));
    const draftKey = 'rcc_draft_attachments_session:my-session';
    await waitFor(() => expect(sessionStorage.getItem(draftKey)).toContain('keep-on-failure.txt'));
    const savedDraft = sessionStorage.getItem(draftKey);

    fireEvent.click(document.querySelector('.attachment-badge-remove') as HTMLButtonElement);

    await waitFor(() => expect(deleteAttachmentMock).toHaveBeenCalledWith('srv-1', 'keep-on-failure.txt'));
    expect(await screen.findByText('Could not delete the uploaded file')).toBeTruthy();
    expect(document.querySelector('.attachment-badge-name')?.textContent).toBe('keep.txt');
    expect(sessionStorage.getItem(draftKey)).toBe(savedDraft);
  });

  it('R3 v2 PR-ρ — removing a middle attachment renumbers the remaining tags consecutively', async () => {
    let nextDaemonPath = '/tmp/x1.png';
    uploadFileMock.mockImplementation(async () => ({ attachment: { daemonPath: nextDaemonPath } }));
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();

    // Upload three files via paste → #1, #2, #3.
    for (const [i, name] of [[0, 'a.png'], [1, 'b.png'], [2, 'c.png']] as const) {
      nextDaemonPath = `/tmp/x${i + 1}.png`;
      fireEvent.paste(input, {
        clipboardData: {
          files: [new File([name], name)],
          getData: () => '',
        },
      });
      await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(i + 1));
    }
    await waitFor(() => expect(screen.getByTestId('attachment-tag-3').textContent).toBe('#3'));

    // Remove the middle one (#2 → b.png) by clicking its remove button.
    const badges = document.querySelectorAll('.attachment-badge');
    expect(badges).toHaveLength(3);
    const middleRemove = badges[1].querySelector('.attachment-badge-remove') as HTMLButtonElement;
    fireEvent.click(middleRemove);

    // Survivors renumber: a.png → #1, c.png → #2.
    await waitFor(() => {
      const remaining = document.querySelectorAll('.attachment-badge');
      expect(remaining).toHaveLength(2);
      expect(remaining[0].querySelector('[data-testid="attachment-tag-1"]')?.textContent).toBe('#1');
      expect(remaining[0].querySelector('.attachment-badge-name')?.textContent).toBe('a.png');
      expect(remaining[1].querySelector('[data-testid="attachment-tag-2"]')?.textContent).toBe('#2');
      expect(remaining[1].querySelector('.attachment-badge-name')?.textContent).toBe('c.png');
    });
  });

  it('restores uploaded attachment badges when switching back to the same main session', async () => {
    uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/persisted-attachment.txt' } });
    const ws = makeWs();
    const { rerender } = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'session-a' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    fireEvent.paste(input, {
      clipboardData: {
        getData: (type: string) => type === 'text/plain' ? 'x'.repeat(1300) : '',
      },
    });

    await waitFor(() => {
      expect(document.querySelector('.attachment-badge-name')?.textContent).toMatch(/^pasted-text-.*\.txt$/);
    });
    const badgeName = document.querySelector('.attachment-badge-name')?.textContent ?? '';

    rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'session-b' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    expect(document.querySelector('.attachment-badge-name')).toBeNull();

    rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'session-a' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('.attachment-badge-name')?.textContent).toBe(badgeName);
    });
  });

  it('restores uploaded attachment badges when switching back to the same sub-session', async () => {
    uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/persisted-sub-attachment.txt' } });
    const ws = makeWs();
    const { rerender } = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_sub-1' })}
        subSessionId="sub-1"
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    fireEvent.paste(input, {
      clipboardData: {
        getData: (type: string) => type === 'text/plain' ? 'x'.repeat(1300) : '',
      },
    });

    await waitFor(() => {
      expect(document.querySelector('.attachment-badge-name')?.textContent).toMatch(/^pasted-text-.*\.txt$/);
    });
    const badgeName = document.querySelector('.attachment-badge-name')?.textContent ?? '';

    rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_sub-2' })}
        subSessionId="sub-2"
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    expect(document.querySelector('.attachment-badge-name')).toBeNull();

    rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_sub-1' })}
        subSessionId="sub-1"
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('.attachment-badge-name')?.textContent).toBe(badgeName);
    });
  });

  it('keeps an in-flight upload bound to its original composer when switching windows', async () => {
    let resolveUpload: ((value: { attachment: { daemonPath: string } }) => void) | null = null;
    uploadFileMock.mockImplementation(() => new Promise((resolve) => {
      resolveUpload = resolve;
    }));
    const ws = makeWs();
    const { rerender } = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_upload-1' })}
        subSessionId="upload-1"
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    fireEvent.paste(input, {
      clipboardData: {
        files: [new File(['large'], 'large.bin')],
        getData: () => '',
      },
    });
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(1));

    rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_upload-2' })}
        subSessionId="upload-2"
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );
    expect(document.querySelector('.attachment-badge-name')).toBeNull();

    await act(async () => {
      resolveUpload?.({ attachment: { daemonPath: '/tmp/large.bin' } });
    });

    rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_upload-1' })}
        subSessionId="upload-1"
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('.attachment-badge-name')?.textContent).toBe('large.bin');
    });
  });

  it('does not clear stored attachments when another control surface mounts for the same sub-session', async () => {
    uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/shared-sub-attachment.txt' } });
    const ws = makeWs();
    const first = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_shared' })}
        subSessionId="sub-shared"
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = within(first.container).getByRole('textbox') as HTMLDivElement;
    fireEvent.paste(input, {
      clipboardData: {
        getData: (type: string) => type === 'text/plain' ? 'x'.repeat(1300) : '',
      },
    });

    await waitFor(() => {
      expect(first.container.querySelector('.attachment-badge-name')?.textContent).toMatch(/^pasted-text-.*\.txt$/);
    });
    const badgeName = first.container.querySelector('.attachment-badge-name')?.textContent ?? '';

    const second = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'deck_sub_shared' })}
        subSessionId="sub-shared"
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    await waitFor(() => {
      expect(second.container.querySelector('.attachment-badge-name')?.textContent).toBe(badgeName);
    });
    expect(first.container.querySelector('.attachment-badge-name')?.textContent).toBe(badgeName);
  });

  it('blocks oversized plain-text paste when upload context is unavailable', async () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession()}
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();
    fireEvent.paste(input, {
      clipboardData: {
        getData: (type: string) => type === 'text/plain' ? 'y'.repeat(13000) : '',
      },
    });

    expect(uploadFileMock).not.toHaveBeenCalled();
    expect(execCommandMock).not.toHaveBeenCalled();
    expect(input.textContent).toBe('');
    expect(await screen.findByText('Paste is too large for inline input here. Upload it as a file instead.')).toBeDefined();
  });

  it('uses the shared 2GB upload limit for user-facing size calculations', () => {
    expect(FILE_TRANSFER_LIMITS.MAX_FILE_SIZE).toBe(2 * 1024 * 1024 * 1024);
    expect(Math.round(FILE_TRANSFER_LIMITS.MAX_FILE_SIZE / (1024 * 1024))).toBe(2048);
  });

  // TODO: fix — file upload mock doesn't trigger state update in jsdom
  describe.skip('attachment badges', () => {
    it('shows badge after file upload', async () => {
      uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/test.txt' } });
      render(
        <SessionControls
          ws={makeWs() as any}
          activeSession={makeSession()}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
      const file = new File(['hello'], 'test.txt', { type: 'text/plain' });
      Object.defineProperty(fileInput, 'files', { value: [file] });
      fireEvent.change(fileInput);
      // Wait for async upload
      await vi.waitFor(() => {
        expect(screen.getByText('test.txt')).toBeDefined();
      });
      // Badge should exist
      expect(document.querySelector('.attachment-badge')).toBeTruthy();
    });

    it('removes badge when × is clicked', async () => {
      uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/remove-me.txt' } });
      render(
        <SessionControls
          ws={makeWs() as any}
          activeSession={makeSession()}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
      const file = new File(['data'], 'remove-me.txt', { type: 'text/plain' });
      Object.defineProperty(fileInput, 'files', { value: [file] });
      fireEvent.change(fileInput);
      await vi.waitFor(() => {
        expect(screen.getByText('remove-me.txt')).toBeDefined();
      });
      // Click × to remove
      const removeBtn = document.querySelector('.attachment-badge-remove') as HTMLButtonElement;
      fireEvent.click(removeBtn);
      expect(document.querySelector('.attachment-badge')).toBeNull();
    });

    it('prepends @path references on send', async () => {
      uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/data.csv' } });
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'my-session' })}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      // Upload file
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
      const file = new File(['csv'], 'data.csv', { type: 'text/csv' });
      Object.defineProperty(fileInput, 'files', { value: [file] });
      fireEvent.change(fileInput);
      await vi.waitFor(() => {
        expect(screen.getByText('data.csv')).toBeDefined();
      });
      // Type message
      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = 'analyze this';
      fireEvent.input(input);
      // Send
      fireEvent.click(screen.getByRole('button', { name: /send/i }));
      expectSendPayload(ws, {
        sessionName: 'my-session',
        text: '@/tmp/data.csv analyze this',
      });
    });

    it('send enabled with attachment but no text', async () => {
      uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/file.txt' } });
      render(
        <SessionControls
          ws={makeWs() as any}
          activeSession={makeSession()}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
      const file = new File(['x'], 'file.txt', { type: 'text/plain' });
      Object.defineProperty(fileInput, 'files', { value: [file] });
      fireEvent.change(fileInput);
      await vi.waitFor(() => {
        expect(screen.getByText('file.txt')).toBeDefined();
      });
      const sendBtn = screen.getByRole('button', { name: /send/i }) as HTMLButtonElement;
      expect(sendBtn.disabled).toBe(false);
    });

    it('clears badges after send', async () => {
      uploadFileMock.mockResolvedValue({ attachment: { daemonPath: '/tmp/gone.txt' } });
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession()}
          quickData={makeQuickData() as any}
          serverId="srv-1"
        />,
      );
      const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
      const file = new File(['x'], 'gone.txt', { type: 'text/plain' });
      Object.defineProperty(fileInput, 'files', { value: [file] });
      fireEvent.change(fileInput);
      await vi.waitFor(() => {
        expect(screen.getByText('gone.txt')).toBeDefined();
      });
      // Send (with attachment only, no text)
      fireEvent.click(screen.getByRole('button', { name: /send/i }));
      expect(document.querySelector('.attachment-badge')).toBeNull();
    });

    it('sends a full P2P command immediately for one @-picked target', () => {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={mainSession}
          quickData={makeQuickData() as any}
          sessions={[mainSession]}
          subSessions={[
            { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
          ]}
        />,
      );
      const input = screen.getByRole('textbox') as HTMLDivElement;
      const getSelectionSpy = vi.spyOn(window, 'getSelection').mockImplementation(() => ({
        anchorOffset: input.textContent?.length ?? 0,
      }) as any);

      input.textContent = '@';
      fireEvent.input(input);
      fireEvent.click(screen.getByText('agents'));
      fireEvent.click(screen.getByText('w1'));
      input.textContent = 'please review';
      fireEvent.input(input);
      fireEvent.click(screen.getByRole('button', { name: /send/i }));

      const sent = gatherSendCalls(ws).at(-1)!;
      expect(sent).toMatchObject({ sessionName: 'deck_my-project_brain' });
      expect(sent.text).toContain('Target ID (pass directly to send_message; do not look it up): deck_sub_w1');
      expect(sent.text).toContain('User task to delegate:\nplease review');
      expect(sent).not.toHaveProperty('delegateTarget');
      expect(screen.queryByText('title')).toBeNull();

      getSelectionSpy.mockRestore();
    });

    it('sends a full P2P command immediately for handwritten single-agent @@ targets', () => {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={mainSession}
          quickData={makeQuickData() as any}
          sessions={[mainSession]}
          subSessions={[
            { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
          ]}
        />,
      );
      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = '@@w1(audit) please review';
      fireEvent.input(input);
      fireEvent.click(screen.getByRole('button', { name: /send/i }));

      expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
        sessionName: 'deck_my-project_brain',
        text: 'please review',
        p2pAtTargets: [
          { session: 'deck_sub_w1', mode: 'audit' },
        ],
      }));
      expect(screen.queryByText('title')).toBeNull();
    });

    it('does not show any warning for @@all', () => {
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          activeSession={mainSession}
          quickData={makeQuickData() as any}
          sessions={[mainSession]}
          subSessions={[
            { sessionName: 'deck_sub_w1', type: 'codex', label: 'w1', state: 'idle', parentSession: 'deck_my-project_brain' },
            { sessionName: 'deck_sub_w2', type: 'gemini', label: 'w2', state: 'idle', parentSession: 'deck_my-project_brain' },
          ]}
        />,
      );
      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = '@@all(audit) please review';
      fireEvent.input(input);
      fireEvent.click(screen.getByRole('button', { name: /send/i }));

      expect(screen.queryByText('title')).toBeNull();
      expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
        sessionName: 'deck_my-project_brain',
        text: 'please review',
      }));
    });
  });


  it('shows the same transport controls for sub-sessions as main sessions', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-sub',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          effort: 'high',
          state: 'running',
          quotaLabel: '5h 11% 2h03m 4/6 14:40 · 7d 50% 1d04h 4/8 15:48',
        })}
        quickData={makeQuickData() as any}
        onSubStop={vi.fn()}
        onSubRestart={vi.fn()}
        onSubNew={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: /^Stop$/ })).toBeDefined();
    expect(screen.getByTitle('actions')).toBeDefined();
    expect(screen.getByRole('button', { name: /^high$/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /^default$/i })).toBeDefined();
  });

  it('opens the quick input panel when the quick trigger is clicked', () => {
    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({ name: 'my-session' })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.queryByText('quick-panel-send')).toBeNull();
    fireEvent.click(screen.getByTitle('title'));
    expect(screen.getByText('quick-panel-send')).toBeDefined();
  });

  it('shows thinking control for codex-sdk and sends /thinking command', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          effort: 'medium',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^medium$/i }));
    // Menu items render as "○ <Label>" / "● <Label>" with a formatted label
    // (e.g. "○ High", "○ Extra High"). Use an exact string match so we hit
    // "High" and not "Extra High" (which `/high/i` would also match).
    fireEvent.click(screen.getByRole('button', { name: '○ High' }));

    expectSendPayload(ws, {
      sessionName: 'codex-sdk-session',
      text: '/thinking high',
    });
  });

  it('updates shared participant thinking from authoritative broadcasts instead of staying high', () => {
    const ws=makeWs();
    const session=makeSession({name:'shared-thinking',agentType:'codex-sdk',runtimeType:'transport',effort:'high',
      sharedState:{effectiveRole:'participant',status:'active'}});
    const view=render(<SessionControls ws={ws as any} serverId="shared-server" activeSession={session} quickData={makeQuickData() as any} />);
    fireEvent.click(screen.getByRole('button',{name:/^high$/i}));
    fireEvent.click(screen.getByRole('button',{name:'○ Max'}));
    expectSendPayload(ws,{sessionName:'shared-thinking',text:'/thinking max'});
    // A send/receipt alone is not proof that the daemon accepted the setting.
    expect(screen.getByRole('button',{name:/^high$/i})).toBeDefined();
    for(const effort of ['max','xhigh','medium'] as const) {
      view.rerender(<SessionControls ws={ws as any} serverId="shared-server" activeSession={{...session,effort}} quickData={makeQuickData() as any} />);
      expect(screen.getByRole('button',{name:new RegExp(`^${effort}$`,'i')})).toBeDefined();
      expect(screen.queryByRole('button',{name:/^high$/i})).toBeNull();
    }
  });

  it('renders the selected Codex model effort metadata, including Max and Ultra', async () => {
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-effort-metadata',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-6-luna',
          effort: 'high',
        })}
        quickData={makeQuickData() as any}
      />,
    );
    const request = await waitFor(() => {
      const found = ws.send.mock.calls
        .map((call) => call[0])
        .find((message) => message?.type === 'transport.list_models' && message?.agentType === 'codex-sdk');
      expect(found).toBeDefined();
      return found;
    });
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: request.requestId,
      models: [
        { id: 'gpt-6-luna', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { id: 'gpt-6-sol', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
      ],
    }));

    fireEvent.click(screen.getByRole('button', { name: /^high$/i }));
    expect(Array.from(document.querySelectorAll('.shortcuts-model .menu-dropdown .menu-item')).map((item) => item.textContent?.trim())).toEqual([
      '○ Low', '○ Medium', '● High', '○ Extra High', '○ Max',
    ]);
    expect(screen.queryByRole('button', { name: '○ Minimal' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '○ Max' }));
    expectSendPayload(ws, { sessionName: 'codex-effort-metadata', text: '/thinking max' });

    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-effort-metadata',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-6-sol',
          effort: 'high',
        })}
        quickData={makeQuickData() as any}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^high$/i }));
    expect(Array.from(document.querySelectorAll('.shortcuts-model .menu-dropdown .menu-item')).map((item) => item.textContent?.trim())).toEqual([
      '○ Low', '○ Medium', '● High', '○ Extra High', '○ Max', '○ Ultra — thinking_ultra_hint',
    ]);
  });

  it('renders the exact gpt-5.5 effort menu without unsupported levels', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-gpt55-effort-metadata',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.5',
          effort: 'high',
        })}
        quickData={makeQuickData() as any}
      />,
    );
    const request = await waitFor(() => {
      const found = ws.send.mock.calls
        .map((call) => call[0])
        .find((message) => message?.type === 'transport.list_models' && message?.agentType === 'codex-sdk');
      expect(found).toBeDefined();
      return found;
    });
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: request.requestId,
      models: [{ id: 'gpt-5.5', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'] }],
    }));
    fireEvent.click(screen.getByRole('button', { name: /^high$/i }));
    expect(Array.from(document.querySelectorAll('.shortcuts-model .menu-dropdown .menu-item')).map((item) => item.textContent?.trim())).toEqual([
      '○ Low', '○ Medium', '● High', '○ Extra High',
    ]);
    expect(screen.queryByRole('button', { name: '○ Minimal' })).toBeNull();
    expect(screen.queryByRole('button', { name: '○ Max' })).toBeNull();
    expect(screen.queryByRole('button', { name: /○ Ultra/ })).toBeNull();
  });

  it('uses the main-session model command for a worker-role process Codex session', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'deck_project_worker',
          role: 'w1',
          agentType: 'codex',
          runtimeType: 'process',
          activeModel: 'gpt-5.4',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^gpt-5.4$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^○ gpt-5\.6$/i }));

    expectSendPayload(ws, {
      sessionName: 'deck_project_worker',
      text: '/model gpt-5.6 medium',
    });
    expect(ws.subSessionSetModel).not.toHaveBeenCalled();
  });

  it('uses the structured restart command only for a real process Codex sub-session', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'deck_sub_process_worker',
          role: 'w1',
          agentType: 'codex',
          runtimeType: 'process',
          activeModel: 'gpt-5.4',
          projectDir: '/repo',
        })}
        subSessionId="process-worker"
        onSubStop={vi.fn()}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^gpt-5.4$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^○ gpt-5\.6$/i }));

    expect(ws.subSessionSetModel).toHaveBeenCalledWith('deck_sub_process_worker', 'gpt-5.6', '/repo');
    expect(gatherSendCalls(ws)).toEqual([]);
  });

  it('uses saved codex model preference as a legacy fallback for model-less codex-sdk sessions', () => {
    localStorage.setItem('imcodes-codex-model', 'gpt-5.5');

    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByRole('button', { name: /^gpt-5.5$/i })).toBeDefined();
    expect(screen.queryByRole('button', { name: /^default$/i })).toBeNull();
  });

  it('does not let saved codex model preference override confirmed codex-sdk session metadata', () => {
    localStorage.setItem('imcodes-codex-model', 'gpt-5.5');

    render(
      <SessionControls
        ws={makeWs() as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(screen.getByRole('button', { name: /^gpt-5.4$/i })).toBeDefined();
    expect(screen.queryByRole('button', { name: /^gpt-5.5$/i })).toBeNull();
  });

  it('prefers dynamically discovered codex-sdk models over the static fallback list', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models')?.[0];
    expect(request).toMatchObject({ type: 'transport.list_models', agentType: 'codex-sdk' });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: request?.requestId,
      models: [
        { id: 'gpt-5.5', name: 'GPT-5.5', supportsReasoningEffort: true },
        { id: 'gpt-5.5-mini', name: 'GPT-5.5 Mini' },
      ],
      defaultModel: 'gpt-5.5',
      isAuthenticated: true,
    }));

    fireEvent.click(screen.getByRole('button', { name: /^gpt-5.4$/i }));
    fireEvent.click(screen.getAllByRole('button', { name: /gpt-5.5/i })[0]!);

    expectSendPayload(ws, {
      sessionName: 'codex-sdk-session',
      text: '/model gpt-5.5',
    });
  });

  it('force-refreshes codex-sdk models when opening the picker', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(ws.send.mock.calls.find((call) => (
      call[0]?.type === 'transport.list_models'
        && call[0]?.agentType === 'codex-sdk'
        && call[0]?.force === true
    ))).toBeUndefined();

    fireEvent.click(screen.getByRole('button', { name: /^gpt-5.4$/i }));

    const forcedRequest = ws.send.mock.calls.find((call) => (
      call[0]?.type === 'transport.list_models'
        && call[0]?.agentType === 'codex-sdk'
        && call[0]?.force === true
    ))?.[0];
    expect(forcedRequest).toMatchObject({
      type: 'transport.list_models',
      agentType: 'codex-sdk',
      force: true,
    });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: forcedRequest?.requestId,
      models: [
        { id: 'runtime-new-model', name: 'Runtime New Model' },
      ],
      defaultModel: 'runtime-new-model',
      isAuthenticated: true,
    }));

    await waitFor(() => expect(screen.getByRole('button', { name: /runtime-new-model/i })).toBeDefined());
  });

  it('retries codex-sdk model discovery after websocket reconnect', async () => {
    const ws = makeWs();
    ws.connected = false;
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    expect(ws.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models')).toBeUndefined();

    ws.connected = true;
    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models')?.[0];
    expect(request).toMatchObject({ type: 'transport.list_models', agentType: 'codex-sdk' });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'codex-sdk',
      requestId: request?.requestId,
      models: [
        { id: 'gpt-5.5', name: 'GPT-5.5' },
      ],
      defaultModel: 'gpt-5.5',
      isAuthenticated: true,
    }));

    fireEvent.click(screen.getByRole('button', { name: /^gpt-5.4$/i }));
    expect(screen.getByRole('button', { name: /gpt-5.5/i })).toBeDefined();
  });

  it('closes the model selector on outside touchstart before mobile click synthesis', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'codex-sdk-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^gpt-5.4$/i }));
    await waitFor(() => expect(document.querySelector('.menu-dropdown')).toBeTruthy());
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.touchStart(document.body);

    await waitFor(() => expect(document.querySelector('.menu-dropdown')).toBeFalsy());
  });

  it('shows a model selector for copilot-sdk and sends /model', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'copilot-sdk-session',
          agentType: 'copilot-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^gpt-5.4$/i }));
    fireEvent.click(screen.getByRole('button', { name: /gpt-5.4-mini/i }));

    expectSendPayload(ws, {
      sessionName: 'copilot-sdk-session',
      text: '/model gpt-5.4-mini',
    });
  });

  it('lets a shared participant use models, Thinking, Quick Audit, and Team but not automatic supervision', async () => {
    const ws = makeWs();
    fetchSupervisorDefaultsMock.mockResolvedValue({
      backend: 'codex-sdk',
      model: 'gpt-5.4',
      timeoutMs: 30_000,
      promptVersion: 'supervision_decision_v1',
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: {
          configs: [{
            agentType: 'codex-sdk',
            providerFamily: 'openai',
            runtimeType: 'transport',
            model: 'gpt-5.4',
          }],
          controls: {},
        },
        economyTaskPool: { configs: [], controls: {} },
      },
    });
    patchSessionSupervisionMock.mockResolvedValue({
      supervision: {
        mode: 'supervised',
        backend: 'codex-sdk',
        model: 'gpt-5.4',
        timeoutMs: 30_000,
        promptVersion: 'supervision_decision_v1',
        maxParseRetries: 1,
        maxAutoContinueStreak: 2,
        maxAutoContinueTotal: 0,
      },
    });
    render(
      <SessionControls
        ws={ws as any}
        serverId="srv-shared"
        activeSession={makeSession({
          name: 'shared-copilot-session',
          agentType: 'copilot-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
          effort: 'medium',
          sharedState: { effectiveRole: 'participant', status: 'active' },
        })}
        sessions={[
          makeSession({
            name: 'shared-copilot-session',
            agentType: 'copilot-sdk',
            runtimeType: 'transport',
          }),
        ]}
        quickData={makeQuickData() as any}
      />,
    );

    const modelButton = screen.getByRole('button', { name: /^gpt-5.4$/i }) as HTMLButtonElement;
    expect(modelButton.disabled).toBe(false);
    const actionsButton = screen.getByTitle('actions') as HTMLButtonElement;
    expect(actionsButton.disabled).toBe(false);
    fireEvent.click(actionsButton);
    const participantMenu = document.querySelector('.session-actions-menu') as HTMLElement;
    expect(within(participantMenu).getByRole('button', { name: 'Restart' })).toBeTruthy();
    expect(within(participantMenu).queryByRole('button', { name: 'Stop' })).toBeNull();
    fireEvent.click(actionsButton);
    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({
      type: TRANSPORT_MSG.LIST_MODELS,
      sessionName: 'shared-copilot-session',
      agentType: 'copilot-sdk',
    }));

    fireEvent.click(modelButton);
    fireEvent.click(screen.getByRole('button', { name: /gpt-5.4-mini/i }));

    expectSendPayload(ws, {
      sessionName: 'shared-copilot-session',
      text: '/model gpt-5.4-mini',
    });

    const thinkingButton = screen.getByRole('button', { name: /^medium$/i }) as HTMLButtonElement;
    expect(thinkingButton.disabled).toBe(false);
    fireEvent.click(thinkingButton);
    fireEvent.click(screen.getByRole('button', { name: '○ High' }));
    expectSendPayload(ws, {
      sessionName: 'shared-copilot-session',
      text: '/thinking high',
    });

    fireEvent.click(actionsButton);
    const quickAuditMenuItem = screen.getByTestId('peer-audit-menu-item') as HTMLButtonElement;
    expect(quickAuditMenuItem.disabled).toBe(false);
    fireEvent.click(quickAuditMenuItem);
    expect(screen.getByTestId('peer-audit-modal')).toBeDefined();
    fireEvent.click(screen.getByTestId('peer-audit-overlay'));

    expect(screen.queryByRole('button', { name: /^Auto$/ })).toBeNull();
    expect(patchSessionSupervisionMock).not.toHaveBeenCalled();
    expect(patchSessionMock).not.toHaveBeenCalled();
    expect(patchSubSessionMock).not.toHaveBeenCalled();

    const teamButton = screen.getByRole('button', { name: /^Team$/ }) as HTMLButtonElement;
    const teamSettingsButton = screen.getByRole('button', { name: 'settings_button' }) as HTMLButtonElement;
    expect(teamButton.disabled).toBe(false);
    expect(teamSettingsButton.disabled).toBe(false);
    fireEvent.click(teamButton);
    expect(screen.getByTestId('p2p-dropdown')).toBeDefined();
  });

  it('keeps participant controls disabled for a shared viewer', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'viewer-copilot-session',
          agentType: 'copilot-sdk',
          runtimeType: 'transport',
          activeModel: 'gpt-5.4',
          effort: 'medium',
          sharedState: { effectiveRole: 'viewer', status: 'active' },
        })}
        serverId="srv-shared"
        quickData={makeQuickData() as any}
      />,
    );

    const modelButton = screen.getByRole('button', { name: /^gpt-5.4$/i }) as HTMLButtonElement;
    expect(modelButton.disabled).toBe(true);
    expect(ws.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: TRANSPORT_MSG.LIST_MODELS,
    }));
    expect((screen.getByRole('button', { name: /^medium$/i }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('quick-skills-btn') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId('peer-audit-icon')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Auto$/ })).toBeNull();
    expect((screen.getByRole('button', { name: /^Team$/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'settings_button' }) as HTMLButtonElement).disabled).toBe(true);
    expect(document.querySelector('.menu-dropdown')).toBeFalsy();
    expect(gatherSendCalls(ws)).toHaveLength(0);
  });

  it('keeps the owner composer writable when viewer shares are outgoing', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'shared-owner-session',
          agentType: 'codex-sdk',
          runtimeType: 'transport',
          sharedState: { effectiveRole: 'viewer', status: 'active', outgoing: true },
        })}
        serverId="srv-owner"
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    expect(input.getAttribute('contenteditable')).toBe('true');
    input.textContent = 'owner message after sharing windows';
    fireEvent.input(input);
    const send = screen.getByRole('button', { name: /send/i }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    expectSendPayload(ws, {
      sessionName: 'shared-owner-session',
      text: 'owner message after sharing windows',
    });
  });

  it('keeps the third outgoing shared window writable after switching across three coexisting sessions', () => {
    const ws = makeWs();
    const sharedSessions = [1, 2, 3].map((index) => makeSession({
      name: `shared-owner-session-${index}`,
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      sharedState: {
        effectiveRole: index === 1 ? 'participant' : 'viewer',
        status: 'active',
        outgoing: true,
      },
    }));
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={sharedSessions[0]}
        sessions={sharedSessions}
        serverId="srv-owner"
        quickData={makeQuickData() as any}
      />,
    );

    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={sharedSessions[1]}
        sessions={sharedSessions}
        serverId="srv-owner"
        quickData={makeQuickData() as any}
      />,
    );
    view.rerender(
      <SessionControls
        ws={ws as any}
        activeSession={sharedSessions[2]}
        sessions={sharedSessions}
        serverId="srv-owner"
        quickData={makeQuickData() as any}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    expect(input.getAttribute('contenteditable')).toBe('true');
    input.textContent = 'third shared window remains live';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    expectSendPayload(ws, {
      sessionName: 'shared-owner-session-3',
      text: 'third shared window remains live',
    });
  });

  it('shows a model selector for cursor-headless and sends /model', () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'cursor-headless-session',
          agentType: 'cursor-headless',
          runtimeType: 'transport',
          activeModel: 'composer-2.5-fast',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    fireEvent.click(screen.getByTestId('session-model-trigger'));
    fireEvent.click(screen.getByRole('button', { name: /composer-2\.5$/i }));

    expectSendPayload(ws, {
      sessionName: 'cursor-headless-session',
      text: '/model composer-2.5',
    });
  });

  it('force-loads OpenCode SDK models and sends /model from the active session picker', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'opencode-sdk-session',
          agentType: 'opencode-sdk',
          runtimeType: 'transport',
          activeModel: 'opencode/pickle',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => (
      call[0]?.type === 'transport.list_models'
        && call[0]?.agentType === 'opencode-sdk'
        && call[0]?.force === true
    ))?.[0];
    expect(request).toMatchObject({
      type: 'transport.list_models',
      agentType: 'opencode-sdk',
      force: true,
    });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'opencode-sdk',
      requestId: request?.requestId,
      models: [
        { id: 'opencode/pickle', name: 'OpenCode · Pickle' },
        { id: 'anthropic/claude-sonnet-4-5', name: 'Anthropic · Claude Sonnet 4.5' },
      ],
      defaultModel: 'opencode/pickle',
      isAuthenticated: true,
    }));

    const modelBtn = screen.getByRole('button', { name: /^pickle$/i });
    expect(modelBtn.getAttribute('title')).toBe('Model: opencode/pickle');
    fireEvent.click(modelBtn);
    const menu = document.querySelector('.menu-dropdown') as HTMLElement;
    fireEvent.click(within(menu).getByRole('button', { name: /anthropic\/claude-sonnet-4-5/i }));

    expectSendPayload(ws, {
      sessionName: 'opencode-sdk-session',
      text: '/model anthropic/claude-sonnet-4-5',
    });
  });

  it('shows dynamically discovered kimi-sdk models and sends /model', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'kimi-sdk-session',
          agentType: 'kimi-sdk',
          runtimeType: 'transport',
          activeModel: 'moonshot-v1-auto',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models')?.[0];
    expect(request).toMatchObject({ type: 'transport.list_models', agentType: 'kimi-sdk' });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'kimi-sdk',
      requestId: request?.requestId,
      models: [
        { id: 'moonshot-v1-auto', name: 'Moonshot Auto' },
        { id: 'moonshot-v1-auto,thinking', name: 'Moonshot Auto Thinking' },
      ],
      defaultModel: 'moonshot-v1-auto,thinking',
      isAuthenticated: true,
    }));

    const modelBtn = screen.getByRole('button', { name: /^v1-auto$/i });
    expect(modelBtn.getAttribute('title')).toBe('Model: moonshot-v1-auto');
    fireEvent.click(modelBtn);
    const menu = document.querySelector('.menu-dropdown') as HTMLElement;
    fireEvent.click(within(menu).getByRole('button', { name: /moonshot-v1-auto,thinking/i }));

    expectSendPayload(ws, {
      sessionName: 'kimi-sdk-session',
      text: '/model moonshot-v1-auto,thinking',
    });
  });

  it('force-loads Hermes models and sends /model from the active session picker', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'hermes-session',
          agentType: HERMES_AGENT_PROVIDER_ID,
          runtimeType: 'transport',
          activeModel: 'nous-free',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => (
      call[0]?.type === 'transport.list_models'
      && call[0]?.agentType === HERMES_AGENT_PROVIDER_ID
      && call[0]?.force === true
    ))?.[0];
    expect(request).toMatchObject({
      type: 'transport.list_models',
      agentType: HERMES_AGENT_PROVIDER_ID,
      force: true,
    });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: HERMES_AGENT_PROVIDER_ID,
      requestId: request?.requestId,
      models: [
        { id: 'nous-free', name: 'Nous Free' },
        { id: 'minimax-oauth', name: 'MiniMax OAuth' },
      ],
      defaultModel: 'nous-free',
      isAuthenticated: true,
    }));

    fireEvent.click(screen.getByRole('button', { name: /^nous-free$/i }));
    const menu = document.querySelector('.menu-dropdown') as HTMLElement;
    fireEvent.click(within(menu).getByRole('button', { name: /minimax-oauth/i }));

    expectSendPayload(ws, {
      sessionName: 'hermes-session',
      text: '/model minimax-oauth',
    });
  });

  it('exposes the model picker for deepseek-harness despite its empty catalogue', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'deepseek-harness-session',
          agentType: 'deepseek-harness',
          runtimeType: 'transport',
          activeModel: 'deepseek-reasoner',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models')?.[0];
    expect(request).toMatchObject({ type: 'transport.list_models', agentType: 'deepseek-harness' });

    // `dsh` resolves provider routes from its own ~/.dsh config, so the daemon
    // always answers with an empty catalogue. The picker must still surface the
    // effective model — otherwise the daemon's /model plumbing is unreachable.
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'deepseek-harness',
      requestId: request?.requestId,
      models: [],
    }));

    expect(screen.getByRole('button', { name: /^deepseek-reasoner$/i })).toBeDefined();
  });

  it('loads and switches Pi models inside the active third-party provider preset', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'pi-minimax-session',
          agentType: 'pi',
          runtimeType: 'transport',
          ccPreset: 'minimax',
          requestedModel: 'MiniMax-M2.7',
          activeModel: 'MiniMax-M2.7',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = await waitFor(() => {
      const found = ws.send.mock.calls
        .map((call) => call[0])
        .find((message) => message?.type === 'transport.list_models' && message?.agentType === 'pi');
      expect(found).toMatchObject({ ccPreset: 'minimax' });
      return found;
    });
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'pi',
      ccPreset: 'minimax',
      requestId: request.requestId,
      models: [{ id: 'MiniMax-M2.7' }, { id: 'MiniMax-M3' }],
      defaultModel: 'MiniMax-M2.7',
    }));

    fireEvent.click(screen.getByRole('button', { name: /^MiniMax-M2\.7$/i }));
    const menu = document.querySelector('.menu-dropdown') as HTMLElement;
    fireEvent.click(within(menu).getByRole('button', { name: /MiniMax-M3/i }));
    expectSendPayload(ws, { sessionName: 'pi-minimax-session', text: '/model MiniMax-M3' });
  });

  it('shows only dynamically discovered grok-sdk models and sends /model', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'grok-sdk-session',
          agentType: 'grok-sdk',
          runtimeType: 'transport',
          activeModel: 'grok-build',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models')?.[0];
    expect(request).toMatchObject({ type: 'transport.list_models', agentType: 'grok-sdk' });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: 'grok-sdk',
      requestId: request?.requestId,
      models: [
        { id: 'grok-build', name: 'Grok Build' },
        { id: 'grok-build-fast', name: 'Grok Build Fast' },
      ],
      defaultModel: 'grok-build',
      isAuthenticated: true,
    }));

    fireEvent.click(screen.getByRole('button', { name: /^grok-build$/i }));
    const menu = document.querySelector('.menu-dropdown') as HTMLElement;
    fireEvent.click(within(menu).getByRole('button', { name: /grok-build-fast/i }));

    expectSendPayload(ws, {
      sessionName: 'grok-sdk-session',
      text: '/model grok-build-fast',
    });
  });

  it('keeps the Antigravity footer dropdown populated when a refresh throws', () => {
    const ws = Object.assign(makeWs(), { requestTransportModels: () => { throw new Error('offline probe'); } });
    render(<SessionControls ws={ws as any} activeSession={makeSession({ name: 'agy-refresh-failed', agentType: AGY_SDK_PROVIDER_ID, runtimeType: 'transport', activeModel: 'gemini-3.8-flash-high' })} quickData={makeQuickData() as any} />);
    const modelBtn = screen.getByRole('button', { name: /^flash$/i });
    expect(modelBtn.getAttribute('title')).toBe('Model: gemini-3.8-flash-high');
    fireEvent.click(modelBtn);
    const menu = document.querySelector('.menu-dropdown') as HTMLElement;
    expect(within(menu).getByRole('button', { name: /gemini-3\.8-flash-high/i })).toBeDefined();
  });

  it('shows only dynamically discovered agy-sdk models and sends /model', async () => {
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({
          name: 'agy-sdk-session',
          agentType: AGY_SDK_PROVIDER_ID,
          runtimeType: 'transport',
          activeModel: 'gemini-2.5-pro',
        })}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models')?.[0];
    expect(request).toMatchObject({ type: 'transport.list_models', agentType: AGY_SDK_PROVIDER_ID });

    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: AGY_SDK_PROVIDER_ID,
      requestId: request?.requestId,
      models: [
        { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
        { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
      ],
      defaultModel: 'gemini-2.5-pro',
      isAuthenticated: true,
    }));

    const modelBtn = screen.getByRole('button', { name: /^2\.5-pro$/i });
    expect(modelBtn.getAttribute('title')).toBe('Model: gemini-2.5-pro');
    fireEvent.click(modelBtn);
    const menu = document.querySelector('.menu-dropdown') as HTMLElement;
    expect(within(menu).queryByRole('button', { name: /gemini-4-argon-medium/i })).toBeNull();
    expect(within(menu).getAllByRole('button')).toHaveLength(2);
    fireEvent.click(within(menu).getByRole('button', { name: /gemini-2\.5-flash/i }));

    expectSendPayload(ws, {
      sessionName: 'agy-sdk-session',
      text: '/model gemini-2.5-flash',
    });
    expect(localStorage.getItem('imcodes-agy-model')).toBe('gemini-2.5-flash');
    expect(localStorage.getItem('imcodes-agy-model:agy-sdk-session')).toBe('gemini-2.5-flash');
  });

  it('shortens long multi-segment agy-sdk model labels on the selector pill while keeping full IDs in title and /model commands', async () => {
    const ws = makeWs();
    const session = makeSession({
      name: 'agy-long-model-session',
      agentType: AGY_SDK_PROVIDER_ID,
      runtimeType: 'transport',
      activeModel: 'gemini-4-hydrogen-high',
      requestedModel: 'gemini-4-hydrogen-high',
    });
    render(
      <SessionControls
        ws={ws as any}
        activeSession={session}
        quickData={makeQuickData() as any}
      />,
    );

    const request = ws.send.mock.calls.find((call) => call[0]?.type === 'transport.list_models')?.[0];
    act(() => ws.emit({
      type: 'transport.models_response',
      agentType: AGY_SDK_PROVIDER_ID,
      requestId: request?.requestId,
      models: [
        { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen High' },
        { id: 'gemini-4-argon-high', name: 'Gemini 4 Argon High' },
      ],
      defaultModel: 'gemini-4-hydrogen-high',
      isAuthenticated: true,
    }));

    const pill = screen.getByRole('button', { name: /^hydrogen-high$/i });
    expect(pill.getAttribute('title')).toBe('Model: gemini-4-hydrogen-high');
    expect(session.activeModel).toBe('gemini-4-hydrogen-high');
    expect(session.requestedModel).toBe('gemini-4-hydrogen-high');

    fireEvent.click(pill);
    const menu = document.querySelector('.menu-dropdown') as HTMLElement;
    expect(within(menu).getByRole('button', { name: /gemini-4-hydrogen-high/i })).toBeDefined();
    fireEvent.click(within(menu).getByRole('button', { name: /gemini-4-argon-high/i }));

    expectSendPayload(ws, {
      sessionName: 'agy-long-model-session',
      text: '/model gemini-4-argon-high',
    });
  });

  // ── dedicated-execution-clone-sessions: generic launcher moved to footer ─────
  describe('generic execution-clone launcher placement', () => {
    it('does not render the old input-side 🤖 execution dropdown', async () => {
      getUserPrefMock.mockResolvedValue(null);
      render(
        <SessionControls
          ws={makeWs() as any}
          activeSession={makeSession({ name: 'deck_proj_brain', role: 'brain' })}
          quickData={makeQuickData() as any}
          serverId="srv-exec"
          subSessions={[] as any}
        />,
      );
      await flushAsync();
      expect(screen.queryByLabelText('execution_session')).toBeNull();
      expect(screen.queryByTestId('exec-menu-use-configured')).toBeNull();
      expect(screen.queryByTestId('exec-menu-set-session')).toBeNull();
    });
  });

  it.each([
    ['participant', 'participant', true],
    ['viewer', 'viewer', false],
  ] as const)('offers queue append to a share %s: %s', (_label, effectiveRole, expected) => {
    // Appending steers already-queued text into the running turn. A
    // participant may do it (the bridge forwards it); a viewer cannot dispatch
    // anything, so offering the control would only produce a rollback and a
    // raw denial code.
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'running',
          sharedState: { effectiveRole, status: 'active' },
          transportPendingMessageEntries: [
            { clientMessageId: 'msg-1', text: 'queued while shared' },
          ],
        })}
        quickData={makeQuickData() as any}
      />,
    );
    const appendButtons = screen.queryAllByRole('button', { name: 'transport_queue_append' });
    expect(appendButtons.length > 0).toBe(expected);
  });

  it('does not crash when sessionStorage is full while the draft is saved on unmount', () => {
    const quota = () => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    };
    const view = render(<SessionControls ws={makeWs() as any} activeSession={makeSession({ name: 'quota-session' })} quickData={makeQuickData() as any} />);
    const input = screen.getByRole('textbox');
    input.textContent = 'a draft that must survive a full store';
    fireEvent.input(input);
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(quota);
    try {
      // The draft is saved from an effect cleanup; a raw setItem there threw
      // "Failed to execute 'setItem' on 'Storage' ... exceeded the quota" and
      // took the whole component down (the error boundary's "retry" card).
      expect(() => view.unmount()).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps <=3 attachments uncollapsed without a toggle (negative control)', async () => {
    let seq = 0;
    uploadFileMock.mockImplementation(async () => ({
      attachment: { daemonPath: `/tmp/att-${++seq}.png`, id: `id-${seq}` },
    }));
    const ws = makeWs();
    render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'att-threshold-neg' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    for (const name of ['one.png', 'two.png', 'three.png']) {
      fireEvent.paste(input, {
        clipboardData: { files: [new File([name], name)], getData: () => '' },
      });
    }
    await waitFor(() => expect(document.querySelectorAll('.attachment-badge-name')).toHaveLength(3));
    expect(document.querySelector('.attachment-badge-toggle')).toBeNull();
    expect(screen.queryByRole('button', { name: /Show all/ })).toBeNull();
  });

  it('collapses >3 attachments (15 images) by default, toggles expand/collapse, and resets on remove/send', async () => {
    let seq = 0;
    uploadFileMock.mockImplementation(async () => ({
      attachment: { daemonPath: `/tmp/shot-${++seq}.png`, id: `id-${seq}` },
    }));
    const ws = makeWs();
    const view = render(
      <SessionControls
        ws={ws as any}
        activeSession={makeSession({ name: 'att-collapse-15' })}
        quickData={makeQuickData() as any}
        serverId="srv-1"
        quotes={['quote-1']}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.focus();

    const files = Array.from({ length: 15 }, (_, idx) => new File([`img-${idx + 1}`], `img-${idx + 1}.png`));
    fireEvent.paste(input, {
      clipboardData: { files, getData: () => '' },
    });

    await waitFor(() => {
      const toggle = document.querySelector('.attachment-badge-toggle') as HTMLButtonElement | null;
      expect(toggle).toBeTruthy();
      expect(toggle?.textContent).toBe('+13 more');
    });

    // Collapsed view renders first 2 attachment badges + 1 toggle pill (+ 1 unaffected quote badge)
    const badgeList = document.querySelector('.attachment-badges-list')!;
    expect(badgeList.classList.contains('is-expanded')).toBe(false);
    expect(badgeList.querySelectorAll('.attachment-badge-name')).toHaveLength(2);
    expect(badgeList.querySelectorAll('.attachment-badge-name')[0]?.textContent).toBe('img-1.png');
    expect(badgeList.querySelectorAll('.attachment-badge-name')[1]?.textContent).toBe('img-2.png');
    expect(document.querySelectorAll('.quote-badge')).toHaveLength(1);

    // Expanding shows all 15 badges and preserves composer focus
    const toggle = badgeList.querySelector('.attachment-badge-toggle') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-label')).toBe('Show all 15 attachments');
    const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    expect(fireEvent(toggle, mouseDown)).toBe(false);
    fireEvent.click(toggle);

    expect(badgeList.classList.contains('is-expanded')).toBe(true);
    expect(badgeList.querySelectorAll('.attachment-badge-name')).toHaveLength(15);
    expect(toggle.textContent).toBe('Show fewer');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-label')).toBe('Collapse 15 attachments');
    expect(document.activeElement).toBe(input);

    // Collapsing folds back cleanly to 2 + "+13 more"
    fireEvent.click(toggle);
    expect(badgeList.classList.contains('is-expanded')).toBe(false);
    expect(badgeList.querySelectorAll('.attachment-badge-name')).toHaveLength(2);
    expect(toggle.textContent).toBe('+13 more');

    // Sending clears attachments and resets expanded state for the next batch
    fireEvent.click(toggle);
    expect(badgeList.querySelectorAll('.attachment-badge-name')).toHaveLength(15);
    fireEvent.click(screen.getByRole('button', { name: /^send$/i }));
    await waitFor(() => expect(document.querySelector('.attachment-badges-list')).toBeNull());

    // Re-attaching >3 items after send starts collapsed again (expanded state did not linger)
    const nextFiles = Array.from({ length: 4 }, (_, idx) => new File([`next-${idx + 1}`], `next-${idx + 1}.png`));
    fireEvent.paste(input, {
      clipboardData: { files: nextFiles, getData: () => '' },
    });
    await waitFor(() => expect(document.querySelector('.attachment-badge-toggle')?.textContent).toBe('+2 more'));

    // Expand the 4 items, then remove one so count drops to 3 (<= threshold): toggle vanishes and state resets
    const nextToggle = document.querySelector('.attachment-badge-toggle') as HTMLButtonElement;
    fireEvent.click(nextToggle);
    expect(document.querySelectorAll('.attachment-badges-list .attachment-badge-name')).toHaveLength(4);
    const fourthRemove = document.querySelectorAll('.attachment-badges-list .attachment-badge-remove')[3] as HTMLButtonElement;
    fireEvent.click(fourthRemove);
    await waitFor(() => {
      expect(document.querySelector('.attachment-badge-toggle')).toBeNull();
      expect(document.querySelectorAll('.attachment-badges-list .attachment-badge-name')).toHaveLength(3);
    });

    // Adding one more back to 4 starts collapsed again cleanly
    fireEvent.paste(input, {
      clipboardData: { files: [new File(['extra'], 'extra.png')], getData: () => '' },
    });
    await waitFor(() => {
      expect(document.querySelector('.attachment-badge-toggle')?.textContent).toBe('+2 more');
      expect(document.querySelectorAll('.attachment-badges-list .attachment-badge-name')).toHaveLength(2);
    });
    view.unmount();
  });

  it('defines attachment collapse/expand translations across all 7 locales and bounds .attachment-badges height in CSS', () => {
    const webRoot = resolve(process.cwd().endsWith('/web') ? process.cwd() : resolve(process.cwd(), 'web'));
    for (const locale of SUPPORTED_LOCALES) {
      const messages = JSON.parse(readFileSync(resolve(webRoot, `src/i18n/locales/${locale}.json`), 'utf8')) as {
        upload?: Record<string, string>;
      };
      expect(messages.upload?.attachments_expand).toBeTruthy();
      expect(messages.upload?.attachments_expand).toContain('{{count}}');
      expect(messages.upload?.attachments_expand_title).toContain('{{total}}');
      expect(messages.upload?.attachments_collapse).toBeTruthy();
      expect(messages.upload?.attachments_collapse_title).toContain('{{total}}');
    }

    const css = readFileSync(resolve(webRoot, 'src/styles.css'), 'utf8');
    expect(css).toMatch(/\.attachment-badges\s*\{[^}]*max-height:\s*112px[^}]*overflow-y:\s*auto/);
    expect(css).toMatch(/@media\s*\(max-width:\s*640px\)\s*\{\s*\.controls-composer-resize-edge[^}]*\}\s*\.attachment-badges\s*\{\s*max-height:\s*84px;\s*\}/);
    expect(css).toMatch(/@media\s*\(pointer:\s*coarse\)\s*\{\s*\.attachment-badges\s*\{\s*max-height:\s*84px;\s*\}\s*\}/);
    expect(css).toMatch(/\.subcard-input-area\s+\.attachment-badges\s*\{\s*max-height:\s*60px;/);
    expect(css).toMatch(/\.attachment-badge-toggle\s*\{/);
  });

  it('hides Quick Peer Audit, Supervision dropdown, and OpenSpec when hideWorkflowControls or subSessionId is set while keeping them on main sessions', () => {
    const ws = makeWs();
    const brainSession = makeTransportSession({
      name: 'deck_proj_brain',
      role: 'brain',
      agentType: 'claude-code-sdk',
      projectDir: '/repo',
      state: 'idle',
      transportConfig: { supervision: { mode: 'off' } },
    });

    // 1. Main session renders all 3 workflow toolbar buttons when eligible
    const mainView = render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        connected
        activeSession={brainSession}
        quickData={makeQuickData() as any}
      />,
    );
    expect(within(mainView.container).queryByTestId('peer-audit-icon')).toBeNull();
    expect(within(mainView.container).getByTestId('quick-skills-btn')).toBeTruthy();
    expect(mainView.container.querySelector('.shortcut-btn-auto')).toBeTruthy();
    expect(within(mainView.container).getByRole('button', { name: /openspec/i })).toBeTruthy();
    mainView.unmount();

    // 2. Mini-chat / compact float (`hideWorkflowControls`) hides workflow controls while keeping Skills, Model, Thinking, Voice, Send
    const miniView = render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        connected
        compact
        hideWorkflowControls
        activeSession={brainSession}
        quickData={makeQuickData() as any}
      />,
    );
    expect(miniView.container.querySelector('[data-testid="peer-audit-icon"]')).toBeNull();
    expect(miniView.container.querySelector('[data-testid="quick-skills-btn"]')).toBeTruthy();
    expect(miniView.container.querySelector('.shortcut-btn-auto')).toBeNull();
    expect(within(miniView.container).queryByRole('button', { name: /openspec/i })).toBeNull();
    expect(miniView.container.querySelector('button[title^="Model:"]')).toBeTruthy();
    expect(miniView.container.querySelector('.p2p-mode-btn')).toBeTruthy();
    expect(miniView.container.querySelector('button.btn.btn-primary')).toBeTruthy();
    miniView.unmount();

    // 3. Sub-session window (`subSessionId` + `hideWorkflowControls`) hides workflow controls while keeping Skills, Model, P2P, Send, and Stop
    const subView = render(
      <SessionControls
        ws={ws as any}
        serverId="srv1"
        connected
        subSessionId="sub-1"
        hideWorkflowControls
        activeSession={makeTransportSession({
          name: 'deck_sub_worker',
          role: 'brain',
          agentType: 'claude-code-sdk',
          projectDir: '/repo',
          state: 'idle',
          transportConfig: { supervision: { mode: 'off' } },
        })}
        quickData={makeQuickData() as any}
      />,
    );
    expect(subView.container.querySelector('[data-testid="peer-audit-icon"]')).toBeNull();
    expect(subView.container.querySelector('[data-testid="quick-skills-btn"]')).toBeTruthy();
    expect(subView.container.querySelector('.shortcut-btn-auto')).toBeNull();
    expect(within(subView.container).queryByRole('button', { name: /openspec/i })).toBeNull();
    expect(subView.container.querySelector('button[title^="Model:"]')).toBeTruthy();
    expect(subView.container.querySelector('.p2p-mode-btn')).toBeTruthy();
    expect(subView.container.querySelector('button.btn.btn-primary')).toBeTruthy();
    expect(subView.container.querySelector('.shortcut-btn-stop')).toBeTruthy();
    subView.unmount();
  });

  it('routes normal sends through sendSessionCommandUrgent, falls back to HTTP when urgent write throws, and calls onSendFailed when HTTP rejects', async () => {
    const ws = makeWs();
    ws.sendSessionCommandUrgent.mockImplementationOnce(() => {
      throw new Error('WebSocket not connected');
    });
    let rejectHttp!: (err: Error) => void;
    sendSessionViaHttpMock.mockImplementationOnce(() => new Promise((_, reject) => { rejectHttp = reject; }));
    const onSend = vi.fn();
    const onSendFailed = vi.fn();

    render(
      <SessionControls
        ws={ws as any}
        serverId="srv-http-fail"
        activeSession={makeTransportSession({
          name: 'qwen-session',
          agentType: 'qwen',
          state: 'idle',
        })}
        quickData={makeQuickData() as any}
        onSend={onSend}
        onSendFailed={onSendFailed}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = 'http reject test';
    fireEvent.input(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'qwen-session',
      text: 'http reject test',
      commandId: expect.any(String),
    }));
    expect(ws.sendSessionCommand).not.toHaveBeenCalled();
    expect(sendSessionViaHttpMock).toHaveBeenCalledWith('srv-http-fail', expect.objectContaining({
      sessionName: 'qwen-session',
      text: 'http reject test',
      commandId: expect.any(String),
    }));
    const commandId = onSend.mock.calls[0]?.[2]?.commandId;
    expect(commandId).toEqual(expect.any(String));

    await act(async () => {
      rejectHttp(new Error('503 relay restarting'));
    });

    expect(onSendFailed).toHaveBeenCalledWith(commandId, '503 relay restarting');
  });

  it('renders task-jump quote badge strictly from provenance, dismisses cleanly on ×, preserves identical-text manual quotes, and prepends then clears on send', async () => {
    const ws = makeWs();
    function TaskQuoteHarness({ initialManualQuotes = [] }: { initialManualQuotes?: string[] }) {
      const [quotes, setQuotes] = useState<string[]>(initialManualQuotes);
      const [taskQuote, setTaskQuote] = useState<string | null>('[关于任务「修复登录重试」]');
      const inputRef = useRef<HTMLDivElement>(null);
      return (
        <SessionControls
          ws={ws as any}
          connected
          serverId="srv-1"
          activeSession={makeSession({ name: 'deck_brain', state: 'idle' })}
          inputRef={inputRef}
          quickData={makeQuickData() as any}
          quotes={quotes}
          onRemoveQuote={(idx) => setQuotes((prev) => prev.filter((_, i) => i !== idx))}
          taskQuote={taskQuote}
          onRemoveTaskQuote={() => setTaskQuote(null)}
        />
      );
    }

    const view = render(<TaskQuoteHarness initialManualQuotes={['[关于任务「手动引用」]']} />);
    const badges = screen.getAllByTestId('composer-task-quote-badge');
    expect(badges).toHaveLength(1);
    const badge = badges[0]!;
    expect(badge.classList.contains('quote-badge')).toBe(true);
    expect(badge.classList.contains('task-quote-badge')).toBe(true);
    expect(badge.getAttribute('title')).toBe('[关于任务「修复登录重试」]');
    expect(badge.textContent).toContain('[关于任务「修复登录重试」]');
    expect(badge.textContent).not.toContain('tsk_');
    // Manual quote with identical bracket prefix stays a normal manual quote pill (❝, no task-quote-badge)
    expect(document.querySelectorAll('.quote-badge')).toHaveLength(2);
    expect(document.querySelectorAll('.quote-badge:not(.task-quote-badge)')).toHaveLength(1);

    // Type message and send -> carries both quotes and clears both badges
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.textContent = '继续排查';
    fireEvent.input(input);
    fireEvent.click(screen.getByRole('button', { name: /send/i }));

    expect(ws.sendSessionCommandUrgent).toHaveBeenCalledWith('send', expect.objectContaining({
      sessionName: 'deck_brain',
      text: '> [关于任务「手动引用」]\n\n> [关于任务「修复登录重试」]\n\n继续排查',
    }));
    await waitFor(() => expect(screen.queryByTestId('composer-task-quote-badge')).toBeNull());
    expect(document.querySelectorAll('.quote-badge')).toHaveLength(0);
    view.unmount();

    // Clicking × on the task quote removes only the task quote badge while keeping the manual quote
    render(<TaskQuoteHarness initialManualQuotes={['[关于任务「手动引用」]']} />);
    const removeBtn = screen.getByTestId('composer-task-quote-badge').querySelector('.attachment-badge-remove') as HTMLButtonElement;
    fireEvent.click(removeBtn);
    expect(screen.queryByTestId('composer-task-quote-badge')).toBeNull();
    expect(document.querySelectorAll('.quote-badge')).toHaveLength(1);
  });

  it('renders two independent desktop upload buttons when r2RelayAvailable is true and preserves preferRelay=true vs direct upload', async () => {
    const { setServerR2RelayEnabled } = await import('../../src/r2-relay-preference.js');
    directFileTransferMocks.useUploadFileWithDirectFallbackMock = true;
    directFileTransferMocks.uploadFileWithDirectFallback.mockResolvedValue({
      ok: true,
      attachment: { id: 'att-r2-btn', serverId: 'srv-r2', daemonPath: '/tmp/r2.txt' },
    });

    try {
      setServerR2RelayEnabled(false);
      const { container, rerender } = render(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-r2"
          activeSession={makeSession({ name: 'r2-session' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
      expect(screen.queryByTestId('composer-r2-upload-btn')).toBeNull();
      expect(screen.queryByTestId('composer-r2-upload-input')).toBeNull();

      // Direct mode opens file picker immediately without a menu.
      const normalInputDirect = container.querySelector('input[type="file"]') as HTMLInputElement;
      const directClickSpy = vi.spyOn(normalInputDirect, 'click');
      fireEvent.click(screen.getByTitle('upload_file'));
      expect(directClickSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        setServerR2RelayEnabled(true);
      });

      // Desktop layout splits into two direct trigger buttons with no + menu trigger.
      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
      const splitWrap = container.querySelector('.composer-upload-menu-anchor.composer-upload-split');
      expect(splitWrap).toBeTruthy();
      const directBtn = screen.getByTestId('composer-upload-direct-btn') as HTMLButtonElement;
      const r2Btn = screen.getByTestId('composer-r2-upload-btn') as HTMLButtonElement;
      expect(directBtn.textContent).toContain('📎');
      expect(directBtn.getAttribute('aria-label')).toBe('choice_direct_btn');
      expect(directBtn.getAttribute('title')).toBe('choice_direct_btn');
      expect(r2Btn.querySelector('svg.composer-upload-relay-icon')).toBeTruthy();
      expect(r2Btn.textContent ?? '').not.toMatch(/R2/i);
      expect(r2Btn.getAttribute('aria-label')).toBeTruthy();
      expect(r2Btn.getAttribute('title')).toBe(r2Btn.getAttribute('aria-label'));

      // Right-clicking either button without an active default must not open a custom menu or block contextmenu.
      const noDefaultCtxDirect = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      directBtn.dispatchEvent(noDefaultCtxDirect);
      expect(noDefaultCtxDirect.defaultPrevented).toBe(false);
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
      const noDefaultCtxRelay = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      r2Btn.dispatchEvent(noDefaultCtxRelay);
      expect(noDefaultCtxRelay.defaultPrevented).toBe(false);
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

      // Clicking Relay button opens relay file picker directly and sends preferRelay=true.
      const r2Input = screen.getByTestId('composer-r2-upload-input') as HTMLInputElement;
      const r2ClickSpy = vi.spyOn(r2Input, 'click');
      fireEvent.click(r2Btn);
      expect(r2ClickSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

      const file = new File(['r2-content'], 'relay.txt', { type: 'text/plain' });
      Object.defineProperty(r2Input, 'files', { configurable: true, value: [file] });
      await act(async () => {
        fireEvent(r2Input, new Event('change', { bubbles: true }));
      });

      await waitFor(() => {
        expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledWith(expect.objectContaining({
          serverId: 'srv-r2',
          file,
          preferRelay: true,
        }));
      });

      // Clicking Direct button opens direct file picker directly and omits preferRelay.
      directFileTransferMocks.uploadFileWithDirectFallback.mockClear();
      const normalInput = container.querySelector('input[type="file"]:not([data-testid="composer-r2-upload-input"])') as HTMLInputElement;
      const normalClickSpy = vi.spyOn(normalInput, 'click');
      fireEvent.click(directBtn);
      expect(normalClickSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

      const normalFile = new File(['direct-content'], 'direct.txt', { type: 'text/plain' });
      Object.defineProperty(normalInput, 'files', { configurable: true, value: [normalFile] });
      await act(async () => {
        fireEvent(normalInput, new Event('change', { bubbles: true }));
      });

      await waitFor(() => {
        expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1);
      });
      expect(directFileTransferMocks.uploadFileWithDirectFallback.mock.calls[0]![0]).not.toHaveProperty('preferRelay', true);

      // Compact mode keeps both split buttons enabled when session is writable, and inputDisabled disables both buttons.
      rerender(
        <SessionControls
          ws={makeWs() as any}
          connected={true}
          serverId="srv-r2"
          activeSession={makeSession({ name: 'r2-session' })}
          quickData={makeQuickData() as any}
          compact
        />,
      );
      expect((screen.getByTestId('composer-upload-direct-btn') as HTMLButtonElement).disabled).toBe(false);
      expect((screen.getByTestId('composer-r2-upload-btn') as HTMLButtonElement).disabled).toBe(false);

      rerender(
        <SessionControls
          ws={makeWs() as any}
          connected={true}
          serverId="srv-r2"
          activeSession={null}
          quickData={makeQuickData() as any}
          compact
        />,
      );
      expect((screen.getByTestId('composer-upload-direct-btn') as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByTestId('composer-r2-upload-btn') as HTMLButtonElement).disabled).toBe(true);
    } finally {
      directFileTransferMocks.useUploadFileWithDirectFallbackMock = false;
      setServerR2RelayEnabled(false);
    }
  });

  it('renders split Direct and Relay upload triggers on mobile when R2 is enabled, stacks them vertically on multiline transport, keeps single column on multiline process, and preserves single trigger when R2 is disabled', async () => {
    const { setServerR2RelayEnabled } = await import('../../src/r2-relay-preference.js');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    directFileTransferMocks.useUploadFileWithDirectFallbackMock = true;
    directFileTransferMocks.uploadFileWithDirectFallback.mockResolvedValue({
      ok: true,
      attachment: { id: 'att-mob', serverId: 'srv-mob', daemonPath: '/tmp/mob.txt' },
    });

    try {
      setServerR2RelayEnabled(true);
      const ws = makeWs();
      const { container, rerender } = render(
        <SessionControls
          ws={ws as any}
          serverId="srv-mob"
          activeSession={makeSession({ name: 'mob-r2', runtimeType: 'transport' })}
          quickData={makeQuickData() as any}
        />,
      );

      // Single-line embedded unfocused empty: voice + paste + split(direct, relay) => 4 trailing slots (Send hidden while empty)
      const input = screen.getByRole('textbox') as HTMLDivElement;
      const trailing = container.querySelector('.controls-composer-trailing-actions');
      expect(trailing).toBeTruthy();
      expect(trailing!.classList.contains('controls-composer-trailing-reserve-send')).toBe(false);
      expect(trailing!.querySelector('.composer-upload-split')).toBeTruthy();
      expect(trailing!.querySelector('.btn-paste-embedded')).toBeTruthy();
      expect(trailing!.querySelector('.btn-send-embedded-compact')).toBeNull();
      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
      expect(screen.getByTestId('composer-upload-direct-btn')).toBeTruthy();
      expect(screen.getByTestId('composer-r2-upload-btn')).toBeTruthy();
      expect(input.classList.contains('controls-input-with-trailing-4')).toBe(true);
      expect(container.textContent ?? '').not.toContain('R2↑');

      // Focusing single-line empty composer keeps 4 trailing slots
      fireEvent(input, new FocusEvent('focusin', { bubbles: true }));
      expect(input.classList.contains('controls-input-with-trailing-4')).toBe(true);

      // Direct & Relay single-line clicks route to their respective file inputs cleanly
      const directInput = container.querySelector('input[type="file"]:not([data-testid])') as HTMLInputElement;
      const directClickSpy = vi.spyOn(directInput, 'click').mockImplementation(() => {});
      fireEvent.click(screen.getByTestId('composer-upload-direct-btn'));
      expect(directClickSpy).toHaveBeenCalledTimes(1);

      const r2Input = screen.getByTestId('composer-r2-upload-input') as HTMLInputElement;
      const r2ClickSpy = vi.spyOn(r2Input, 'click').mockImplementation(() => {});
      fireEvent.click(screen.getByTestId('composer-r2-upload-btn'));
      expect(r2ClickSpy).toHaveBeenCalledTimes(1);

      // Multiline stacked mode (transport): moves .composer-upload-split into .composer-mobile-side-actions with stacked buttons
      Object.defineProperty(input, 'clientHeight', { configurable: true, value: 32 });
      Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 44 });
      input.textContent = 'multiline text';
      fireEvent.input(input);

      expect(container.querySelector('.controls-mobile-multiline')).toBeTruthy();
      const sideActions = container.querySelector('.composer-mobile-side-actions');
      expect(sideActions).toBeTruthy();
      expect(sideActions!.querySelector('.composer-upload-split')).toBeTruthy();
      expect(sideActions!.querySelector('.composer-upload-split [data-testid="composer-upload-direct-btn"]')?.className).toContain('btn-attachment-mobile-stacked');
      expect(sideActions!.querySelector('.composer-upload-split [data-testid="composer-r2-upload-btn"]')?.className).toContain('btn-attachment-mobile-stacked');
      expect(sideActions!.querySelector('.composer-delivery-mode-mobile')).toBeTruthy();
      expect(container.querySelector('.controls-composer-trailing-actions .composer-upload-split')).toBeNull();

      // Clicking stacked Relay button selects file with preferRelay: true; Direct omits preferRelay
      fireEvent.click(screen.getByTestId('composer-r2-upload-btn'));
      expect(r2ClickSpy).toHaveBeenCalledTimes(2);
      Object.defineProperty(r2Input, 'files', { configurable: true, value: [new File(['relay'], 'relay.txt')] });
      await act(async () => {
        fireEvent(r2Input, new Event('change', { bubbles: true }));
      });
      await waitFor(() => {
        expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenLastCalledWith(
          expect.objectContaining({ preferRelay: true }),
        );
      });

      fireEvent.click(screen.getByTestId('composer-upload-direct-btn'));
      expect(directClickSpy).toHaveBeenCalledTimes(2);
      Object.defineProperty(directInput, 'files', { configurable: true, value: [new File(['direct'], 'direct.txt')] });
      await act(async () => {
        fireEvent(directInput, new Event('change', { bubbles: true }));
      });
      await waitFor(() => {
        expect(directFileTransferMocks.uploadFileWithDirectFallback.mock.calls.at(-1)?.[0]).not.toHaveProperty('preferRelay', true);
      });

      // Multiline process session: keeps .composer-upload-split inside trailing actions with vertical single-column slot count (4 with voice + paste + send)
      rerender(
        <SessionControls
          ws={ws as any}
          serverId="srv-mob"
          activeSession={makeSession({ name: 'mob-r2-proc', runtimeType: 'process' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(container.querySelector('.controls-mobile-multiline')).toBeTruthy();
      expect(container.querySelector('.composer-mobile-side-actions')).toBeNull();
      expect(container.querySelector('.controls-composer-trailing-actions .composer-upload-split')).toBeTruthy();
      expect(input.classList.contains('controls-input-with-trailing-4')).toBe(true);

      // Expanded mobile composer restores horizontal slot count (5 with voice + paste + split + send)
      fireEvent.click(container.querySelector('.btn-input-expand-floating') as HTMLElement);
      expect(container.querySelector('.controls-composer-mobile-expanded .composer-upload-split')).toBeTruthy();
      expect(input.classList.contains('controls-input-with-trailing-5')).toBe(true);

      // When r2RelayAvailable is false, mobile falls back cleanly to a single direct upload trigger, and restores split buttons reactively when enabled later
      await act(async () => {
        setServerR2RelayEnabled(false);
      });
      rerender(
        <SessionControls
          ws={ws as any}
          serverId="srv-mob"
          activeSession={makeSession({ name: 'mob-no-r2', runtimeType: 'process' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('composer-r2-upload-btn')).toBeNull();
      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
      expect(container.querySelector('.btn-attachment-embedded')).toBeTruthy();

      await act(async () => {
        setServerR2RelayEnabled(true);
      });
      expect(screen.getByTestId('composer-upload-direct-btn')).toBeTruthy();
      expect(screen.getByTestId('composer-r2-upload-btn')).toBeTruthy();
    } finally {
      directFileTransferMocks.useUploadFileWithDirectFallbackMock = false;
      setServerR2RelayEnabled(false);
    }
  });

  it('matches iOS split upload buttons, trailing padding slots, empty send visibility, multiline/expanded layouts, and non-R2 fallback on Android', async () => {
    const { setServerR2RelayEnabled } = await import('../../src/r2-relay-preference.js');
    const prevInnerWidth = window.innerWidth;
    const prevCapacitor = (globalThis as Record<string, unknown>).Capacitor;
    const prevUaDesc = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
    };
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36',
    });
    directFileTransferMocks.useUploadFileWithDirectFallbackMock = true;
    directFileTransferMocks.uploadFileWithDirectFallback.mockResolvedValue({
      ok: true,
      attachment: { id: 'att-and', serverId: 'srv-and', daemonPath: '/tmp/and.txt' },
    });

    try {
      setServerR2RelayEnabled(true);
      const ws = makeWs();
      const { container, rerender } = render(
        <SessionControls
          ws={ws as any}
          serverId="srv-and"
          activeSession={makeSession({ name: 'android-r2', runtimeType: 'transport' })}
          quickData={makeQuickData() as any}
        />,
      );

      // Single-line empty composer on Android mirrors iOS: voice + paste + split(direct, relay) => 4 trailing slots, Send hidden
      const input = screen.getByRole('textbox') as HTMLDivElement;
      const trailing = container.querySelector('.controls-composer-trailing-actions');
      expect(trailing).toBeTruthy();
      expect(trailing!.querySelector('.composer-upload-split')).toBeTruthy();
      expect(trailing!.querySelector('.btn-paste-embedded')).toBeTruthy();
      expect(trailing!.querySelector('.btn-send-embedded-compact')).toBeNull();
      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
      expect(screen.getByTestId('composer-upload-direct-btn')).toBeTruthy();
      expect(screen.getByTestId('composer-r2-upload-btn')).toBeTruthy();
      expect(input.classList.contains('controls-input-with-trailing-4')).toBe(true);

      // Typing content reveals embedded Send and reserves 5 trailing slots
      input.textContent = 'hello';
      fireEvent.input(input);
      expect(trailing!.querySelector('.btn-send-embedded-compact')).toBeTruthy();
      expect(input.classList.contains('controls-input-with-trailing-5')).toBe(true);

      // Clicking Direct opens the 3-item Direct media menu (Take photo, Photo library, Choose files);
      // clicking Relay opens the 3-item Relay media menu; each route respects the chosen transport.
      const androidDirectInput = screen.getByTestId('composer-android-file-upload-input') as HTMLInputElement;
      const cameraInput = screen.getByTestId('composer-camera-upload-input') as HTMLInputElement;
      const galleryInput = screen.getByTestId('composer-gallery-upload-input') as HTMLInputElement;
      expect(cameraInput.getAttribute('accept')).toBe('image/*');
      expect(cameraInput.getAttribute('capture')).toBe('environment');
      expect(galleryInput.getAttribute('accept')).toBe('image/*,video/*');
      expect(galleryInput.multiple).toBe(true);

      const directSpy = vi.spyOn(androidDirectInput, 'click').mockImplementation(() => {});
      const cameraSpy = vi.spyOn(cameraInput, 'click').mockImplementation(() => {});
      const gallerySpy = vi.spyOn(galleryInput, 'click').mockImplementation(() => {});

      fireEvent.click(screen.getByTestId('composer-upload-direct-btn'));
      const directMenu = screen.getByTestId('composer-upload-menu');
      expect(directMenu.getAttribute('data-upload-transport')).toBe('direct');
      expect(screen.getByTestId('composer-upload-camera-btn')).toBeTruthy();
      expect(screen.getByTestId('composer-upload-gallery-btn')).toBeTruthy();
      expect(screen.getByTestId('composer-upload-files-btn')).toBeTruthy();
      fireEvent.click(screen.getByTestId('composer-upload-files-btn'));
      expect(directSpy).toHaveBeenCalledTimes(1);
      Object.defineProperty(androidDirectInput, 'files', { configurable: true, value: [new File(['d'], 'and-direct.txt')] });
      await act(async () => {
        fireEvent(androidDirectInput, new Event('change', { bubbles: true }));
      });
      await waitFor(() => expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(1));
      expect(directFileTransferMocks.uploadFileWithDirectFallback.mock.calls[0]?.[0]).not.toHaveProperty('preferRelay', true);

      // Direct -> Take photo routes direct
      fireEvent.click(screen.getByTestId('composer-upload-direct-btn'));
      fireEvent.click(screen.getByTestId('composer-upload-camera-btn'));
      expect(cameraSpy).toHaveBeenCalledTimes(1);
      Object.defineProperty(cameraInput, 'files', { configurable: true, value: [new File(['c'], 'cam-direct.jpg', { type: 'image/jpeg' })] });
      await act(async () => {
        fireEvent(cameraInput, new Event('change', { bubbles: true }));
      });
      await waitFor(() => expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(2));
      expect(directFileTransferMocks.uploadFileWithDirectFallback.mock.calls[1]?.[0]).not.toHaveProperty('preferRelay', true);

      const relayInput = screen.getByTestId('composer-r2-upload-input') as HTMLInputElement;
      const relaySpy = vi.spyOn(relayInput, 'click').mockImplementation(() => {});
      fireEvent.click(screen.getByTestId('composer-r2-upload-btn'));
      const relayMenu = screen.getByTestId('composer-upload-menu');
      expect(relayMenu.getAttribute('data-upload-transport')).toBe('r2_relay');
      fireEvent.click(screen.getByTestId('composer-upload-files-btn'));
      expect(relaySpy).toHaveBeenCalledTimes(1);
      Object.defineProperty(relayInput, 'files', { configurable: true, value: [new File(['r'], 'and-relay.txt')] });
      await act(async () => {
        fireEvent(relayInput, new Event('change', { bubbles: true }));
      });
      await waitFor(() => expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(3));
      expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenLastCalledWith(
        expect.objectContaining({ serverId: 'srv-and', preferRelay: true }),
      );

      // Relay -> Photo library routes via relay (preferRelay: true)
      fireEvent.click(screen.getByTestId('composer-r2-upload-btn'));
      fireEvent.click(screen.getByTestId('composer-upload-gallery-btn'));
      expect(gallerySpy).toHaveBeenCalledTimes(1);
      Object.defineProperty(galleryInput, 'files', { configurable: true, value: [new File(['g'], 'gal-relay.jpg', { type: 'image/jpeg' })] });
      await act(async () => {
        fireEvent(galleryInput, new Event('change', { bubbles: true }));
      });
      await waitFor(() => expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(4));
      expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenLastCalledWith(
        expect.objectContaining({ serverId: 'srv-and', preferRelay: true }),
      );

      // Multiline stacked transport moves .composer-upload-split to .composer-mobile-side-actions
      Object.defineProperty(input, 'clientHeight', { configurable: true, value: 32 });
      Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 44 });
      fireEvent.input(input);
      expect(container.querySelector('.controls-mobile-multiline .composer-mobile-side-actions .composer-upload-split')).toBeTruthy();

      // Multiline process keeps split buttons vertical inside trailing actions (4 slots with voice + paste + send)
      rerender(
        <SessionControls
          ws={ws as any}
          serverId="srv-and"
          activeSession={makeSession({ name: 'android-r2-proc', runtimeType: 'process' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(container.querySelector('.controls-composer-trailing-actions .composer-upload-split')).toBeTruthy();
      expect(input.classList.contains('controls-input-with-trailing-4')).toBe(true);

      // Expanded mobile composer restores 5-slot split layout
      fireEvent.click(container.querySelector('.btn-input-expand-floating') as HTMLElement);
      expect(container.querySelector('.controls-composer-mobile-expanded .composer-upload-split')).toBeTruthy();
      expect(input.classList.contains('controls-input-with-trailing-5')).toBe(true);

      // Fallback when R2 is disabled renders 1 direct upload button (no + menu) with Take photo / Photo library / Choose files routed direct
      setServerR2RelayEnabled(false);
      rerender(
        <SessionControls
          ws={ws as any}
          serverId="srv-and"
          activeSession={makeSession({ name: 'android-no-r2', runtimeType: 'process' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('composer-r2-upload-btn')).toBeNull();
      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
      const singleBtn = container.querySelector('.btn-attachment-embedded') as HTMLButtonElement;
      expect(singleBtn).toBeTruthy();
      fireEvent.click(singleBtn);
      expect(screen.getByTestId('composer-upload-menu').getAttribute('data-upload-transport')).toBe('direct');
      fireEvent.click(screen.getByTestId('composer-upload-files-btn'));
      expect(directSpy).toHaveBeenCalledTimes(2);
      fireEvent.click(singleBtn);
      fireEvent.click(screen.getByTestId('composer-upload-camera-btn'));
      expect(cameraSpy).toHaveBeenCalledTimes(2);
      Object.defineProperty(cameraInput, 'files', { configurable: true, value: [new File(['c2'], 'cam-no-r2.jpg', { type: 'image/jpeg' })] });
      await act(async () => {
        fireEvent(cameraInput, new Event('change', { bubbles: true }));
      });
      await waitFor(() => expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledTimes(5));
      expect(directFileTransferMocks.uploadFileWithDirectFallback.mock.calls[4]?.[0]).not.toHaveProperty('preferRelay', true);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevInnerWidth });
      if (prevUaDesc) Object.defineProperty(window.navigator, 'userAgent', prevUaDesc);
      if (prevCapacitor === undefined) {
        delete (globalThis as Record<string, unknown>).Capacitor;
      } else {
        (globalThis as Record<string, unknown>).Capacitor = prevCapacitor;
      }
      directFileTransferMocks.useUploadFileWithDirectFallbackMock = false;
      setServerR2RelayEnabled(false);
    }
  });

  it('closes the open upload menu when switching activeSession or serverId across upload-capable scopes (Android split default menu, mobile split default menu, and desktop default menu)', async () => {
    const { setServerR2RelayEnabled, setFileRelayUser, saveServerDefaultUploadTransport } = await import('../../src/r2-relay-preference.js');
    const prevInnerWidth = window.innerWidth;
    const prevCapacitor = (globalThis as Record<string, unknown>).Capacitor;
    directFileTransferMocks.useUploadFileWithDirectFallbackMock = true;
    directFileTransferMocks.uploadFileWithDirectFallback.mockResolvedValue({
      ok: true,
      attachment: { id: 'att-switch', serverId: 'srv-b', daemonPath: '/tmp/switch.txt' },
    });

    try {
      // Android mobile split default context menu closes on session/server switches and reopens cleanly on the new scope.
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      (globalThis as Record<string, unknown>).Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
      };
      setServerR2RelayEnabled(true);
      setFileRelayUser('user-switch');
      saveServerDefaultUploadTransport('user-switch', 'srv-a', 'r2_relay');
      saveServerDefaultUploadTransport('user-switch', 'srv-b', 'r2_relay');
      const { rerender } = render(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-a"
          activeSession={makeSession({ name: 'session-a' })}
          quickData={makeQuickData() as any}
        />,
      );

      expect(screen.queryByTestId('composer-upload-menu-btn')).toBeNull();
      expect(screen.getByTestId('composer-upload-direct-btn')).toBeTruthy();
      fireEvent.contextMenu(screen.getByTestId('composer-r2-upload-btn'));
      expect(screen.getByTestId('composer-upload-menu')).toBeTruthy();

      rerender(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-a"
          activeSession={makeSession({ name: 'session-b' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

      fireEvent.contextMenu(screen.getByTestId('composer-r2-upload-btn'));
      expect(screen.getByTestId('composer-upload-menu')).toBeTruthy();

      rerender(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-b"
          activeSession={makeSession({ name: 'session-b' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

      fireEvent.click(screen.getByTestId('composer-r2-upload-btn'));
      expect(screen.getByTestId('composer-upload-menu').getAttribute('data-upload-transport')).toBe('r2_relay');
      fireEvent.click(screen.getByTestId('composer-upload-files-btn'));
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

      const r2Input = screen.getByTestId('composer-r2-upload-input') as HTMLInputElement;
      const file = new File(['switch-content'], 'switch.txt', { type: 'text/plain' });
      Object.defineProperty(r2Input, 'files', { configurable: true, value: [file] });
      await act(async () => {
        fireEvent(r2Input, new Event('change', { bubbles: true }));
      });
      await waitFor(() => {
        expect(directFileTransferMocks.uploadFileWithDirectFallback).toHaveBeenCalledWith(expect.objectContaining({
          serverId: 'srv-b',
          file,
          preferRelay: true,
        }));
      });

      // Mobile non-Android split default context menu closes on scope switch and updates default dots.
      delete (globalThis as Record<string, unknown>).Capacitor;
      setFileRelayUser('user-switch');
      saveServerDefaultUploadTransport('user-switch', 'srv-a', 'r2_relay');
      saveServerDefaultUploadTransport('user-switch', 'srv-b', null);
      rerender(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-a"
          activeSession={makeSession({ name: 'session-a' })}
          quickData={makeQuickData() as any}
        />,
      );
      fireEvent.contextMenu(screen.getByTestId('composer-r2-upload-btn'));
      expect(screen.getByTestId('composer-upload-menu')).toBeTruthy();
      rerender(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-b"
          activeSession={makeSession({ name: 'session-a' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();

      // Desktop split default context menu also closes on scope switch and updates default dots synchronously.
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      setFileRelayUser('user-switch');
      saveServerDefaultUploadTransport('user-switch', 'srv-a', 'r2_relay');
      saveServerDefaultUploadTransport('user-switch', 'srv-b', null);
      rerender(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-a"
          activeSession={makeSession({ name: 'session-a' })}
          quickData={makeQuickData() as any}
        />,
      );
      const relayBtnA = screen.getByTestId('composer-r2-upload-btn');
      expect(relayBtnA.getAttribute('data-default-transport')).toBe('r2_relay');
      fireEvent.contextMenu(relayBtnA);
      expect(screen.getByTestId('composer-upload-menu')).toBeTruthy();

      rerender(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-b"
          activeSession={makeSession({ name: 'session-a' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('composer-upload-menu')).toBeNull();
      expect(screen.getByTestId('composer-r2-upload-btn').getAttribute('data-default-transport')).toBeNull();
      expect(screen.getByTestId('composer-upload-direct-btn').getAttribute('data-default-transport')).toBeNull();
    } finally {
      if (prevCapacitor === undefined) delete (globalThis as Record<string, unknown>).Capacitor;
      else (globalThis as Record<string, unknown>).Capacitor = prevCapacitor;
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevInnerWidth });
      directFileTransferMocks.useUploadFileWithDirectFallbackMock = false;
      setServerR2RelayEnabled(false);
    }
  });

  it('keeps the upload menu inside desktop .session-pane and dragged .subsession-window clip bounds', async () => {
    const { setServerR2RelayEnabled, setFileRelayUser, saveServerDefaultUploadTransport } = await import('../../src/r2-relay-preference.js');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });

    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    let clipRect = { left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800 };
    let anchorRect = { left: 61, top: 750, right: 93, bottom: 782, width: 32, height: 32 };
    const menuSize = { width: 168, height: 48 };

    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('session-pane') || this.classList.contains('subsession-window')) {
        return { ...clipRect, x: clipRect.left, y: clipRect.top, toJSON: () => clipRect } as DOMRect;
      }
      if (this.classList.contains('composer-upload-menu-anchor')) {
        return { ...anchorRect, x: anchorRect.left, y: anchorRect.top, toJSON: () => anchorRect } as DOMRect;
      }
      if (this.classList.contains('composer-upload-menu')) {
        const isRight = this.classList.contains('is-align-right');
        const isDown = this.classList.contains('is-open-down');
        const left = isRight ? anchorRect.right - menuSize.width : anchorRect.left;
        const top = isDown ? anchorRect.bottom + 6 : anchorRect.top - 6 - menuSize.height;
        const rect = {
          left,
          top,
          right: left + menuSize.width,
          bottom: top + menuSize.height,
          width: menuSize.width,
          height: menuSize.height,
        };
        return { ...rect, x: rect.left, y: rect.top, toJSON: () => rect } as DOMRect;
      }
      return originalGetBoundingClientRect.call(this);
    });

    try {
      setServerR2RelayEnabled(true);
      setFileRelayUser('user-clip');
      saveServerDefaultUploadTransport('user-clip', 'srv-clip', 'r2_relay');

      // 1) Desktop left-edge process composer (anchor x=61..93): right-click menu expands rightward, never x=-75!
      const paneHost = document.createElement('div');
      paneHost.className = 'session-pane';
      paneHost.style.overflow = 'hidden';
      document.body.appendChild(paneHost);

      const { unmount } = render(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-clip"
          activeSession={makeSession({ name: 'desktop-left', runtimeType: 'process' })}
          quickData={makeQuickData() as any}
        />,
        { container: paneHost },
      );

      fireEvent.contextMenu(screen.getByTestId('composer-r2-upload-btn'));
      const leftMenu = screen.getByTestId('composer-upload-menu');
      expect(leftMenu.classList.contains('is-align-left')).toBe(true);
      expect(leftMenu.classList.contains('is-open-up')).toBe(true);
      const leftRect = leftMenu.getBoundingClientRect();
      expect(leftRect.left).toBeGreaterThanOrEqual(clipRect.left);
      expect(leftRect.right).toBeLessThanOrEqual(clipRect.right);
      expect(leftRect.top).toBeGreaterThanOrEqual(clipRect.top);
      unmount();
      paneHost.remove();

      // 2) Dragged floating SubSessionWindow near top-right boundary: right-click menu flips leftward and downward cleanly!
      clipRect = { left: 960, top: 8, right: 1272, bottom: 260, width: 312, height: 252 };
      anchorRect = { left: 1220, top: 38, right: 1252, bottom: 70, width: 32, height: 32 };
      const winHost = document.createElement('div');
      winHost.className = 'subsession-window';
      winHost.style.overflow = 'hidden';
      document.body.appendChild(winHost);

      render(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-clip"
          activeSession={makeSession({ name: 'sub-dragged', runtimeType: 'transport' })}
          quickData={makeQuickData() as any}
        />,
        { container: winHost },
      );

      fireEvent.contextMenu(screen.getByTestId('composer-upload-direct-btn'));
      const draggedMenu = screen.getByTestId('composer-upload-menu');
      expect(draggedMenu.classList.contains('is-align-right')).toBe(true);
      expect(draggedMenu.classList.contains('is-open-down')).toBe(true);
      const draggedRect = draggedMenu.getBoundingClientRect();
      expect(draggedRect.left).toBeGreaterThanOrEqual(clipRect.left);
      expect(draggedRect.right).toBeLessThanOrEqual(clipRect.right);
      expect(draggedRect.top).toBeGreaterThanOrEqual(clipRect.top);
      expect(draggedRect.bottom).toBeLessThanOrEqual(clipRect.bottom);
      winHost.remove();
    } finally {
      saveServerDefaultUploadTransport('user-clip', 'srv-clip', null);
      rectSpy.mockRestore();
      setServerR2RelayEnabled(false);
    }
  });

  it('converts available viewport width by getActiveCssZoom() before writing CSS maxWidth and comparing against 168px minWidth', async () => {
    const { setServerR2RelayEnabled, setFileRelayUser, saveServerDefaultUploadTransport } = await import('../../src/r2-relay-preference.js');
    const prevInnerWidth = window.innerWidth;
    const prevInnerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 360 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 780 });

    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    let anchorRect = { left: 296, top: 700, right: 344, bottom: 744, width: 48, height: 44 };
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('composer-upload-menu-anchor')) {
        return { ...anchorRect, x: anchorRect.left, y: anchorRect.top, toJSON: () => anchorRect } as DOMRect;
      }
      if (this.classList.contains('composer-upload-menu')) {
        const rect = { left: 20, top: 610, right: 344, bottom: 694, width: 324, height: 84 };
        return { ...rect, x: rect.left, y: rect.top, toJSON: () => rect } as DOMRect;
      }
      return originalGetBoundingClientRect.call(this);
    });

    try {
      setServerR2RelayEnabled(true);
      setFileRelayUser('user-zoom');
      saveServerDefaultUploadTransport('user-zoom', 'srv-zoom', 'r2_relay');
      applyUiScale(150);

      const { unmount } = render(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-zoom"
          activeSession={makeSession({ name: 'mobile-zoom', runtimeType: 'process' })}
          quickData={makeQuickData() as any}
        />,
      );

      fireEvent.contextMenu(screen.getByTestId('composer-r2-upload-btn'));
      const menu = screen.getByTestId('composer-upload-menu');
      // Available viewport width = 344px leftward; at 150% zoom -> 344 / 1.5 = 229.33 CSS px -> floor - 4 = 225px CSS maxWidth.
      expect(menu.style.maxWidth).toBe('225px');
      expect(menu.style.minWidth).toBe('');

      // Narrow clip where zoomed viewport space >= 168px (200px) yet CSS space < 168px (200 / 1.5 = 133.3px -> 129px).
      anchorRect = { left: 180, top: 700, right: 200, bottom: 744, width: 20, height: 44 };
      await act(async () => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(menu.style.maxWidth).toBe('129px');
      expect(menu.style.minWidth).toBe('0px');
      unmount();
    } finally {
      applyUiScale(100);
      saveServerDefaultUploadTransport('user-zoom', 'srv-zoom', null);
      rectSpy.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevInnerWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevInnerHeight });
      setServerR2RelayEnabled(false);
    }
  });

  describe('Stop button haptic feedback', () => {
    it('triggers haptic feedback once when clicking .shortcut-btn-stop directly without queued messages', () => {
      const hapticSpy = vi.spyOn(haptics, 'triggerHaptic');
      try {
        const ws = makeWs();
        render(
          <SessionControls
            ws={ws as any}
            activeSession={makeSession({
              name: 'qwen-session',
              agentType: 'qwen',
              runtimeType: 'transport',
              state: 'running',
              transportPendingMessageEntries: [],
            })}
            quickData={makeQuickData() as any}
          />,
        );

        const stop = screen.getByRole('button', { name: /^stop$/i });
        fireEvent.click(stop);

        expect(hapticSpy).toHaveBeenCalledWith('medium', 20);
        expect(hapticSpy).toHaveBeenCalledTimes(1);
      } finally {
        hapticSpy.mockRestore();
      }
    });

    it('triggers haptic feedback on pointerDown and prevents double-trigger on synthetic click', () => {
      const hapticSpy = vi.spyOn(haptics, 'triggerHaptic');
      try {
        const ws = makeWs();
        render(
          <SessionControls
            ws={ws as any}
            activeSession={makeSession({
              name: 'qwen-session',
              agentType: 'qwen',
              runtimeType: 'transport',
              state: 'running',
              transportPendingMessageEntries: [],
            })}
            quickData={makeQuickData() as any}
          />,
        );

        const stop = screen.getByRole('button', { name: /^stop$/i });
        fireEvent.pointerDown(stop);
        expect(hapticSpy).toHaveBeenCalledWith('medium', 20);
        expect(hapticSpy).toHaveBeenCalledTimes(1);

        fireEvent.click(stop, { detail: 1 });
        expect(hapticSpy).toHaveBeenCalledTimes(1);
      } finally {
        hapticSpy.mockRestore();
      }
    });

    it('triggers haptic feedback when pressing stop with queued messages without duplicate on synthetic click', () => {
      const hapticSpy = vi.spyOn(haptics, 'triggerHaptic');
      try {
        const ws = makeWs();
        render(
          <SessionControls
            ws={ws as any}
            activeSession={makeSession({
              name: 'qwen-session',
              agentType: 'qwen',
              runtimeType: 'transport',
              state: 'running',
              transportPendingMessageEntries: [
                { clientMessageId: 'msg-haptic-1', text: 'queued for haptic stop' },
              ],
            })}
            quickData={makeQuickData() as any}
          />,
        );

        const stop = screen.getByRole('button', { name: /^stop$/i });
        fireEvent.pointerDown(stop);
        expect(hapticSpy).toHaveBeenCalledWith('medium', 20);
        expect(hapticSpy).toHaveBeenCalledTimes(1);

        fireEvent.click(stop, { detail: 1 });
        expect(hapticSpy).toHaveBeenCalledTimes(1);
      } finally {
        hapticSpy.mockRestore();
      }
    });

    it('pressing Escape key does NOT trigger haptic feedback', () => {
      const hapticSpy = vi.spyOn(haptics, 'triggerHaptic');
      try {
        const ws = makeWs();
        render(
          <SessionControls
            ws={ws as any}
            activeSession={makeSession({
              name: 'qwen-session',
              agentType: 'qwen',
              runtimeType: 'transport',
              state: 'running',
            })}
            quickData={makeQuickData() as any}
          />,
        );

        const input = screen.getByRole('textbox') as HTMLDivElement;
        input.focus();
        fireEvent.keyDown(input, { key: 'Escape' });

        expectUrgentCancelPayload(ws, { sessionName: 'qwen-session' });
        expect(hapticSpy).not.toHaveBeenCalled();
      } finally {
        hapticSpy.mockRestore();
      }
    });
  });

  describe('inline voice auto-expand, tail scroll, and network error auto-stop', () => {
    it('auto-expands desktop composer past sharedComposerHeight during/after inline dictation, scrolls to tail, and restores height on clear or manual resize', () => {
      localStorage.setItem(COMPOSER_HEIGHT_STORAGE_KEY, '72');
      let onErrorCb: ((err: string) => void) | undefined;
      voiceOverlayMock.startListening = vi.fn(async (onResult, onListeningChange, onError) => {
        voiceOverlayMock.onResult = onResult;
        voiceOverlayMock.onListeningChange = onListeningChange ?? null;
        onErrorCb = onError;
        onListeningChange?.(true);
        return true;
      });
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          connected
          activeSession={makeSession({ name: 'deck_brain', state: 'idle' })}
          quickData={makeQuickData() as any}
        />,
      );

      const input = screen.getByRole('textbox') as HTMLDivElement;
      expect(input.style.height).toBe('72px');
      expect(input.style.maxHeight).toBe('72px');
      expect(input.classList.contains('controls-input-inline-voice-expanded')).toBe(false);

      let fakeScrollHeight = 72;
      Object.defineProperty(input, 'scrollHeight', { configurable: true, get: () => fakeScrollHeight });
      Object.defineProperty(input, 'clientHeight', { configurable: true, get: () => 240 });

      act(() => input.focus());
      const mic = document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
      expect(mic).toBeTruthy();
      fireEvent.click(mic);
      expect(mic.classList.contains('btn-voice-inline-active')).toBe(true);
      expect(input.classList.contains('controls-input-inline-voice-expanded')).toBe(true);
      expect(input.style.height).toBe('auto');
      expect(input.style.minHeight).toBe('72px');
      expect(input.style.maxHeight).toBe('240px');

      fakeScrollHeight = 320;
      act(() => {
        voiceOverlayMock.onResult?.('line1\nline2\nline3\nline4\nline5', false);
      });
      expect(input.scrollTop).toBe(320);

      // Network failure auto-stops inline voice cleanly, preserves dictated text + expanded state + scroll position, and shows clear warning
      fakeScrollHeight = 360;
      act(() => {
        onErrorCb?.('ws_heartbeat_timeout');
      });
      expect(mic.classList.contains('btn-voice-inline-active')).toBe(false);
      expect(mic.getAttribute('aria-pressed')).toBe('false');
      expect(input.textContent).toBe('line1\nline2\nline3\nline4\nline5');
      expect(input.classList.contains('controls-input-inline-voice-expanded')).toBe(true);
      expect(input.style.height).toBe('auto');
      expect(input.scrollTop).toBe(360);
      expect(document.body.textContent).toContain('network_error_stopped');

      // Manual resize restores explicit sharedComposerHeight lock
      const resizeEdge = screen.getByRole('separator', { name: 'Resize message input from top edge' });
      fireEvent.keyDown(resizeEdge, { key: 'ArrowUp' });
      expect(input.classList.contains('controls-input-inline-voice-expanded')).toBe(false);
      expect(input.style.height).not.toBe('auto');

      // Re-start and send -> clearing composer resets expanded class back to stored sharedComposerHeight
      fireEvent.click(mic);
      act(() => {
        voiceOverlayMock.onResult?.('after resize dictation', true);
      });
      expect(input.classList.contains('controls-input-inline-voice-expanded')).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: /send/i }));
      expect(input.classList.contains('controls-input-inline-voice-expanded')).toBe(false);
      expect(input.style.maxHeight).toBe(input.style.height);
    });

    it('expands compact subcard and mobile composers for inline voice, keeps tail scrolled even when unfocused, and warns if startListening returns false', async () => {
      const ws = makeWs();
      const view = render(
        <SessionControls
          ws={ws as any}
          compact
          activeSession={makeSession({ name: 'deck_sub_1', state: 'idle' })}
          quickData={makeQuickData() as any}
        />,
      );

      const input = screen.getByRole('textbox') as HTMLDivElement;
      let subScrollHeight = 40;
      Object.defineProperty(input, 'scrollHeight', { configurable: true, get: () => subScrollHeight });
      Object.defineProperty(input, 'clientHeight', { configurable: true, get: () => 160 });

      act(() => input.focus());
      const mic = document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
      expect(mic).toBeTruthy();
      fireEvent.click(mic);
      expect(input.classList.contains('controls-input-inline-voice-expanded')).toBe(true);

      act(() => input.blur());
      subScrollHeight = 280;
      act(() => {
        voiceOverlayMock.onResult?.('compact line 1\ncompact line 2\ncompact line 3', false);
      });
      expect(input.scrollTop).toBe(280);

      // Stopping while unfocused still scrolls to tail and keeps expanded class
      subScrollHeight = 310;
      fireEvent.click(mic);
      expect(input.classList.contains('controls-input-inline-voice-expanded')).toBe(true);
      expect(input.scrollTop).toBe(310);
      view.unmount();

      // Mobile startListening returning false without onError -> auto-stops and surfaces clear warning
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      voiceOverlayMock.startListening = vi.fn(async () => false);
      render(
        <SessionControls
          ws={ws as any}
          activeSession={makeSession({ name: 'deck_brain', state: 'idle' })}
          quickData={makeQuickData() as any}
        />,
      );
      const mobileInput = screen.getByRole('textbox') as HTMLDivElement;
      act(() => mobileInput.focus());
      const mobileMic = document.querySelector('.btn-voice-embedded.btn-voice-embedded-compact') as HTMLButtonElement;
      expect(mobileMic).toBeTruthy();
      fireEvent.click(mobileMic);
      await waitFor(() => expect(mobileMic.classList.contains('btn-voice-inline-active')).toBe(false));
      expect(document.body.textContent).toContain('network_error_stopped');
    });

    it('scrolls to caretAfterSegment rather than suffix end during unfocused stop and draining results when a long multi-line suffix exists', () => {
      const ws = makeWs();
      const longSuffix = Array.from({ length: 12 }, (_, i) => `suffix-line-${i}`).join('\n');
      render(
        <SessionControls
          ws={ws as any}
          connected
          activeSession={makeSession({ name: 'deck_brain', state: 'idle' })}
          quickData={makeQuickData() as any}
        />,
      );

      const input = screen.getByRole('textbox') as HTMLDivElement;
      const fullInitial = `prefix ${longSuffix}`;
      input.textContent = fullInitial;
      fireEvent.input(input);
      Object.defineProperty(input, 'scrollHeight', { configurable: true, get: () => 600 });
      Object.defineProperty(input, 'clientHeight', { configurable: true, get: () => 120 });
      vi.spyOn(input, 'getBoundingClientRect').mockReturnValue({
        top: 100, bottom: 220, left: 0, right: 300, width: 300, height: 120, x: 0, y: 100, toJSON: () => ({}),
      } as DOMRect);

      // Place caret after "prefix " (offset 7, before long multi-line suffix)
      act(() => input.focus());
      const sel = window.getSelection()!;
      const initRange = document.createRange();
      initRange.setStart(input.firstChild as Text, 7);
      initRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(initRange);

      const origGetClientRects = Range.prototype.getClientRects;
      Range.prototype.getClientRects = function () {
        const containerText = this.startContainer.textContent ?? '';
        // When measuring near the end of dictated segment (before long suffix), report rect below root bottom (260..280)
        if (this.startOffset > 7 && this.startOffset < containerText.indexOf('suffix-line-0') + 2) {
          const top = 260 - input.scrollTop;
          const bottom = 280 - input.scrollTop;
          return [{ top, bottom, left: 10, right: 20, width: 10, height: 20, x: 10, y: top, toJSON: () => ({}) }] as unknown as DOMRectList;
        }
        return origGetClientRects.call(this);
      };

      try {
        const mic = document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
        fireEvent.click(mic);
        act(() => {
          voiceOverlayMock.onResult?.('dictated middle', false);
        });

        // Blur, stop (entering drain), and receive a draining trailing update -> must stay anchored at dictated position (~68), NOT jump to scrollHeight (600)
        act(() => input.blur());
        sel.removeAllRanges();
        input.scrollTop = 0;
        fireEvent.click(mic);
        expect(input.scrollTop).toBe(68);

        input.scrollTop = 0;
        act(() => {
          voiceOverlayMock.onResult?.('dictated middle final', true);
        });
        expect(input.scrollTop).toBe(68);
        expect(input.scrollTop).toBeLessThan(200);
        expect(sel.rangeCount).toBe(0);
      } finally {
        Range.prototype.getClientRects = origGetClientRects;
      }
    });

    it('launches inline composer voice for pendingVoiceOpenNonce when enabled, waits through inputDisabled until enabled, focuses if already active, and falls back once when unavailable', async () => {
      const onConsumed = vi.fn();
      const ws = makeWs();
      const view = render(
        <SessionControls
          ws={ws as any}
          connected
          activeSession={null}
          quickData={makeQuickData() as any}
          pendingVoiceOpenNonce={1}
          onPendingVoiceOpenConsumed={onConsumed}
        />,
      );

      // While inputDisabled (!hasSession), nonce MUST NOT be consumed or discarded; voice waits until composer is enabled.
      expect(onConsumed).not.toHaveBeenCalled();
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'voice-overlay-close' })).toBeNull();

      // Once active enabled session mounts with the same nonce (1), inline voice starts immediately and consumes nonce 1.
      view.rerender(
        <SessionControls
          ws={ws as any}
          connected
          activeSession={makeSession({ name: 'voice-enabled' })}
          quickData={makeQuickData() as any}
          pendingVoiceOpenNonce={1}
          onPendingVoiceOpenConsumed={onConsumed}
        />,
      );
      await waitFor(() => expect(onConsumed).toHaveBeenCalledWith(1));
      await waitFor(() => expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole('button', { name: 'voice-overlay-close' })).toBeNull();
      const input = screen.getByRole('textbox') as HTMLDivElement;
      expect(document.activeElement).toBe(input);

      // Triggering another nonce while inline voice is already active focuses composer without restarting VoiceInput or opening VoiceOverlay.
      act(() => input.blur());
      expect(document.activeElement).not.toBe(input);
      view.rerender(
        <SessionControls
          ws={ws as any}
          connected
          activeSession={makeSession({ name: 'voice-enabled' })}
          quickData={makeQuickData() as any}
          pendingVoiceOpenNonce={3}
          onPendingVoiceOpenConsumed={onConsumed}
        />,
      );
      await waitFor(() => expect(onConsumed).toHaveBeenCalledWith(3));
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('button', { name: 'voice-overlay-close' })).toBeNull();
      expect(document.activeElement).toBe(input);

      // Stop inline voice, then simulate unavailable VoiceInput -> falls back once per nonce to VoiceOverlay.
      const activeMic = document.querySelector('.btn-voice-inline-active') as HTMLButtonElement;
      expect(activeMic).toBeTruthy();
      fireEvent.click(activeMic);
      await waitFor(() => expect(document.querySelector('.btn-voice-inline-active')).toBeNull());

      voiceOverlayMock.inputAvailable = false;
      try {
        view.rerender(
          <SessionControls
            ws={ws as any}
            connected
            activeSession={makeSession({ name: 'voice-enabled' })}
            quickData={makeQuickData() as any}
            pendingVoiceOpenNonce={4}
            onPendingVoiceOpenConsumed={onConsumed}
          />,
        );
        await waitFor(() => expect(onConsumed).toHaveBeenCalledWith(4));
        expect(screen.getByRole('button', { name: 'voice-overlay-close' })).toBeTruthy();
        expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);

        // Closing VoiceOverlay and re-rendering with the same nonce does not re-open it.
        fireEvent.click(screen.getByRole('button', { name: 'voice-overlay-close' }));
        expect(screen.queryByRole('button', { name: 'voice-overlay-close' })).toBeNull();
        view.rerender(
          <SessionControls
            ws={ws as any}
            connected
            activeSession={makeSession({ name: 'voice-enabled' })}
            quickData={makeQuickData() as any}
            pendingVoiceOpenNonce={4}
            onPendingVoiceOpenConsumed={onConsumed}
          />,
        );
        expect(screen.queryByRole('button', { name: 'voice-overlay-close' })).toBeNull();
      } finally {
        voiceOverlayMock.inputAvailable = true;
        view.unmount();
      }
    });

    it('applies non-blocking polishTranscriptViaNativePro after inline voice stop without overwriting manual edits or sent messages', async () => {
      const polishTranscript = vi.fn();
      vi.stubGlobal('Capacitor', {
        isNativePlatform: () => true,
        Plugins: {
          ImcodesPro: {
            polishTranscript,
          },
        },
      });
      mockI18n.resolvedLanguage = 'en';

      try {
        const ws = makeWs();
        const view = render(
          <SessionControls
            ws={ws as any}
            connected
            activeSession={makeSession({ name: 'voice-polish', project: 'codedeck' })}
            quickData={makeQuickData() as any}
          />,
        );

        const input = screen.getByRole('textbox') as HTMLDivElement;

        // 1. Whitespace-only dictation skips native polish completely.
        act(() => input.focus());
        fireEvent.click(document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement);
        await waitFor(() => expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1));
        act(() => {
          voiceOverlayMock.onResult?.('   ', true);
        });
        fireEvent.click(document.querySelector('.btn-voice-inline-active') as HTMLButtonElement);
        await waitFor(() => expect(voiceOverlayMock.stopListening).toHaveBeenCalledTimes(1));
        expect(polishTranscript).not.toHaveBeenCalled();

        // 2. Non-empty inline dictation polishes only the dictated segment, preserving prefix & suffix.
        let resolveSegmentPolish!: (value: { text: string }) => void;
        polishTranscript.mockImplementationOnce(
          () => new Promise<{ text: string }>((resolve) => {
            resolveSegmentPolish = resolve;
          }),
        );
        input.textContent = 'prefix  suffix';
        fireEvent.input(input);
        const sel = window.getSelection()!;
        const caretRange = document.createRange();
        caretRange.setStart(input.firstChild as Text, 7);
        caretRange.collapse(true);
        sel.removeAllRanges();
        sel.addRange(caretRange);

        fireEvent.click(document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement);
        await waitFor(() => expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(2));
        act(() => {
          voiceOverlayMock.onResult?.('raw words', false);
        });
        expect(input.textContent).toBe('prefix raw words suffix');
        fireEvent.click(document.querySelector('.btn-voice-inline-active') as HTMLButtonElement);
        await waitFor(() => expect(polishTranscript).toHaveBeenCalledTimes(1));
        expect(polishTranscript).toHaveBeenLastCalledWith({
          text: 'raw words',
          project: 'codedeck',
          language: 'en',
        });

        await act(async () => {
          resolveSegmentPolish({ text: 'Polished words.' });
          await Promise.resolve();
        });
        await waitFor(() => expect(input.textContent).toBe('prefix Polished words. suffix'));

        // 3. Manual composer edit while polish is in-flight prevents overwriting the user's edit.
        let resolveEditedPolish!: (value: { text: string }) => void;
        polishTranscript.mockImplementationOnce(
          () => new Promise<{ text: string }>((resolve) => {
            resolveEditedPolish = resolve;
          }),
        );
        input.textContent = '';
        fireEvent.input(input);
        act(() => input.focus());
        fireEvent.click(document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement);
        await waitFor(() => expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(3));
        act(() => {
          voiceOverlayMock.onResult?.('rough draft', true);
        });
        fireEvent.click(document.querySelector('.btn-voice-inline-active') as HTMLButtonElement);
        await waitFor(() => expect(polishTranscript).toHaveBeenCalledTimes(2));

        input.textContent = 'manual replacement';
        fireEvent.input(input);
        await act(async () => {
          resolveEditedPolish({ text: 'Stale polish' });
          await Promise.resolve();
        });
        expect(input.textContent).toBe('manual replacement');

        // 4. Synchronous send while polish is in-flight sends immediately and does not resurrect text in composer.
        let resolveSentPolish!: (value: { text: string }) => void;
        polishTranscript.mockImplementationOnce(
          () => new Promise<{ text: string }>((resolve) => {
            resolveSentPolish = resolve;
          }),
        );
        input.textContent = '';
        fireEvent.input(input);
        act(() => input.focus());
        fireEvent.click(document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement);
        await waitFor(() => expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(4));
        act(() => {
          voiceOverlayMock.onResult?.('send immediately', true);
        });
        fireEvent.click(document.querySelector('.btn-voice-inline-active') as HTMLButtonElement);
        await waitFor(() => expect(polishTranscript).toHaveBeenCalledTimes(3));

        fireEvent.click(screen.getByRole('button', { name: /send/i }));
        expectLastSendPayload(ws, { sessionName: 'voice-polish', text: 'send immediately' });
        expect(input.textContent).toBe('');

        await act(async () => {
          resolveSentPolish({ text: 'Send immediately, polished.' });
          await Promise.resolve();
        });
        expect(input.textContent).toBe('');

        // 5. Rejected polish call fails open quietly and preserves raw dictated text.
        polishTranscript.mockRejectedValueOnce(new Error('apple-intelligence-unavailable'));
        act(() => input.focus());
        fireEvent.click(document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement);
        await waitFor(() => expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(5));
        act(() => {
          voiceOverlayMock.onResult?.('keep raw text', true);
        });
        fireEvent.click(document.querySelector('.btn-voice-inline-active') as HTMLButtonElement);
        await waitFor(() => expect(polishTranscript).toHaveBeenCalledTimes(4));
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(input.textContent).toBe('keep raw text');
        view.unmount();
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  it('caches mobile composer computed styles and avoids redundant scrollHeight reflows on vertical-only viewport resize', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    const origGetComputedStyle = window.getComputedStyle;
    let scrollHeightReads = 0;
    let getComputedStyleReads = 0;
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-mobile-reflow-cache"
        activeSession={makeTransportSession({ name: 'transport-mobile-reflow-cache' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.style.lineHeight = '23.2px';
    input.style.paddingTop = '7px';
    input.style.paddingBottom = '7px';
    Object.defineProperty(input, 'scrollHeight', {
      configurable: true,
      get: () => {
        scrollHeightReads += 1;
        return 37;
      },
    });
    const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((elt, pseudo) => {
      if (elt === input) getComputedStyleReads += 1;
      return origGetComputedStyle.call(window, elt, pseudo);
    });

    try {
      // First styled input caches computed lineHeight/padding and measures scrollHeight at most once.
      input.textContent = 'hello';
      fireEvent.input(input);
      expect(getComputedStyleReads).toBe(1);
      expect(scrollHeightReads).toBe(1);
      expect(container.querySelector('.controls-mobile-multiline')).toBeNull();

      // Vertical-only resize (soft keyboard animation) must not trigger composer reflows.
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 520 });
      fireEvent(window, new Event('resize'));
      expect(getComputedStyleReads).toBe(1);
      expect(scrollHeightReads).toBe(1);

      // Clearing styled input (childNodes === 0) exits cleanly without extra getComputedStyle/scrollHeight reads.
      input.textContent = '';
      fireEvent.input(input);
      expect(getComputedStyleReads).toBe(1);
      expect(scrollHeightReads).toBe(1);
    } finally {
      styleSpy.mockRestore();
    }
  });

  it('remeasures mobile composer on nested <br> structural edits and composer clientWidth changes despite identical textContent, child count, and innerWidth', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    let scrollHeightValue = 37;
    let clientWidthValue = 320;
    const { container } = render(
      <SessionControls
        ws={makeWs() as any}
        serverId="srv-mobile-structural-edit"
        activeSession={makeTransportSession({ name: 'transport-mobile-structural-edit' })}
        quickData={makeQuickData() as any}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLDivElement;
    input.style.lineHeight = '23.2px';
    input.style.paddingTop = '7px';
    input.style.paddingBottom = '7px';
    Object.defineProperty(input, 'clientWidth', { configurable: true, get: () => clientWidthValue });
    Object.defineProperty(input, 'scrollHeight', { configurable: true, get: () => scrollHeightValue });

    // Initial two-child inline structure: textContent === 'firstsecond', childNodes.length === 2, 1 line (37px).
    input.innerHTML = '<span>first</span>second';
    fireEvent.input(input);
    expect(input.textContent).toBe('firstsecond');
    expect(input.childNodes).toHaveLength(2);
    expect(container.querySelector('.controls-mobile-multiline')).toBeNull();

    // Nested <br> preserves textContent ('firstsecond') and top-level child count (2) while wrapping to 2 lines (60px).
    scrollHeightValue = 60;
    input.innerHTML = '<span>first<br></span>second';
    fireEvent.input(input);
    expect(input.textContent).toBe('firstsecond');
    expect(input.childNodes).toHaveLength(2);
    expect(container.querySelector('.controls-mobile-multiline')).toBeTruthy();

    // Removing the nested <br> toggles controls-mobile-multiline back off.
    scrollHeightValue = 37;
    input.innerHTML = '<span>first</span>second';
    fireEvent.input(input);
    expect(container.querySelector('.controls-mobile-multiline')).toBeNull();

    // Composer width narrowing under the same window.innerWidth (390px) triggers remeasurement cleanly.
    clientWidthValue = 210;
    scrollHeightValue = 60;
    fireEvent(window, new Event('resize'));
    expect(container.querySelector('.controls-mobile-multiline')).toBeTruthy();
  });

  describe('auto_dictate_on_focus preference and prompt', () => {
    beforeEach(() => {
      __resetPrefCacheForTests();
      saveUserPrefMock.mockClear();
    });

    afterEach(() => {
      __resetPrefCacheForTests();
    });

    it('surfaces non-blocking prompt on first user composer click when undecided, saves choice, and starts inline dictation if enabled', async () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      getUserPrefMock.mockResolvedValue(null);
      const view = render(
        <SessionControls ws={makeWs() as any} serverId="srv-auto-null" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const input = screen.getByRole('textbox') as HTMLDivElement;

      // Never shows before click or on programmatic focus
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();
      act(() => input.focus());
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();

      // User click reveals non-blocking prompt
      fireEvent.click(input);
      expect(screen.getByTestId('auto-dictate-prompt')).toBeTruthy();
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();

      // Clicking Enable persists true and immediately starts inline dictation
      fireEvent.click(screen.getByTestId('auto-dictate-enable-btn'));
      expect(saveUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, true);
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
      view.unmount();

      // Re-mount undecided and choose "No thanks" -> saves false without dictating
      __resetPrefCacheForTests();
      saveUserPrefMock.mockClear();
      voiceOverlayMock.startListening?.mockClear();
      getUserPrefMock.mockResolvedValue(null);
      render(
        <SessionControls ws={makeWs() as any} serverId="srv-auto-decline" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const input2 = screen.getByRole('textbox') as HTMLDivElement;
      fireEvent.click(input2);
      expect(screen.getByTestId('auto-dictate-prompt')).toBeTruthy();
      fireEvent.click(screen.getByTestId('auto-dictate-decline-btn'));
      expect(saveUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, false);
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();
    });

    it('auto-starts inline dictation on desktop click and mobile short tap when enabled, suppresses repeat until blur after manual stop, and leaves programmatic focus untouched', async () => {
      getUserPrefMock.mockImplementation(async (key: unknown) => (
        key === PREF_KEY_AUTO_DICTATE_ON_FOCUS ? true : null
      ));

      // Desktop click flow
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      const view = render(
        <SessionControls ws={makeWs() as any} serverId="srv-auto-on" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const desktopInput = screen.getByRole('textbox') as HTMLDivElement;
      const desktopMic = document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;

      // Programmatic focus does not auto-start dictation
      act(() => desktopInput.focus());
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();
      act(() => desktopInput.blur());

      // User click starts inline dictation
      fireEvent.click(desktopInput);
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
      expect(desktopMic.classList.contains('btn-voice-inline-active')).toBe(true);

      // Manual stop while focused suppresses immediate restart on subsequent clicks inside composer
      fireEvent.click(desktopMic);
      expect(voiceOverlayMock.stopListening).toHaveBeenCalledTimes(1);
      fireEvent.click(desktopInput);
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);

      // Blurring then clicking composer again restarts inline dictation
      act(() => desktopInput.blur());
      fireEvent.click(desktopInput);
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(2);
      view.unmount();

      // Mobile touch short-tap flow
      __resetPrefCacheForTests();
      voiceOverlayMock.startListening?.mockClear();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      getUserPrefMock.mockImplementation(async (key: unknown) => (
        key === PREF_KEY_AUTO_DICTATE_ON_FOCUS ? true : null
      ));
      render(
        <SessionControls ws={makeWs() as any} serverId="srv-auto-mob" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const mobInput = screen.getByRole('textbox') as HTMLDivElement;
      fireEvent.pointerDown(mobInput, { pointerId: 1, button: 0, pointerType: 'touch', isPrimary: true, clientX: 20, clientY: 20 });
      fireEvent.pointerUp(mobInput, { pointerId: 1, button: 0, pointerType: 'touch', isPrimary: true, clientX: 20, clientY: 20 });
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
    });

    it('never triggers auto-dictate or prompt on non-tap pointermove, cancelled touch, or failed hold, and fires once on paired click if pointerup focus initially failed', async () => {
      const dispatchTouchPointer = (el: Element, type: string, clientX: number, clientY: number, pointerId: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.assign(ev, { clientX, clientY, pointerId, pointerType: 'touch', isPrimary: true, button: 0 });
        fireEvent(el, ev);
      };

      // 1. pref === true: move past slop + pointercancel + failed hold do NOT start inline voice
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      getUserPrefMock.mockImplementation(async (key: unknown) => (
        key === PREF_KEY_AUTO_DICTATE_ON_FOCUS ? true : null
      ));
      const viewTrue = render(
        <SessionControls ws={makeWs() as any} serverId="srv-auto-nontap-true" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const inputTrue = screen.getByRole('textbox') as HTMLDivElement;

      // Drag / move past slop before release
      dispatchTouchPointer(inputTrue, 'pointerdown', 20, 20, 10);
      dispatchTouchPointer(inputTrue, 'pointermove', 38, 20, 10);
      dispatchTouchPointer(inputTrue, 'pointerup', 38, 20, 10);
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();

      // Blur back to unfocused, then pointerCancel
      act(() => inputTrue.blur());
      dispatchTouchPointer(inputTrue, 'pointerdown', 20, 20, 11);
      dispatchTouchPointer(inputTrue, 'pointercancel', 20, 20, 11);
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();

      // Paired click rescue: pointerUp fails initial focus(), then paired genuine click confirms focus and fires auto-dictate once
      act(() => inputTrue.blur());
      const origFocus = inputTrue.focus.bind(inputTrue);
      let failNextFocus = true;
      vi.spyOn(inputTrue, 'focus').mockImplementation((opts?: FocusOptions) => {
        if (failNextFocus) {
          failNextFocus = false;
          return;
        }
        origFocus(opts);
      });
      dispatchTouchPointer(inputTrue, 'pointerdown', 20, 20, 12);
      dispatchTouchPointer(inputTrue, 'pointerup', 20, 20, 12);
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();
      fireEvent.click(inputTrue, { button: 0, clientX: 20, clientY: 20 });
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
      // Stop first active inline voice, blur, then verify a successful pointerUp triggers once and its trailing synthetic click does not double-trigger
      fireEvent.click(document.querySelector('.btn-voice-inline-active') as HTMLButtonElement);
      act(() => inputTrue.blur());
      dispatchTouchPointer(inputTrue, 'pointerdown', 20, 20, 13);
      dispatchTouchPointer(inputTrue, 'pointerup', 20, 20, 13);
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(2);
      fireEvent.click(inputTrue, { button: 0, clientX: 20, clientY: 20 });
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(2);
      viewTrue.unmount();

      // 2. pref === null: move / pointercancel do NOT surface auto-dictate-prompt; paired click after focus failure DOES surface it once
      __resetPrefCacheForTests();
      voiceOverlayMock.startListening?.mockClear();
      getUserPrefMock.mockResolvedValue(null);
      render(
        <SessionControls ws={makeWs() as any} serverId="srv-auto-nontap-null" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const inputNull = screen.getByRole('textbox') as HTMLDivElement;

      dispatchTouchPointer(inputNull, 'pointerdown', 20, 20, 20);
      dispatchTouchPointer(inputNull, 'pointermove', 40, 20, 20);
      dispatchTouchPointer(inputNull, 'pointerup', 40, 20, 20);
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();

      act(() => inputNull.blur());
      dispatchTouchPointer(inputNull, 'pointerdown', 20, 20, 21);
      dispatchTouchPointer(inputNull, 'pointercancel', 20, 20, 21);
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();

      act(() => inputNull.blur());
      const origNullFocus = inputNull.focus.bind(inputNull);
      let failNullFocus = true;
      vi.spyOn(inputNull, 'focus').mockImplementation((opts?: FocusOptions) => {
        if (failNullFocus) {
          failNullFocus = false;
          return;
        }
        origNullFocus(opts);
      });
      dispatchTouchPointer(inputNull, 'pointerdown', 20, 20, 22);
      dispatchTouchPointer(inputNull, 'pointerup', 20, 20, 22);
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();
      fireEvent.click(inputNull, { button: 0, clientX: 20, clientY: 20 });
      expect(screen.getByTestId('auto-dictate-prompt')).toBeTruthy();
    });

    it('consumes pending auto-dictate intent once on shifted outside compat click when pointerup focus failed, while ignoring fresh outside interactions and non-tap fallbacks', async () => {
      const dispatchTouchPointer = (el: Element, type: string, clientX: number, clientY: number, pointerId: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.assign(ev, { clientX, clientY, pointerId, pointerType: 'touch', isPrimary: true, button: 0 });
        fireEvent(el, ev);
      };

      // 1. pref === true: genuine short tap where pointerup focus fails and layout shift sends paired click to outside .chat-view
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      getUserPrefMock.mockImplementation(async (key: unknown) => (
        key === PREF_KEY_AUTO_DICTATE_ON_FOCUS ? true : null
      ));
      const view1 = render(
        <div>
          <div class="chat-view" data-testid="outside-chat-view" tabIndex={-1}>messages</div>
          <SessionControls ws={makeWs() as any} serverId="srv-compat-true" activeSession={makeSession()} quickData={makeQuickData() as any} />
        </div>,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const chatView1 = screen.getByTestId('outside-chat-view');
      const input1 = screen.getByRole('textbox') as HTMLDivElement;
      const origFocus1 = input1.focus.bind(input1);
      let failOnce1 = true;
      vi.spyOn(input1, 'focus').mockImplementation((opts?: FocusOptions) => {
        if (failOnce1) {
          failOnce1 = false;
          return;
        }
        origFocus1(opts);
      });

      dispatchTouchPointer(input1, 'pointerdown', 20, 20, 31);
      dispatchTouchPointer(input1, 'pointerup', 20, 20, 31);
      expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();

      // Shifted paired compat click lands on .chat-view -> shield confirms focus and triggers auto-dictate ONCE
      fireEvent.click(chatView1, { button: 0 });
      expect(document.activeElement).toBe(input1);
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);

      // Fresh outside interaction clears any stale state and never triggers auto-dictate
      fireEvent.click(document.querySelector('.btn-voice-inline-active') as HTMLButtonElement);
      act(() => input1.blur());
      failOnce1 = true;
      dispatchTouchPointer(input1, 'pointerdown', 20, 20, 32);
      dispatchTouchPointer(input1, 'pointerup', 20, 20, 32);
      dispatchTouchPointer(chatView1, 'pointerdown', 10, 10, 33);
      fireEvent.click(chatView1, { button: 0 });
      expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
      view1.unmount();

      // 2. pref === null: genuine short tap where pointerup focus fails and paired compat click lands on .chat-view -> shows prompt once; non-tap pointercancel + compat click does not
      __resetPrefCacheForTests();
      voiceOverlayMock.startListening?.mockClear();
      getUserPrefMock.mockResolvedValue(null);
      render(
        <div>
          <div class="chat-view" data-testid="outside-chat-view-null" tabIndex={-1}>messages</div>
          <SessionControls ws={makeWs() as any} serverId="srv-compat-null" activeSession={makeSession()} quickData={makeQuickData() as any} />
        </div>,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const chatView2 = screen.getByTestId('outside-chat-view-null');
      const input2 = screen.getByRole('textbox') as HTMLDivElement;
      const origFocus2 = input2.focus.bind(input2);
      let failOnce2 = true;
      vi.spyOn(input2, 'focus').mockImplementation((opts?: FocusOptions) => {
        if (failOnce2) {
          failOnce2 = false;
          return;
        }
        origFocus2(opts);
      });

      // Non-tap pointercancel fallback -> outside compat click focuses without showing prompt
      dispatchTouchPointer(input2, 'pointerdown', 20, 20, 41);
      dispatchTouchPointer(input2, 'pointercancel', 20, 20, 41);
      fireEvent.click(chatView2, { button: 0 });
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();

      // Genuine short tap -> pointerup focus fails -> outside compat click confirms focus and shows prompt once
      act(() => input2.blur());
      failOnce2 = true;
      dispatchTouchPointer(input2, 'pointerdown', 20, 20, 42);
      dispatchTouchPointer(input2, 'pointerup', 20, 20, 42);
      expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();
      fireEvent.click(chatView2, { button: 0 });
      expect(document.activeElement).toBe(input2);
      expect(screen.getByTestId('auto-dictate-prompt')).toBeTruthy();
    });

    it('never triggers auto-dictate or prompt on mobile hold-to-talk (send, cancel, edit, post-activation fail) or delayed synthetic clicks up to 450ms, while rapid subsequent short taps still work', async () => {
      const dispatchTouchPointer = (el: Element, type: string, clientX: number, clientY: number, pointerId: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.assign(ev, { clientX, clientY, pointerId, pointerType: 'touch', isPrimary: true, button: 0 });
        fireEvent(el, ev);
      };

      const startInlineCallCount = () => (voiceOverlayMock.startListening?.mock.calls ?? []).filter(
        (args) => Boolean((args[3] as { interruptPendingStop?: boolean } | undefined)?.interruptPendingStop),
      ).length;

      const mountMobile = async (prefValue: true | null, serverId: string) => {
        __resetPrefCacheForTests();
        voiceOverlayMock.startListening?.mockClear();
        voiceOverlayMock.stopListening?.mockClear();
        voiceOverlayMock.props = null;
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
        getUserPrefMock.mockImplementation(async (key: unknown) => (
          key === PREF_KEY_AUTO_DICTATE_ON_FOCUS ? prefValue : null
        ));
        const view = render(
          <SessionControls ws={makeWs() as any} serverId={serverId} activeSession={makeSession()} quickData={makeQuickData() as any} />,
        );
        await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        return view;
      };

      // 1. pref === true: send, cancel, edit, post-activation failure + delayed synthetic clicks (100ms, 250ms, 450ms) never trigger inline auto-dictate; send/cancel never refocus; rapid subsequent tap at 150ms still works
      const viewTrue = await mountMobile(true, 'srv-hold-true');
      const inputTrue = screen.getByRole('textbox') as HTMLDivElement;
      vi.useFakeTimers();
      try {
        // (a) SEND hold
        dispatchTouchPointer(inputTrue, 'pointerdown', 180, 500, 101);
        await vi.advanceTimersByTimeAsync(360);
        expect(document.querySelector('.voice-hold-hud')).toBeTruthy();
        voiceOverlayMock.onListeningChange?.(true);
        voiceOverlayMock.onResult?.('send hold text', true);
        dispatchTouchPointer(inputTrue, 'pointerup', 180, 500, 101);
        expect(document.activeElement).not.toBe(inputTrue);
        for (const delta of [100, 150, 200]) {
          await vi.advanceTimersByTimeAsync(delta);
          fireEvent.click(inputTrue, { button: 0, clientX: 180, clientY: 500 });
          expect(document.activeElement).not.toBe(inputTrue);
          expect(document.querySelector('.btn-voice-inline-active')).toBeNull();
          expect(startInlineCallCount()).toBe(0);
        }

        // (b) CANCEL hold (slide left <= -56px)
        await vi.advanceTimersByTimeAsync(200);
        dispatchTouchPointer(inputTrue, 'pointerdown', 180, 500, 102);
        await vi.advanceTimersByTimeAsync(360);
        expect(document.querySelector('.voice-hold-hud')).toBeTruthy();
        voiceOverlayMock.onListeningChange?.(true);
        dispatchTouchPointer(inputTrue, 'pointermove', 60, 500, 102);
        dispatchTouchPointer(inputTrue, 'pointerup', 60, 500, 102);
        expect(document.activeElement).not.toBe(inputTrue);
        for (const delta of [100, 150, 200]) {
          await vi.advanceTimersByTimeAsync(delta);
          fireEvent.click(inputTrue, { button: 0, clientX: 60, clientY: 500 });
          expect(document.activeElement).not.toBe(inputTrue);
          expect(document.querySelector('.btn-voice-inline-active')).toBeNull();
          expect(startInlineCallCount()).toBe(0);
        }

        // (c) EDIT hold (slide right >= +56px) opens VoiceOverlay without activating continuous auto-dictation on delayed clicks
        await vi.advanceTimersByTimeAsync(200);
        dispatchTouchPointer(inputTrue, 'pointerdown', 180, 500, 103);
        await vi.advanceTimersByTimeAsync(360);
        expect(document.querySelector('.voice-hold-hud')).toBeTruthy();
        voiceOverlayMock.onListeningChange?.(true);
        voiceOverlayMock.onResult?.('edit hold text', true);
        dispatchTouchPointer(inputTrue, 'pointermove', 300, 500, 103);
        dispatchTouchPointer(inputTrue, 'pointerup', 300, 500, 103);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(0);
        expect(screen.getByText('voice-overlay-close')).toBeTruthy();
        for (const delta of [100, 150, 200]) {
          await vi.advanceTimersByTimeAsync(delta);
          fireEvent.click(inputTrue, { button: 0, clientX: 300, clientY: 500 });
          expect(document.querySelector('.btn-voice-inline-active')).toBeNull();
          expect(startInlineCallCount()).toBe(0);
        }
        fireEvent.click(screen.getByText('voice-overlay-close'));
        act(() => inputTrue.blur());
        await vi.advanceTimersByTimeAsync(200);

        // (d) Post-activation failure during active recording + delayed clicks
        let errorCb: ((err: string) => void) | undefined;
        voiceOverlayMock.startListening?.mockImplementationOnce(async (onResult, onListeningChange, onError) => {
          voiceOverlayMock.onResult = onResult;
          voiceOverlayMock.onListeningChange = onListeningChange ?? null;
          errorCb = onError;
          onListeningChange?.(true);
          return true;
        });
        dispatchTouchPointer(inputTrue, 'pointerdown', 180, 500, 104);
        await vi.advanceTimersByTimeAsync(360);
        expect(document.querySelector('.voice-hold-hud')).toBeTruthy();
        voiceOverlayMock.onResult?.('rescued hold text', true);
        act(() => { errorCb?.('network'); });
        dispatchTouchPointer(inputTrue, 'pointerup', 180, 500, 104);
        expect(inputTrue.textContent).toContain('rescued hold text');
        for (const delta of [100, 150, 200]) {
          await vi.advanceTimersByTimeAsync(delta);
          fireEvent.click(inputTrue, { button: 0, clientX: 180, clientY: 500 });
          expect(document.querySelector('.btn-voice-inline-active')).toBeNull();
          expect(startInlineCallCount()).toBe(0);
        }

        // (e) Rapid genuine short tap 150ms after a completed SEND hold STILL starts inline auto-dictation cleanly
        await vi.advanceTimersByTimeAsync(200);
        act(() => inputTrue.blur());
        dispatchTouchPointer(inputTrue, 'pointerdown', 180, 500, 105);
        await vi.advanceTimersByTimeAsync(360);
        expect(document.querySelector('.voice-hold-hud')).toBeTruthy();
        voiceOverlayMock.onListeningChange?.(true);
        voiceOverlayMock.onResult?.('quick follow up', true);
        dispatchTouchPointer(inputTrue, 'pointerup', 180, 500, 105);
        await vi.advanceTimersByTimeAsync(150);
        dispatchTouchPointer(inputTrue, 'pointerdown', 20, 20, 106);
        dispatchTouchPointer(inputTrue, 'pointerup', 20, 20, 106);
        fireEvent.click(inputTrue, { button: 0, clientX: 20, clientY: 20 });
        expect(startInlineCallCount()).toBe(1);
        expect(document.querySelector('.btn-voice-inline-active')).toBeTruthy();
      } finally {
        vi.useRealTimers();
        viewTrue.unmount();
      }

      // 2. pref === null: send hold + pre-recording permission failure hold never surface auto-dictate-prompt across delayed clicks up to 450ms; subsequent genuine short tap at 150ms still surfaces prompt cleanly
      const viewNull = await mountMobile(null, 'srv-hold-null');
      const inputNull = screen.getByRole('textbox') as HTMLDivElement;
      vi.useFakeTimers();
      try {
        // Send hold with delayed clicks
        dispatchTouchPointer(inputNull, 'pointerdown', 180, 500, 201);
        await vi.advanceTimersByTimeAsync(360);
        expect(document.querySelector('.voice-hold-hud')).toBeTruthy();
        voiceOverlayMock.onListeningChange?.(true);
        dispatchTouchPointer(inputNull, 'pointerup', 180, 500, 201);
        for (const delta of [100, 150, 200]) {
          await vi.advanceTimersByTimeAsync(delta);
          fireEvent.click(inputNull, { button: 0, clientX: 180, clientY: 500 });
          expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();
          expect(document.activeElement).not.toBe(inputNull);
        }

        // Pre-recording permission failure after hold HUD activation keeps keyboard focus intact without surfacing auto-dictate-prompt
        await vi.advanceTimersByTimeAsync(200);
        let resolveStart!: (ok: boolean) => void;
        voiceOverlayMock.startListening?.mockImplementationOnce(() => new Promise<boolean>((r) => {
          resolveStart = r;
        }));
        dispatchTouchPointer(inputNull, 'pointerdown', 180, 500, 202);
        await vi.advanceTimersByTimeAsync(360);
        expect(document.querySelector('.voice-hold-hud')).toBeTruthy();
        await act(async () => {
          resolveStart(false);
          await Promise.resolve();
          await Promise.resolve();
        });
        dispatchTouchPointer(inputNull, 'pointerup', 180, 500, 202);
        await vi.advanceTimersByTimeAsync(0);
        expect(document.activeElement).toBe(inputNull);
        await vi.advanceTimersByTimeAsync(100);
        fireEvent.click(inputNull, { button: 0, clientX: 180, clientY: 500 });
        await vi.advanceTimersByTimeAsync(200);
        fireEvent.click(inputNull, { button: 0, clientX: 180, clientY: 500 });
        expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();

        // Blur and wait 200ms, then send hold + 150ms rapid short tap -> prompt appears cleanly
        act(() => inputNull.blur());
        await vi.advanceTimersByTimeAsync(200);
        dispatchTouchPointer(inputNull, 'pointerdown', 180, 500, 203);
        await vi.advanceTimersByTimeAsync(360);
        expect(document.querySelector('.voice-hold-hud')).toBeTruthy();
        voiceOverlayMock.onListeningChange?.(true);
        dispatchTouchPointer(inputNull, 'pointerup', 180, 500, 203);
        await vi.advanceTimersByTimeAsync(150);
        dispatchTouchPointer(inputNull, 'pointerdown', 20, 20, 204);
        dispatchTouchPointer(inputNull, 'pointerup', 20, 20, 204);
        fireEvent.click(inputNull, { button: 0, clientX: 20, clientY: 20 });
        expect(screen.getByTestId('auto-dictate-prompt')).toBeTruthy();
      } finally {
        vi.useRealTimers();
        viewNull.unmount();
      }
    });

    it('renders A/I mic indicator across overlay/inline/active modes and toggles auto-dictate via mobile long-press and desktop right-click', async () => {
      // 1. Mobile: undecided null -> long-press >= 450ms toggles ON (dismissing prompt), shows A glyph across overlay/inline/active, and suppresses VoiceOverlay/tap
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      getUserPrefMock.mockResolvedValue(null);
      const mobView = render(
        <SessionControls ws={makeWs() as any} serverId="srv-mic-toggle-mob" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const mobInput = screen.getByRole('textbox') as HTMLDivElement;
      const getEmbeddedMic = () => document.querySelector('button[data-voice-trigger="embedded"]') as HTMLButtonElement;

      // Off initially in overlay mode -> no A glyph
      expect(getEmbeddedMic().getAttribute('data-auto-dictate')).toBe('false');
      expect(getEmbeddedMic().querySelector('[data-voice-icon="overlay"]')).toBeTruthy();
      expect(getEmbeddedMic().querySelector('.voice-mic-auto-glyph')).toBeNull();

      // Focusing reveals auto-dictate prompt AND switches icon to inline with I-beam (no A glyph)
      fireEvent.click(mobInput);
      expect(screen.getByTestId('auto-dictate-prompt')).toBeTruthy();
      expect(getEmbeddedMic().querySelector('[data-voice-icon="inline"]')).toBeTruthy();
      expect(getEmbeddedMic().querySelector('.voice-mic-auto-glyph')).toBeNull();

      const dispatchMicPointer = (
        target: Element,
        type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel' | 'pointerleave',
        opts: { pointerId?: number; button?: number; pointerType?: string; clientX?: number; clientY?: number } = {},
      ) => {
        const pascalMap = {
          pointerdown: 'PointerDown',
          pointermove: 'PointerMove',
          pointerup: 'PointerUp',
          pointercancel: 'PointerCancel',
          pointerleave: 'PointerLeave',
        } as const;
        const eventName = `on${type}` in target ? type : pascalMap[type];
        const ev = new MouseEvent(eventName, {
          bubbles: type !== 'pointerleave',
          cancelable: true,
          button: opts.button ?? 0,
          clientX: opts.clientX ?? 20,
          clientY: opts.clientY ?? 20,
        });
        Object.defineProperty(ev, 'pointerId', { value: opts.pointerId ?? 1 });
        Object.defineProperty(ev, 'pointerType', { value: opts.pointerType ?? 'touch' });
        fireEvent(target, ev);
      };

      vi.useFakeTimers();
      try {
        // Right-button pointerDown (button=2) does not arm touch long-press
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 1, button: 2, pointerType: 'mouse', clientX: 20, clientY: 20 });
        await vi.advanceTimersByTimeAsync(500);
        expect(saveUserPrefMock).not.toHaveBeenCalled();

        // Exact Chromium counterexample: touch move > 12px -> hold 500ms -> pointerup -> compatibility click MUST NOT toggle OR activate voice
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 2, button: 0, pointerType: 'touch', clientX: 100, clientY: 100 });
        dispatchMicPointer(getEmbeddedMic(), 'pointermove', { pointerId: 2, pointerType: 'touch', clientX: 113, clientY: 100 });
        await vi.advanceTimersByTimeAsync(500);
        dispatchMicPointer(getEmbeddedMic(), 'pointerup', { pointerId: 2, button: 0, pointerType: 'touch', clientX: 113, clientY: 100 });
        fireEvent.click(getEmbeddedMic(), { clientX: 113, clientY: 100 });
        expect(saveUserPrefMock).not.toHaveBeenCalled();
        expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();
        expect(screen.queryByText('voice-overlay-send')).toBeNull();

        // pointerCancel -> trailing compatibility click MUST NOT activate voice; subsequent fresh short tap MUST still work cleanly
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 3, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        dispatchMicPointer(getEmbeddedMic(), 'pointercancel', { pointerId: 3, pointerType: 'touch' });
        fireEvent.click(getEmbeddedMic());
        await vi.advanceTimersByTimeAsync(500);
        expect(saveUserPrefMock).not.toHaveBeenCalled();
        expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();

        // Mouse leaves button bounds (< 12px move near edge) and releases outside: waiting 500ms MUST NOT trigger long-press
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 31, button: 0, pointerType: 'mouse', clientX: 20, clientY: 20 });
        dispatchMicPointer(getEmbeddedMic(), 'pointerleave', { pointerId: 31, pointerType: 'mouse', clientX: 25, clientY: 20 });
        await vi.advanceTimersByTimeAsync(500);
        expect(saveUserPrefMock).not.toHaveBeenCalled();

        // Fresh short tap right after cancelled/left presses activates voice cleanly once
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 32, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        dispatchMicPointer(getEmbeddedMic(), 'pointerup', { pointerId: 32, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        fireEvent.click(getEmbeddedMic());
        expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
        // Stop active voice before continuing long-press assertions
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 33, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        dispatchMicPointer(getEmbeddedMic(), 'pointerup', { pointerId: 33, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        fireEvent.click(getEmbeddedMic());
        expect(voiceOverlayMock.stopListening).toHaveBeenCalledTimes(1);
        voiceOverlayMock.startListening?.mockClear();
        voiceOverlayMock.stopListening?.mockClear();

        // Genuine touch long-press (>= 450ms) turns auto-dictation ON, dismisses prompt, shows toast, suppresses trailing contextmenu/click/VoiceOverlay
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 4, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        await vi.advanceTimersByTimeAsync(440);
        expect(saveUserPrefMock).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(20);
        expect(saveUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, true);
        expect(screen.queryByTestId('auto-dictate-prompt')).toBeNull();
        expect(screen.getByTestId('auto-dictate-toast').textContent).toContain('auto_dictate_enabled_toast');
        expect(getEmbeddedMic().getAttribute('data-auto-dictate')).toBe('true');
        expect(getEmbeddedMic().querySelector('[data-voice-icon="inline"] .voice-mic-auto-glyph[data-voice-auto="true"]')).toBeTruthy();

        // Synthetic touch contextmenu + pointerUp + trailing click must NOT double-toggle or open VoiceOverlay/startListening
        const cmEvt = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
        fireEvent(getEmbeddedMic(), cmEvt);
        expect(cmEvt.defaultPrevented).toBe(true);
        dispatchMicPointer(getEmbeddedMic(), 'pointerup', { pointerId: 4, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        fireEvent.click(getEmbeddedMic());
        expect(saveUserPrefMock).toHaveBeenCalledTimes(1);
        expect(voiceOverlayMock.startListening).not.toHaveBeenCalled();
        expect(screen.queryByText('voice-overlay-send')).toBeNull();

        // Unfocused overlay mode keeps superscript A glyph when enabled
        act(() => mobInput.blur());
        expect(getEmbeddedMic().querySelector('[data-voice-icon="overlay"] .voice-mic-auto-glyph[data-voice-auto="true"]')).toBeTruthy();

        // Short tap (pointerDown -> pointerUp -> click < 450ms) triggers inline/overlay voice once without toggling auto-dictate
        fireEvent.click(mobInput);
        expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
        expect(getEmbeddedMic().querySelector('[data-voice-icon="active"] .voice-mic-auto-glyph[data-voice-auto="true"]')).toBeTruthy();
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 14, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        await vi.advanceTimersByTimeAsync(120);
        dispatchMicPointer(getEmbeddedMic(), 'pointerup', { pointerId: 14, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        fireEvent.click(getEmbeddedMic());
        expect(voiceOverlayMock.stopListening).toHaveBeenCalledTimes(1);
        expect(saveUserPrefMock).toHaveBeenCalledTimes(1);

        // Non-touch mouse right-click on embedded mic toggles when outside touch guard window
        await vi.advanceTimersByTimeAsync(1300);
        fireEvent.contextMenu(getEmbeddedMic(), { button: 2 });
        expect(saveUserPrefMock).toHaveBeenLastCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, false);
        fireEvent.contextMenu(getEmbeddedMic(), { button: 2 });
        expect(saveUserPrefMock).toHaveBeenLastCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, true);

        // Touch long-press + pointerup WITHOUT trailing click -> guard still suppresses immediate touch contextmenu,
        // AND once >1200ms elapses a real mouse button=2 + contextmenu toggles cleanly (no stale pointerType='touch' leak!)
        const saveBeforeNoClickHold = saveUserPrefMock.mock.calls.length;
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 141, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        await vi.advanceTimersByTimeAsync(460);
        expect(saveUserPrefMock).toHaveBeenCalledTimes(saveBeforeNoClickHold + 1);
        expect(saveUserPrefMock).toHaveBeenLastCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, false);
        dispatchMicPointer(getEmbeddedMic(), 'pointerup', { pointerId: 141, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        fireEvent.contextMenu(getEmbeddedMic(), { button: 2 });
        expect(saveUserPrefMock).toHaveBeenCalledTimes(saveBeforeNoClickHold + 1);
        await vi.advanceTimersByTimeAsync(1300);
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 142, button: 2, pointerType: 'mouse', clientX: 20, clientY: 20 });
        fireEvent.contextMenu(getEmbeddedMic(), { button: 2 });
        expect(saveUserPrefMock).toHaveBeenCalledTimes(saveBeforeNoClickHold + 2);
        expect(saveUserPrefMock).toHaveBeenLastCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, true);

        // Short tap restarts inline dictation, then long-press turns auto-dictate OFF AND stops active dictation cleanly
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 15, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        dispatchMicPointer(getEmbeddedMic(), 'pointerup', { pointerId: 15, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        fireEvent.click(getEmbeddedMic());
        expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(2);
        const saveCountBeforeDisable = saveUserPrefMock.mock.calls.length;
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 5, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        await vi.advanceTimersByTimeAsync(460);
        expect(saveUserPrefMock).toHaveBeenLastCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, false);
        expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: false });
        expect(screen.getByTestId('auto-dictate-toast').textContent).toContain('auto_dictate_disabled_toast');
        expect(getEmbeddedMic().getAttribute('data-auto-dictate')).toBe('false');
        expect(getEmbeddedMic().querySelector('.voice-mic-auto-glyph')).toBeNull();
        dispatchMicPointer(getEmbeddedMic(), 'pointerup', { pointerId: 5, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        fireEvent.click(getEmbeddedMic());

        // Timer clears cleanly on unmount during active hold
        dispatchMicPointer(getEmbeddedMic(), 'pointerdown', { pointerId: 6, button: 0, pointerType: 'touch', clientX: 20, clientY: 20 });
        mobView.unmount();
        await vi.advanceTimersByTimeAsync(500);
        expect(saveUserPrefMock).toHaveBeenCalledTimes(saveCountBeforeDisable + 1);
      } finally {
        vi.useRealTimers();
      }

      // 2. Desktop: contextmenu right-click on desktop mic toggles ON/OFF and prevents native menu
      __resetPrefCacheForTests();
      saveUserPrefMock.mockClear();
      voiceOverlayMock.startListening?.mockClear();
      voiceOverlayMock.stopListening?.mockClear();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      getUserPrefMock.mockResolvedValue(false);
      const deskView = render(
        <SessionControls ws={makeWs() as any} serverId="srv-mic-toggle-desk" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const deskMic = document.querySelector('button[data-voice-trigger="desktop"]') as HTMLButtonElement;
      expect(deskMic.getAttribute('data-auto-dictate')).toBe('false');
      expect(deskMic.querySelector('.voice-mic-auto-glyph')).toBeNull();

      const rightClick1 = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
      fireEvent(deskMic, rightClick1);
      expect(rightClick1.defaultPrevented).toBe(true);
      expect(saveUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, true);
      expect(deskMic.getAttribute('data-auto-dictate')).toBe('true');
      expect(deskMic.querySelector('.voice-mic-auto-glyph[data-voice-auto="true"]')).toBeTruthy();

      const rightClick2 = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
      fireEvent(deskMic, rightClick2);
      expect(rightClick2.defaultPrevented).toBe(true);
      expect(saveUserPrefMock).toHaveBeenLastCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS, false);
      expect(deskMic.getAttribute('data-auto-dictate')).toBe('false');
      deskView.unmount();
    });

    it('keeps inline auto-dictate active across primed touch tap, deferred timer, no-op WKWebView input event, and trailing click, while manual edits stop inline voice', async () => {
      const dispatchTouchPointer = (el: Element, type: string, clientX: number, clientY: number, pointerId: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.assign(ev, { clientX, clientY, pointerId, pointerType: 'touch', isPrimary: true, button: 0 });
        fireEvent(el, ev);
      };
      const VoiceInputMock = await import('../../src/components/VoiceInput.js');
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      getUserPrefMock.mockImplementation(async (key: unknown) => (
        key === PREF_KEY_AUTO_DICTATE_ON_FOCUS ? true : null
      ));
      const view = render(
        <SessionControls ws={makeWs() as any} serverId="srv-wkwebview-inline-race" activeSession={makeSession()} quickData={makeQuickData() as any} />,
      );
      await waitFor(() => expect(getUserPrefMock).toHaveBeenCalledWith(PREF_KEY_AUTO_DICTATE_ON_FOCUS));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const input = screen.getByRole('textbox') as HTMLDivElement;
      vi.mocked(VoiceInputMock.primeVoiceGesture).mockClear();
      vi.mocked(VoiceInputMock.cancelVoiceGesturePrime).mockClear();
      voiceOverlayMock.startListening?.mockClear();
      voiceOverlayMock.stopListening?.mockClear();

      vi.useFakeTimers();
      try {
        // 1. Touch tap on unfocused composer: pointerdown primes with deferAudioPause:true,
        // pointerup focuses composer + activates inline auto-dictation cleanly.
        dispatchTouchPointer(input, 'pointerdown', 20, 20, 301);
        expect(VoiceInputMock.primeVoiceGesture).toHaveBeenCalledWith(expect.objectContaining({ deferAudioPause: true }));
        dispatchTouchPointer(input, 'pointerup', 20, 20, 301);

        expect(voiceOverlayMock.startListening).toHaveBeenCalledTimes(1);
        expect(document.querySelector('.btn-voice-inline-active')).toBeTruthy();

        // 2. Advancing past setTimeout(0) deferred prime cancel must NOT fire cancelVoiceGesturePrime
        // or stop inline voice after WKWebView focus / keyboard stall.
        await vi.advanceTimersByTimeAsync(50);
        expect(VoiceInputMock.cancelVoiceGesturePrime).not.toHaveBeenCalled();
        expect(voiceOverlayMock.stopListening).not.toHaveBeenCalled();
        expect(document.querySelector('.btn-voice-inline-active')).toBeTruthy();

        // 3. No-op WKWebView input event and trailing synthetic click must NOT interrupt inline voice.
        fireEvent.input(input);
        fireEvent.click(input, { button: 0, clientX: 20, clientY: 20 });
        expect(voiceOverlayMock.stopListening).not.toHaveBeenCalled();
        expect(document.querySelector('.btn-voice-inline-active')).toBeTruthy();

        // Partial transcript + another benign no-op input still preserves active inline voice.
        act(() => {
          voiceOverlayMock.onResult?.('dictated words', false);
        });
        fireEvent.input(input);
        expect(voiceOverlayMock.stopListening).not.toHaveBeenCalled();
        expect(document.querySelector('.btn-voice-inline-active')).toBeTruthy();

        // 4. Genuine manual typing changes composer text and MUST stop inline voice immediately.
        input.textContent = 'dictated words + manual edit';
        fireEvent.input(input);
        expect(voiceOverlayMock.stopListening).toHaveBeenCalledWith({ abort: true });
        expect(document.querySelector('.btn-voice-inline-active')).toBeNull();
      } finally {
        vi.useRealTimers();
        view.unmount();
      }
    });
  });

  describe('mobile composer paste button', () => {
    it('renders icon-only paste button immediately to the right of the embedded mic on mobile and hides it on desktop', () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      const mobView = render(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-mob-paste-pos"
          activeSession={makeTransportSession({ name: 'mob-paste-pos' })}
          quickData={makeQuickData() as any}
        />,
      );
      const trailing = mobView.container.querySelector('.controls-composer-trailing-actions')!;
      expect(trailing).toBeTruthy();
      const children = Array.from(trailing.children) as HTMLElement[];
      const micIdx = children.findIndex((el) => el.classList.contains('btn-voice-embedded'));
      const pasteIdx = children.findIndex((el) => el.dataset.testid === 'composer-paste-btn');
      const attachIdx = children.findIndex((el) => el.querySelector('.btn-attachment-embedded') || el.classList.contains('btn-attachment-embedded'));
      expect(micIdx).toBe(0);
      expect(pasteIdx).toBe(micIdx + 1);
      expect(attachIdx).toBe(pasteIdx + 1);
      expect(children.findIndex((el) => el.classList.contains('btn-send-embedded-compact'))).toBe(-1);

      // Typing text inserts Send at the rightmost slot ([mic] -> [paste] -> [attachment] -> [send])
      const mobInput = screen.getByRole('textbox') as HTMLDivElement;
      mobInput.textContent = 'hello';
      fireEvent.input(mobInput);
      const childrenWithText = Array.from(trailing.children) as HTMLElement[];
      const sendIdx = childrenWithText.findIndex((el) => el.classList.contains('btn-send-embedded-compact'));
      expect(sendIdx).toBe(attachIdx + 1);

      const pasteBtn = screen.getByTestId('composer-paste-btn') as HTMLButtonElement;
      expect(pasteBtn.classList.contains('btn-paste-embedded')).toBe(true);
      expect(pasteBtn.textContent?.trim()).toBe('');
      expect(pasteBtn.querySelector('svg')).toBeTruthy();
      expect(pasteBtn.getAttribute('aria-label')).toBe('paste');
      expect(pasteBtn.getAttribute('title')).toBe('paste');
      expect(pasteBtn.disabled).toBe(false);

      // Disabled when no session is selected / inputDisabled
      mobView.rerender(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-mob-paste-pos"
          activeSession={null}
          quickData={makeQuickData() as any}
        />,
      );
      expect((screen.getByTestId('composer-paste-btn') as HTMLButtonElement).disabled).toBe(true);
      mobView.unmount();

      // Desktop layout omits mobile paste button completely
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      const deskView = render(
        <SessionControls
          ws={makeWs() as any}
          serverId="srv-desk-no-paste"
          activeSession={makeTransportSession({ name: 'desk-no-paste' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('composer-paste-btn')).toBeNull();
      deskView.unmount();
    });

    it('keeps composer focus on pointerDown, inserts clipboard text (including long-text fallback), uploads clipboard image blobs, and handles empty/denied clipboard gracefully', async () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      const prevClipboard = navigator.clipboard;
      const readTextMock = vi.fn<() => Promise<string>>();
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { readText: readTextMock },
      });

      try {
        const ws = makeWs();
        render(
          <SessionControls
            ws={ws as any}
            serverId="srv-mob-paste-op"
            activeSession={makeTransportSession({ name: 'mob-paste-op' })}
            quickData={makeQuickData() as any}
          />,
        );
        const input = screen.getByRole('textbox') as HTMLDivElement;
        const pasteBtn = screen.getByTestId('composer-paste-btn') as HTMLButtonElement;

        // Primary pointerDown cancels default to preserve mobile keyboard focus
        const pointerDownEventName = 'onpointerdown' in pasteBtn ? 'pointerdown' : 'PointerDown';
        const pd = new MouseEvent(pointerDownEventName, { bubbles: true, cancelable: true, button: 0 });
        fireEvent(pasteBtn, pd);
        expect(pd.defaultPrevented).toBe(true);

        // 1. Plain text paste via navigator.clipboard.readText() (unfocused -> manual insert fallback; focused -> execCommand)
        readTextMock.mockResolvedValueOnce('hello pasted');
        await act(async () => {
          fireEvent.click(pasteBtn);
        });
        expect(readTextMock).toHaveBeenCalledTimes(1);
        expect(input.textContent).toBe('hello pasted');

        input.focus();
        execCommandMock.mockClear();
        readTextMock.mockResolvedValueOnce(' world');
        await act(async () => {
          fireEvent.click(pasteBtn);
        });
        expect(execCommandMock).toHaveBeenCalledWith('insertText', false, ' world');
        expect(input.textContent).toBe('hello pasted world');

        // 2. Empty clipboard shows warning and preserves existing text
        readTextMock.mockResolvedValueOnce('');
        await act(async () => {
          fireEvent.click(pasteBtn);
        });
        expect(await screen.findByText('paste_empty')).toBeTruthy();
        expect(input.textContent).toBe('hello pasted world');

        // 3. Permission denied / unavailable shows warning and preserves existing text
        readTextMock.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
        await act(async () => {
          fireEvent.click(pasteBtn);
        });
        expect(await screen.findByText('paste_unavailable')).toBeTruthy();
        expect(input.textContent).toBe('hello pasted world');

        // 4. Missing navigator.clipboard shows warning cleanly
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
        await act(async () => {
          fireEvent.click(pasteBtn);
        });
        expect(await screen.findByText('paste_unavailable')).toBeTruthy();
        expect(input.textContent).toBe('hello pasted world');

        // 5. Clipboard image blob via navigator.clipboard.read() uploads attachment cleanly
        uploadFileMock.mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/clip.png' } });
        const imgBlob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
        const readMock = vi.fn(async () => [{
          types: ['image/png'],
          getType: vi.fn(async () => imgBlob),
        }]);
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { read: readMock, readText: readTextMock },
        });
        await act(async () => {
          fireEvent.click(pasteBtn);
        });
        await waitFor(() => {
          expect(uploadFileMock).toHaveBeenCalledTimes(1);
        });

        // 6. Long text (> INLINE_PASTE_TEXT_CHAR_LIMIT) converts to pasted-text file upload
        uploadFileMock.mockResolvedValueOnce({ attachment: { daemonPath: '/tmp/long.txt' } });
        const huge = 'x'.repeat(20_500);
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { readText: vi.fn(async () => huge) },
        });
        await act(async () => {
          fireEvent.click(pasteBtn);
        });
        await waitFor(() => {
          expect(uploadFileMock).toHaveBeenCalledTimes(2);
        });
      } finally {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: prevClipboard });
      }
    });

    it('ignores old clipboard read completion after switching composer target, round-tripping A -> B -> A, switching account/server, or unmounting', async () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      const prevClipboard = navigator.clipboard;
      const deferred = <T,>() => {
        let resolve!: (val: T) => void;
        let reject!: (err: unknown) => void;
        const promise = new Promise<T>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        return { promise, resolve, reject };
      };

      try {
        setFileRelayUser('user-a');

        // 1. Cross-session switch A -> B while readText() and error readText() are pending
        const d1 = deferred<string>();
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { readText: vi.fn(() => d1.promise) },
        });
        const view = render(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-1"
            activeSession={makeTransportSession({ name: 'sess-A' })}
            quickData={makeQuickData() as any}
          />,
        );
        fireEvent.click(screen.getByTestId('composer-paste-btn'));

        view.rerender(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-1"
            activeSession={makeTransportSession({ name: 'sess-B' })}
            quickData={makeQuickData() as any}
          />,
        );
        const inputB = screen.getByRole('textbox') as HTMLDivElement;
        inputB.textContent = 'new draft';
        fireEvent.input(inputB);

        await act(async () => {
          d1.resolve('old clipboard');
          await d1.promise;
        });
        expect(inputB.textContent).toBe('new draft');

        // Error from previous session read must also not warn in switched session
        const dErr = deferred<string>();
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { readText: vi.fn(() => dErr.promise) },
        });
        fireEvent.click(screen.getByTestId('composer-paste-btn'));
        view.rerender(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-1"
            activeSession={makeTransportSession({ name: 'sess-C' })}
            quickData={makeQuickData() as any}
          />,
        );
        await act(async () => {
          dErr.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
          await dErr.promise.catch(() => {});
        });
        expect(screen.queryByText('paste_unavailable')).toBeNull();

        // 2. Round-trip A -> B -> A must still discard stale read via scope epoch
        const dRound = deferred<string>();
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { readText: vi.fn(() => dRound.promise) },
        });
        view.rerender(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-1"
            activeSession={makeTransportSession({ name: 'sess-R1' })}
            quickData={makeQuickData() as any}
          />,
        );
        const inputR1 = screen.getByRole('textbox') as HTMLDivElement;
        inputR1.textContent = 'draft R1';
        fireEvent.input(inputR1);
        fireEvent.click(screen.getByTestId('composer-paste-btn'));
        view.rerender(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-1"
            activeSession={makeTransportSession({ name: 'sess-R2' })}
            quickData={makeQuickData() as any}
          />,
        );
        view.rerender(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-1"
            activeSession={makeTransportSession({ name: 'sess-R1' })}
            quickData={makeQuickData() as any}
          />,
        );
        await act(async () => {
          dRound.resolve('stale round-trip text');
          await dRound.promise;
        });
        expect((screen.getByRole('textbox') as HTMLDivElement).textContent).toBe('draft R1');

        // 3. Deferred clipboard file/image read across server/subSession switch must not upload
        const dFile = deferred<Array<{ types: string[]; getType: () => Promise<Blob> }>>();
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { read: vi.fn(() => dFile.promise), readText: vi.fn(async () => '') },
        });
        view.rerender(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-1"
            subSessionId="sub-1"
            activeSession={makeTransportSession({ name: 'sess-sub' })}
            quickData={makeQuickData() as any}
          />,
        );
        fireEvent.click(screen.getByTestId('composer-paste-btn'));
        view.rerender(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-2"
            subSessionId="sub-2"
            activeSession={makeTransportSession({ name: 'sess-sub' })}
            quickData={makeQuickData() as any}
          />,
        );
        await act(async () => {
          dFile.resolve([{
            types: ['image/png'],
            getType: async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
          }]);
          await dFile.promise;
        });
        expect(uploadFileMock).not.toHaveBeenCalled();

        // 4. Account switch without session change drops pending readText()
        const inputAcct = screen.getByRole('textbox') as HTMLDivElement;
        inputAcct.textContent = 'acct draft';
        fireEvent.input(inputAcct);
        const dAcct = deferred<string>();
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { readText: vi.fn(() => dAcct.promise) },
        });
        fireEvent.click(screen.getByTestId('composer-paste-btn'));
        setFileRelayUser('user-b');
        await act(async () => {
          dAcct.resolve('user-a secret');
          await dAcct.promise;
        });
        expect((screen.getByRole('textbox') as HTMLDivElement).textContent).toBe('acct draft');

        // 5. Long-text upload completion after switching session suppresses warning/focus on new target
        const dLongUpload = deferred<{ attachment: { daemonPath: string } }>();
        uploadFileMock.mockImplementationOnce(() => dLongUpload.promise);
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { readText: vi.fn(async () => 'z'.repeat(20_500)) },
        });
        await act(async () => {
          fireEvent.click(screen.getByTestId('composer-paste-btn'));
        });
        await waitFor(() => {
          expect(uploadFileMock).toHaveBeenCalledTimes(1);
        });
        view.rerender(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-3"
            activeSession={makeTransportSession({ name: 'sess-C' })}
            quickData={makeQuickData() as any}
          />,
        );
        const focusSpy = vi.spyOn(screen.getByRole('textbox'), 'focus');
        await act(async () => {
          dLongUpload.resolve({ attachment: { daemonPath: '/tmp/late-long.txt' } });
          await dLongUpload.promise;
        });
        expect(screen.queryByText(/long_text_attached/)).toBeNull();
        expect(focusSpy).not.toHaveBeenCalled();
        focusSpy.mockRestore();

        // 6. Unmount while clipboard.read() returning image blob is pending must not upload
        uploadFileMock.mockClear();
        const dUnmountFile = deferred<Array<{ types: string[]; getType: () => Promise<Blob> }>>();
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { read: vi.fn(() => dUnmountFile.promise), readText: vi.fn(async () => '') },
        });
        fireEvent.click(screen.getByTestId('composer-paste-btn'));
        view.unmount();
        await act(async () => {
          dUnmountFile.resolve([{
            types: ['image/png'],
            getType: async () => new Blob([new Uint8Array([4, 5, 6])], { type: 'image/png' }),
          }]);
          await dUnmountFile.promise;
        });
        expect(uploadFileMock).not.toHaveBeenCalled();
      } finally {
        setFileRelayUser(null);
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: prevClipboard });
      }
    });

    it('defines session.paste, session.paste_empty, and session.paste_unavailable across all 7 locales', () => {
      const webRoot = resolve(process.cwd().endsWith('/web') ? process.cwd() : resolve(process.cwd(), 'web'));
      for (const locale of SUPPORTED_LOCALES) {
        const messages = JSON.parse(readFileSync(resolve(webRoot, `src/i18n/locales/${locale}.json`), 'utf8')) as {
          session?: Record<string, unknown>;
        };
        expect(typeof messages.session?.paste, `${locale} session.paste`).toBe('string');
        expect((messages.session?.paste as string).trim().length, `${locale} session.paste`).toBeGreaterThan(0);
        expect(typeof messages.session?.paste_empty, `${locale} session.paste_empty`).toBe('string');
        expect((messages.session?.paste_empty as string).trim().length, `${locale} session.paste_empty`).toBeGreaterThan(0);
        expect(typeof messages.session?.paste_unavailable, `${locale} session.paste_unavailable`).toBe('string');
        expect((messages.session?.paste_unavailable as string).trim().length, `${locale} session.paste_unavailable`).toBeGreaterThan(0);
      }
    });
  });

  describe('macOS Ctrl+A and Ctrl+E line-edge navigation', () => {
    const mockPlatform = (platform: string, userAgent: string) => {
      Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: undefined });
      Object.defineProperty(navigator, 'platform', { configurable: true, value: platform });
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: userAgent });
    };

    const setDomCaret = (node: Node, offset: number) => {
      const sel = window.getSelection()!;
      const range = document.createRange();
      range.setStart(node, offset);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    };

    it('moves caret to line start/end on Ctrl+A / Ctrl+E for single-line, multiline, <div> blocks, inline chips, and empty input on macOS', () => {
      const prevPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
      const prevUa = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
      const prevUaData = Object.getOwnPropertyDescriptor(navigator, 'userAgentData');
      try {
        mockPlatform('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');
        render(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-mac"
            activeSession={makeTransportSession({ name: 'sess-mac' })}
            quickData={makeQuickData() as any}
          />,
        );
        const input = screen.getByRole('textbox') as HTMLDivElement;

        // 0. Empty composer does not throw on Ctrl+A / Ctrl+E.
        input.textContent = '';
        setDomCaret(input, 0);
        fireEvent.keyDown(input, { key: 'a', code: 'KeyA', ctrlKey: true });
        fireEvent.keyDown(input, { key: 'e', code: 'KeyE', ctrlKey: true });

        // 1. Single-line plain text.
        input.textContent = 'hello world';
        const singleText = input.firstChild as Text;
        setDomCaret(singleText, 7);
        const evA = new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true });
        input.dispatchEvent(evA);
        expect(evA.defaultPrevented).toBe(true);
        const sel = window.getSelection()!;
        expect(sel.isCollapsed).toBe(true);
        expect(sel.focusNode).toBe(singleText);
        expect(sel.focusOffset).toBe(0);

        const evE = new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', ctrlKey: true, bubbles: true, cancelable: true });
        input.dispatchEvent(evE);
        expect(evE.defaultPrevented).toBe(true);
        expect(sel.isCollapsed).toBe(true);
        expect(sel.focusNode).toBe(singleText);
        expect(sel.focusOffset).toBe(11);

        // 2. Plain text with \n lines: Ctrl+A stays at start of line 2 (offset 6), Ctrl+E moves to end of line 1 (offset 5).
        input.textContent = 'line1\nline2';
        const multiText = input.firstChild as Text;
        setDomCaret(multiText, 9);
        fireEvent.keyDown(input, { key: 'a', code: 'KeyA', ctrlKey: true });
        expect(sel.focusNode).toBe(multiText);
        expect(sel.focusOffset).toBe(6);

        setDomCaret(multiText, 2);
        fireEvent.keyDown(input, { key: 'e', code: 'KeyE', ctrlKey: true });
        expect(sel.focusNode).toBe(multiText);
        expect(sel.focusOffset).toBe(5);

        // 3. ContentEditable <div> blocks: <div>line1</div><div>line2</div>
        input.innerHTML = '';
        const div1 = document.createElement('div');
        div1.textContent = 'line1';
        const div2 = document.createElement('div');
        div2.textContent = 'line2';
        input.appendChild(div1);
        input.appendChild(div2);
        const div2Text = div2.firstChild as Text;
        setDomCaret(div2Text, 3);
        fireEvent.keyDown(input, { key: 'a', code: 'KeyA', ctrlKey: true });
        expect(sel.focusNode).toBe(div2Text);
        expect(sel.focusOffset).toBe(0);

        fireEvent.keyDown(input, { key: 'e', code: 'KeyE', ctrlKey: true });
        expect(sel.focusNode).toBe(div2Text);
        expect(sel.focusOffset).toBe(5);

        // 4. Inline chip span + trailing text.
        input.innerHTML = '';
        const chip = document.createElement('span');
        chip.textContent = '@alice ';
        const tail = document.createTextNode('hello');
        input.appendChild(chip);
        input.appendChild(tail);
        setDomCaret(tail, 3);
        fireEvent.keyDown(input, { key: 'a', code: 'KeyA', ctrlKey: true });
        expect(sel.focusNode).toBe(chip.firstChild);
        expect(sel.focusOffset).toBe(0);
      } finally {
        if (prevPlatform) Object.defineProperty(navigator, 'platform', prevPlatform);
        if (prevUa) Object.defineProperty(navigator, 'userAgent', prevUa);
        if (prevUaData) Object.defineProperty(navigator, 'userAgentData', prevUaData);
      }
    });

    it('extends selection on Shift+Ctrl+A / Shift+Ctrl+E and ignores non-macOS, defaultPrevented, and IME events', () => {
      const prevPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
      const prevUa = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
      const prevUaData = Object.getOwnPropertyDescriptor(navigator, 'userAgentData');
      try {
        mockPlatform('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');
        render(
          <SessionControls
            ws={makeWs() as any}
            serverId="srv-mac-ext"
            activeSession={makeTransportSession({ name: 'sess-mac-ext' })}
            quickData={makeQuickData() as any}
          />,
        );
        const input = screen.getByRole('textbox') as HTMLDivElement;
        input.textContent = 'alpha\nbeta';
        const textNode = input.firstChild as Text;
        const sel = window.getSelection()!;

        // Ctrl+Shift+A from middle of second line (offset 8 -> 'be|ta') extends selection backward to 'alpha\n|beta' (offset 6).
        setDomCaret(textNode, 8);
        fireEvent.keyDown(input, { key: 'a', code: 'KeyA', ctrlKey: true, shiftKey: true });
        expect(sel.anchorNode).toBe(textNode);
        expect(sel.anchorOffset).toBe(8);
        expect(sel.focusNode).toBe(textNode);
        expect(sel.focusOffset).toBe(6);

        // Ctrl+Shift+E from offset 2 extends forward to end of line 1 (offset 5).
        setDomCaret(textNode, 2);
        fireEvent.keyDown(input, { key: 'e', code: 'KeyE', ctrlKey: true, shiftKey: true });
        expect(sel.anchorNode).toBe(textNode);
        expect(sel.anchorOffset).toBe(2);
        expect(sel.focusNode).toBe(textNode);
        expect(sel.focusOffset).toBe(5);

        // Pre-prevented event (e.g. user still bound Ctrl+A shortcut in Shortcuts settings) must NOT be hijacked.
        setDomCaret(textNode, 4);
        const prePrevented = new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true });
        prePrevented.preventDefault();
        input.dispatchEvent(prePrevented);
        expect(sel.focusOffset).toBe(4);

        // IME composing key event must NOT move caret.
        setDomCaret(textNode, 4);
        fireEvent.keyDown(input, { key: 'a', code: 'KeyA', ctrlKey: true, isComposing: true });
        expect(sel.focusOffset).toBe(4);

        // Non-macOS platform must NOT intercept Ctrl+A.
        mockPlatform('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
        setDomCaret(textNode, 4);
        const winEv = new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true });
        input.dispatchEvent(winEv);
        expect(winEv.defaultPrevented).toBe(false);
        expect(sel.focusOffset).toBe(4);
      } finally {
        if (prevPlatform) Object.defineProperty(navigator, 'platform', prevPlatform);
        if (prevUa) Object.defineProperty(navigator, 'userAgent', prevUa);
        if (prevUaData) Object.defineProperty(navigator, 'userAgentData', prevUaData);
      }
    });
  });

  describe('shell terminal shortcut paste button', () => {
    it('renders terminal-paste-btn in .shortcuts on desktop and mobile for shell/script, sends clipboard text via ws.sendInput, warns on empty/unavailable, disables when read-only, and hides for non-shell', async () => {
      const prevClipboard = navigator.clipboard;
      const readTextMock = vi.fn<() => Promise<string>>();
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { readText: readTextMock },
      });

      try {
        for (const width of [1280, 390]) {
          Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
          const ws = makeWs();
          const { unmount } = render(
            <SessionControls
              ws={ws as any}
              serverId={`srv-sh-${width}`}
              activeSession={makeSession({ name: `deck_sub_sh_${width}`, agentType: 'shell' })}
              quickData={makeQuickData() as any}
            />,
          );
          const pasteBtn = screen.getByTestId('terminal-paste-btn') as HTMLButtonElement;
          expect(pasteBtn.closest('.shortcuts')).toBeTruthy();
          expect(pasteBtn.disabled).toBe(false);

          // Primary pointerDown preserves terminal focus
          const pointerDownEventName = 'onpointerdown' in pasteBtn ? 'pointerdown' : 'PointerDown';
          const pd = new MouseEvent(pointerDownEventName, { bubbles: true, cancelable: true, button: 0 });
          fireEvent(pasteBtn, pd);
          expect(pd.defaultPrevented).toBe(true);

          readTextMock.mockResolvedValueOnce('echo from shortcut\n');
          await act(async () => {
            fireEvent.click(pasteBtn);
          });
          expect(ws.sendInput).toHaveBeenCalledWith(`deck_sub_sh_${width}`, 'echo from shortcut\n');

          // Empty clipboard shows localized warning without sending input
          readTextMock.mockResolvedValueOnce('');
          await act(async () => {
            fireEvent.click(pasteBtn);
          });
          expect(await screen.findByText('paste_empty')).toBeTruthy();

          // Unavailable clipboard shows warning without sending input
          readTextMock.mockRejectedValueOnce(new Error('denied'));
          await act(async () => {
            fireEvent.click(pasteBtn);
          });
          expect(await screen.findByText('paste_unavailable')).toBeTruthy();
          expect(ws.sendInput).toHaveBeenCalledTimes(1);
          unmount();
        }

        // Also renders for 'script' sessions and disables for read-only shared shell views
        const wsRo = makeWs();
        const { unmount: unmountRo } = render(
          <SessionControls
            ws={wsRo as any}
            serverId="srv-sh-ro"
            activeSession={makeSession({
              name: 'deck_sub_script_ro',
              agentType: 'script',
              sharedState: {
                outgoing: false,
                status: 'active',
                effectiveRole: 'viewer',
                targetKind: 'session',
              } as any,
            })}
            quickData={makeQuickData() as any}
          />,
        );
        const roPasteBtn = screen.getByTestId('terminal-paste-btn') as HTMLButtonElement;
        expect(roPasteBtn.disabled).toBe(true);
        await act(async () => {
          fireEvent.click(roPasteBtn);
        });
        expect(wsRo.sendInput).not.toHaveBeenCalled();
        unmountRo();

        // Non-shell sessions do NOT render terminal-paste-btn
        const wsCc = makeWs();
        const { unmount: unmountCc } = render(
          <SessionControls
            ws={wsCc as any}
            serverId="srv-cc"
            activeSession={makeSession({ name: 'deck_sub_cc', agentType: 'claude-code' })}
            quickData={makeQuickData() as any}
          />,
        );
        expect(screen.queryByTestId('terminal-paste-btn')).toBeNull();
        unmountCc();
      } finally {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: DEFAULT_INNER_WIDTH });
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: prevClipboard });
      }
    });
  });

  describe('Shell / Script MobileComputerKeyboard and one-tap terminal paste', () => {
    it('renders shell-virtual-keyboard-btn and terminal-paste-btn only for shell/script sessions and gates read-only/disconnected state', () => {
      const ws = makeWs();
      const nonShell = render(
        <SessionControls
          ws={ws as any}
          serverId="srv-sh"
          activeSession={makeSession({ name: 'deck_sh_brain', agentType: 'claude-code' })}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByTestId('shell-virtual-keyboard-btn')).toBeNull();
      expect(screen.queryByTestId('terminal-paste-btn')).toBeNull();
      nonShell.unmount();

      for (const agentType of ['shell', 'script'] as const) {
        const view = render(
          <SessionControls
            ws={ws as any}
            serverId="srv-sh"
            activeSession={makeSession({ name: `deck_sh_${agentType}`, agentType })}
            quickData={makeQuickData() as any}
          />,
        );
        const kbBtn = screen.getByTestId('shell-virtual-keyboard-btn') as HTMLButtonElement;
        const pasteBtn = screen.getByTestId('terminal-paste-btn') as HTMLButtonElement;
        expect(kbBtn.disabled).toBe(false);
        expect(pasteBtn.disabled).toBe(false);

        // Read-only viewer share disables both buttons
        view.rerender(
          <SessionControls
            ws={ws as any}
            serverId="srv-sh"
            activeSession={makeSession({
              name: `deck_sh_${agentType}`,
              agentType,
              sharedState: { status: 'active', effectiveRole: 'viewer', targetKind: 'session', outgoing: false } as any,
            })}
            quickData={makeQuickData() as any}
          />,
        );
        expect((screen.getByTestId('shell-virtual-keyboard-btn') as HTMLButtonElement).disabled).toBe(true);
        expect((screen.getByTestId('terminal-paste-btn') as HTMLButtonElement).disabled).toBe(true);
        view.unmount();
      }
    });

    it('opens MobileComputerKeyboard for shell sessions and routes Keys chords, swipe-up symbols, F-keys, and IME text to ws.sendInput', () => {
      const ws = makeWs();
      const view = render(
        <SessionControls
          ws={ws as any}
          serverId="srv-sh"
          activeSession={makeSession({ name: 'deck_sh_term', agentType: 'shell' })}
          quickData={makeQuickData() as any}
        />,
      );

      const kbToggle = screen.getByTestId('shell-virtual-keyboard-btn') as HTMLButtonElement;
      expect(kbToggle.getAttribute('aria-expanded')).toBe('false');
      expect(view.container.querySelector('.shell-mobile-keyboard')).toBeNull();

      act(() => { kbToggle.click(); });
      expect(kbToggle.getAttribute('aria-expanded')).toBe('true');
      const kbRoot = view.container.querySelector('.shell-mobile-keyboard.remote-desktop-mobile-keyboard') as HTMLElement;
      expect(kbRoot).not.toBeNull();

      const keyButton = (label: string) => Array.from(
        kbRoot.querySelectorAll<HTMLButtonElement>('button'),
      ).find((button) => button.textContent === label || button.lastChild?.textContent === label)!;

      // Latch CTRL oneshot and tap 'c' -> Ctrl+C (\x03), then tap 'd' -> plain 'd'
      act(() => { keyButton('CTRL').click(); });
      expect(keyButton('CTRL').getAttribute('data-modifier-state')).toBe('oneshot');
      act(() => { keyButton('c').click(); });
      expect(ws.sendInput).toHaveBeenCalledWith('deck_sh_term', '\x03');
      expect(keyButton('CTRL').getAttribute('aria-pressed')).toBe('false');

      ws.sendInput.mockClear();
      act(() => { keyButton('d').click(); });
      expect(ws.sendInput).toHaveBeenCalledWith('deck_sh_term', 'd');

      // Page 0 F1 and ESC
      ws.sendInput.mockClear();
      act(() => { keyButton('F1').click(); });
      act(() => { keyButton('ESC').click(); });
      expect(ws.sendInput).toHaveBeenNthCalledWith(1, 'deck_sh_term', '\x1bOP');
      expect(ws.sendInput).toHaveBeenNthCalledWith(2, 'deck_sh_term', '\x1b');

      // Swipe up on '2' sends '@'
      const pageTwo = kbRoot.querySelectorAll('.remote-desktop-computer-keyboard-page')[1] as HTMLElement;
      const twoBtn = [...pageTwo.querySelectorAll<HTMLButtonElement>('button')]
        .find((b) => b.lastChild?.textContent === '2')!;
      ws.sendInput.mockClear();
      act(() => {
        fireEvent.pointerDown(twoBtn, { pointerId: 31, clientX: 100, clientY: 300 });
        fireEvent.pointerMove(twoBtn, { pointerId: 31, clientX: 100, clientY: 270 });
        fireEvent.pointerUp(twoBtn, { pointerId: 31, clientX: 100, clientY: 270 });
        twoBtn.click();
      });
      expect(ws.sendInput).toHaveBeenCalledWith('deck_sh_term', '@');

      // Switch to IME tab and send text + Enter + Backspace
      const imeTab = within(kbRoot).getByRole('tab', { name: 'mobile_keyboard_tab_ime' });
      act(() => { imeTab.click(); });
      const hiddenInput = kbRoot.querySelector('.remote-desktop-mobile-hidden-input') as HTMLTextAreaElement;
      expect(hiddenInput).not.toBeNull();

      ws.sendInput.mockClear();
      act(() => {
        hiddenInput.value = 'ls -la\n';
        fireEvent.input(hiddenInput);
      });
      expect(ws.sendInput).toHaveBeenNthCalledWith(1, 'deck_sh_term', 'ls -la');
      expect(ws.sendInput).toHaveBeenNthCalledWith(2, 'deck_sh_term', '\r');

      ws.sendInput.mockClear();
      act(() => {
        fireEvent.keyDown(hiddenInput, { key: 'Backspace', keyCode: 8 });
        fireEvent.keyDown(hiddenInput, { key: 'Enter', keyCode: 13 });
        fireEvent.keyDown(hiddenInput, { key: 'Delete', keyCode: 46 });
      });
      expect(ws.sendInput).toHaveBeenNthCalledWith(1, 'deck_sh_term', '\x7f');
      expect(ws.sendInput).toHaveBeenNthCalledWith(2, 'deck_sh_term', '\r');
      expect(ws.sendInput).toHaveBeenNthCalledWith(3, 'deck_sh_term', '\x1b[3~');

      // IME editing keys never accidentally apply held computer-keyboard modifiers (CTRL latched -> Backspace still \x7f)
      const keysTab = within(kbRoot).getByRole('tab', { name: 'mobile_keyboard_tab_keys' });
      act(() => { keysTab.click(); });
      act(() => { keyButton('CTRL').click(); });
      expect(keyButton('CTRL').getAttribute('data-modifier-state')).toBe('oneshot');
      act(() => { imeTab.click(); });
      const hiddenInputAfterCtrl = kbRoot.querySelector('.remote-desktop-mobile-hidden-input') as HTMLTextAreaElement;
      ws.sendInput.mockClear();
      act(() => {
        fireEvent.keyDown(hiddenInputAfterCtrl, { key: 'Backspace', keyCode: 8 });
      });
      expect(ws.sendInput).toHaveBeenCalledWith('deck_sh_term', '\x7f');

      // Close button dismisses keyboard
      const closeBtn = within(kbRoot).getByRole('button', { name: 'close_mobile_keyboard' });
      act(() => { closeBtn.click(); });
      expect(view.container.querySelector('.shell-mobile-keyboard')).toBeNull();
      expect(kbToggle.getAttribute('aria-expanded')).toBe('false');
      view.unmount();
    });

    it('routes web clipboard fallback via terminal-paste-btn to ws.sendInput and rejects empty/file clipboard cleanly', async () => {
      const ws = makeWs();
      const onAfterAction = vi.fn();
      let clipMode: 'text' | 'empty' | 'file' = 'text';
      const prevClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          read: vi.fn(async () => {
            if (clipMode === 'empty') return [];
            if (clipMode === 'file') {
              return [{
                types: ['image/png'],
                getType: async () => new Blob(['png'], { type: 'image/png' }),
              }];
            }
            return [{
              types: ['text/plain'],
              getType: async () => ({
                type: 'text/plain',
                size: 12,
                text: async () => 'echo pasted\n',
              }),
            }];
          }),
          readText: vi.fn(async () => (clipMode === 'text' ? 'echo pasted\n' : '')),
        },
      });
      try {
        const view = render(
          <SessionControls
            ws={ws as any}
            serverId="srv-sh-paste"
            activeSession={makeSession({ name: 'deck_sh_paste', agentType: 'shell' })}
            quickData={makeQuickData() as any}
            onAfterAction={onAfterAction}
          />,
        );
        const pasteBtn = screen.getByTestId('terminal-paste-btn') as HTMLButtonElement;

        await act(async () => {
          pasteBtn.click();
        });
        await waitFor(() => expect(ws.sendInput).toHaveBeenCalledWith('deck_sh_paste', 'echo pasted\n'));
        expect(onAfterAction).toHaveBeenCalledTimes(1);

        // Non-text file clipboard shows warning and does not write to PTY
        clipMode = 'file';
        ws.sendInput.mockClear();
        await act(async () => {
          pasteBtn.click();
        });
        await waitFor(() => expect(screen.getByText('paste_text_only')).toBeTruthy());
        expect(ws.sendInput).not.toHaveBeenCalled();

        // Empty clipboard shows empty warning
        clipMode = 'empty';
        await act(async () => {
          pasteBtn.click();
        });
        await waitFor(() => expect(screen.getByText('paste_empty')).toBeTruthy());
        view.unmount();
      } finally {
        if (prevClipboard) Object.defineProperty(navigator, 'clipboard', prevClipboard);
        else delete (navigator as unknown as { clipboard?: unknown }).clipboard;
      }
    });
  });

  describe('Mounted skill composer integration', () => {
    it('clears pending combo confirmation across cross-server same-named session and sub-session switches while isolating skill drafts', async () => {
      listAgentSkillsMock.mockResolvedValue([
        { name: 'review', description: 'Review skill', source: 'team/review', layer: 'project' },
      ]);
      const ws = makeWs();
      const view = render(
        <SessionControls
          ws={ws as any}
          serverId="srv-a"
          activeSession={makeTransportSession({ name: 'my-session', agentType: 'qwen', role: 'brain' })}
          sessions={[]}
          subSessions={[
            { sessionName: 'deck_sub_w1', type: 'codex-sdk', label: 'Worker', state: 'idle', parentSession: 'my-session' },
          ]}
          quickData={makeQuickData() as any}
        />,
      );
      await flushAsync();

      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      fireEvent.click(screen.getByTestId('mock-qp-skill-review'));
      expect(screen.getByTestId('composer-mounted-skill-review')).toBeTruthy();

      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = 'run combo';
      fireEvent.input(input);
      fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
      fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));
      expect(screen.getByText('combo_send_confirm_title')).toBeDefined();

      // Switch in-place to SAME session name on DIFFERENT server -> confirmation dialog and ref must clear immediately
      view.rerender(
        <SessionControls
          ws={ws as any}
          serverId="srv-b"
          activeSession={makeTransportSession({ name: 'my-session', agentType: 'qwen', role: 'brain' })}
          sessions={[]}
          subSessions={[]}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByText('combo_send_confirm_title')).toBeNull();
      expect(screen.queryByTestId('composer-mounted-skill-review')).toBeNull();

      // Mount a separate skill on srv-b, start combo confirm, then switch to a sub-session -> also clears pending confirm & isolates draft
      await flushAsync();
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      fireEvent.click(screen.getByTestId('mock-qp-skill-review'));
      input.textContent = 'combo on b';
      fireEvent.input(input);
      fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
      fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));
      expect(screen.getByText('combo_send_confirm_title')).toBeDefined();

      view.rerender(
        <SessionControls
          ws={ws as any}
          serverId="srv-b"
          subSessionId="sub-1"
          hideWorkflowControls
          activeSession={makeTransportSession({ name: 'deck_sub_w1', agentType: 'qwen', role: 'worker' })}
          sessions={[]}
          subSessions={[]}
          quickData={makeQuickData() as any}
        />,
      );
      expect(screen.queryByText('combo_send_confirm_title')).toBeNull();
      expect(screen.queryByTestId('composer-mounted-skill-review')).toBeNull();

      // Switching back to srv-a my-session restores srv-a's mounted skill draft with NO stale combo confirm
      view.rerender(
        <SessionControls
          ws={ws as any}
          serverId="srv-a"
          activeSession={makeTransportSession({ name: 'my-session', agentType: 'qwen', role: 'brain' })}
          sessions={[]}
          subSessions={[]}
          quickData={makeQuickData() as any}
        />,
      );
      await waitFor(() => expect(screen.getByTestId('composer-mounted-skill-review')).toBeTruthy());
      expect(screen.queryByText('combo_send_confirm_title')).toBeNull();
      expect(gatherSendCalls(ws)).toHaveLength(0);
    });

    it('preserves mounted skill chips and storage across synchronous dual-channel send failure, keeps failed bubble, and clears after retry succeeds', async () => {
      listAgentSkillsMock.mockResolvedValue([
        { name: 'review', description: 'Review skill', source: 'team/review', layer: 'project' },
      ]);
      const ws = makeWs();
      ws.sendSessionCommandUrgent.mockImplementationOnce(() => { throw new Error('ws offline'); });
      sendSessionViaHttpMock.mockImplementationOnce(() => { throw new Error('http offline'); });
      const onSend = vi.fn();
      render(
        <SessionControls
          ws={ws as any}
          serverId="srv-fail"
          activeSession={makeTransportSession({ name: 'fail-sess', agentType: 'qwen' })}
          quickData={makeQuickData() as any}
          onSend={onSend}
        />,
      );
      await flushAsync();

      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      fireEvent.click(screen.getByTestId('mock-qp-skill-review'));
      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = 'audit diff';
      fireEvent.input(input);
      fireEvent.keyDown(input, { key: 'Enter' });

      // Failed optimistic bubble emitted, but mounted chip & sessionStorage draft preserved for retry!
      expect(onSend).toHaveBeenCalledWith('fail-sess', '$$(review@team/review) audit diff', expect.objectContaining({
        localFailure: 'http offline',
      }));
      expect(screen.getByTestId('composer-mounted-skill-review')).toBeTruthy();
      expect(sessionStorage.getItem('rcc_draft_skills_srv-fail:session:fail-sess')).toBeTruthy();

      // Retry succeeds cleanly and clears chips + draft storage
      input.textContent = 'retry audit diff';
      fireEvent.input(input);
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(sendSessionViaHttpMock).toHaveBeenCalledTimes(1);
      expect(gatherSendCalls(ws).at(-1)!.text).toBe('$$(review@team/review) retry audit diff');
      expect(screen.queryByTestId('composer-mounted-skill-review')).toBeNull();
      expect(sessionStorage.getItem('rcc_draft_skills_srv-fail:session:fail-sess')).toBeNull();
    });

    it('merges mounted skills into composer @ delegation in both orders while keeping standalone Quick Audit isolated', async () => {
      listAgentSkillsMock.mockResolvedValue([
        { name: 'review', description: 'Review skill', source: 'team/review', layer: 'project' },
      ]);
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          serverId="srv-del"
          activeSession={makeTransportSession({ name: 'deck_proj_brain', role: 'brain' })}
          subSessions={[
            { sessionName: 'deck_sub_reviewer', type: 'codex-sdk', label: 'Reviewer', state: 'idle', parentSession: 'deck_proj_brain' },
          ]}
          quickData={makeQuickData() as any}
        />,
      );
      await flushAsync();

      // Order 1: Mount skill FIRST, then pick @ delegate agent
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      fireEvent.click(screen.getByTestId('mock-qp-skill-review'));
      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = '@';
      fireEvent.input(input);
      fireEvent.click(screen.getByText('agents'));
      fireEvent.click(screen.getByText('Reviewer'));

      input.textContent = 'check auth';
      fireEvent.input(input);
      fireEvent.click(screen.getByRole('button', { name: /^send$/i }));

      let sent = gatherSendCalls(ws).at(-1)!;
      expect(sent.text).toContain('Target ID (pass directly to send_message; do not look it up): deck_sub_reviewer');
      expect(sent.text).toContain('$$(review@team/review) check auth');
      expect(screen.queryByTestId('composer-mounted-skill-review')).toBeNull();

      // Order 2: Pick @ delegate agent FIRST, then mount skill; standalone Quick Audit must remain isolated and keep mounted skill intact
      input.textContent = '@';
      fireEvent.input(input);
      fireEvent.click(screen.getByText('agents'));
      fireEvent.click(screen.getByText('Reviewer'));
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      fireEvent.click(screen.getByTestId('mock-qp-skill-review'));
      expect(screen.getByTestId('composer-mounted-skill-review')).toBeTruthy();

      // Standalone Quick Audit does NOT leak or consume composer mounted skills
      fireEvent.click(screen.getByRole('button', { name: /^Auto$/ }));
      fireEvent.click(screen.getByTestId('peer-audit-menu-item'));
      fireEvent.click(screen.getByTestId('quick-agent-delegation-candidate'));
      const quickAuditSent = gatherSendCalls(ws).at(-1)!;
      expect(quickAuditSent.text).not.toContain('$$(review@team/review)');
      expect(screen.getByTestId('composer-mounted-skill-review')).toBeTruthy();

      // Send composer @ delegation -> includes mounted skill and clears chip
      input.textContent = 'verify login';
      fireEvent.input(input);
      fireEvent.click(screen.getByRole('button', { name: /^send$/i }));
      sent = gatherSendCalls(ws).at(-1)!;
      expect(sent.text).toContain('$$(review@team/review) verify login');
      expect(screen.queryByTestId('composer-mounted-skill-review')).toBeNull();
    });

    it('merges mounted skills once into direct Team combo and workflow sends even when a pending @ delegate target is selected', async () => {
      listAgentSkillsMock.mockResolvedValue([
        { name: 'review', description: 'Review skill', source: 'team/review', layer: 'project' },
      ]);
      getUserPrefMock.mockImplementation(async (key: unknown) => {
        if (typeof key === 'string' && key.startsWith('p2p_session_config:')) {
          return JSON.stringify({
            sessions: { deck_sub_reviewer: { enabled: true, mode: 'audit' } },
            rounds: 1,
            workflowLibrary: [{
              id: 'wf_skill',
              schemaVersion: 1,
              title: 'Skill Flow',
              nodes: [{ id: 'n1', title: 'N', nodeKind: 'llm', preset: 'discuss', permissionScope: 'analysis_only' }],
              edges: [],
              rootNodeId: 'n1',
            }],
          });
        }
        return null;
      });
      const ws = makeWs();
      render(
        <SessionControls
          ws={ws as any}
          serverId="srv-combo-del"
          activeSession={makeTransportSession({ name: 'deck_proj_brain', role: 'brain' })}
          subSessions={[
            { sessionName: 'deck_sub_reviewer', type: 'codex-sdk', label: 'Reviewer', state: 'idle', parentSession: 'deck_proj_brain' },
          ]}
          quickData={makeQuickData() as any}
        />,
      );
      await flushAsync();

      // 1. Mount skill + select @ delegate target, then launch Team combo directly -> cancel keeps chip, confirm sends skill ONCE & clears chip/storage
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      fireEvent.click(screen.getByTestId('mock-qp-skill-review'));
      const input = screen.getByRole('textbox') as HTMLDivElement;
      input.textContent = '@';
      fireEvent.input(input);
      fireEvent.click(screen.getByText('agents'));
      fireEvent.click(screen.getByText('Reviewer'));
      input.textContent = 'check auth';
      fireEvent.input(input);

      fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
      fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));
      expect(screen.getByText('combo_send_confirm_title')).toBeDefined();
      fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
      expect(gatherSendCalls(ws)).toHaveLength(0);
      expect(screen.getByTestId('composer-mounted-skill-review')).toBeTruthy();
      expect(sessionStorage.getItem('rcc_draft_skills_srv-combo-del:session:deck_proj_brain')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
      fireEvent.click(screen.getByText(/mode_audit→mode_review→mode_plan/i));
      const confirmBtn = screen.getAllByRole('button', { name: /^send$/i }).at(-1)!;
      fireEvent.click(confirmBtn);
      const comboSent = gatherSendCalls(ws).at(-1)!;
      expect(comboSent.text).toBe('$$(review@team/review) check auth');
      expect(comboSent.text.match(/\$\$\(review@team\/review\)/g)).toHaveLength(1);
      expect(screen.queryByTestId('composer-mounted-skill-review')).toBeNull();
      expect(sessionStorage.getItem('rcc_draft_skills_srv-combo-del:session:deck_proj_brain')).toBeNull();

      // 2. Mount skill + select @ delegate target, then launch saved Workflow directly -> merges skill ONCE & clears chip/storage
      fireEvent.click(screen.getByTestId('quick-skills-btn'));
      fireEvent.click(screen.getByTestId('mock-qp-skill-review'));
      input.textContent = '@';
      fireEvent.input(input);
      fireEvent.click(screen.getByText('agents'));
      fireEvent.click(screen.getByText('Reviewer'));
      input.textContent = 'check workflow';
      fireEvent.input(input);

      fireEvent.click(screen.getByRole('button', { name: /^team$/i }));
      fireEvent.click(screen.getByTestId('p2p-dropdown-tab-workflows'));
      fireEvent.click(screen.getByTestId('p2p-dropdown-workflow-wf_skill'));
      const wfSent = gatherSendCalls(ws).at(-1)!;
      expect(wfSent.text).toBe('$$(review@team/review) check workflow');
      expect(wfSent.text.match(/\$\$\(review@team\/review\)/g)).toHaveLength(1);
      expect(screen.queryByTestId('composer-mounted-skill-review')).toBeNull();
      expect(sessionStorage.getItem('rcc_draft_skills_srv-combo-del:session:deck_proj_brain')).toBeNull();
    });
  });
});
