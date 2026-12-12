import type { SessionContextBootstrapState } from '../../shared/session-context-bootstrap.js';
import type { SharedStateSummary } from './tab-sharing-ui.js';
import type { SupervisionMode } from '@shared/supervision-config.js';
import type { SupervisionHeartbeatSnapshot } from '@shared/supervision-heartbeat.js';

export type Priority = 0 | 1 | 2 | 3;

export interface TrackerIssue {
  id: string;
  title: string;
  body: string;
  priority: Priority;
  labels: string[];
  url: string;
  assignee?: string;
  state: 'open' | 'closed';
  createdAt: number;
  updatedAt: number;
}

export interface AutoFixTaskStatus {
  id: string;
  title: string;
  state: 'planning' | 'design_review' | 'implementing' | 'code_review' | 'approved' | 'done' | 'failed';
  discussionRounds: number;
  maxDiscussionRounds: number;
  coderSession: string;
  auditorSession: string;
  branch?: string;
  issueId?: string;
  startedAt: number;
  /** Optional authoritative terminal timestamps from newer task payloads. */
  finishedAt?: number;
  endedAt?: number;
  durationMs?: number;
  updatedAt: number;
  error?: string;
}

export interface SessionInfo {
  incognito?: boolean;
  name: string;
  sessionInstanceId?: string;
  runtimeEpoch?: string;
  project: string;
  role: 'brain' | `w${number}`;
  agentType: string;
  providerId?: string;
  agentVersion?: string;
  state: 'queued' | 'running' | 'idle' | 'stopped' | 'stopping' | 'error' | 'unknown';
  /** Local proof that a stale-turn acknowledgement observed the provider idle. */
  authoritativeIdleAt?: number;
  /** Last runtime activity generation applied to state/queue frames. */
  activityGeneration?: import('../../shared/session-activity-types.js').ActivityGenerationLike;
  error?: string | null;
  label?: string | null;
  userCreated?: boolean;
  projectDir?: string;
  description?: string | null;
  /** Runtime backing: 'process' for tmux-backed, 'transport' for network-backed. */
  runtimeType?: 'process' | 'transport';
  qwenModel?: string;
  ccPreset?: string | null;
  requestedModel?: string;
  activeModel?: string;
  qwenAuthType?: string;
  qwenAuthLimit?: string;
  qwenAvailableModels?: string[];
  copilotAvailableModels?: string[];
  cursorAvailableModels?: string[];
  codexAvailableModels?: string[];
  modelDisplay?: string;
  planLabel?: string;
  permissionLabel?: string;
  quotaLabel?: string;
  quotaUsageLabel?: string;
  quotaMeta?: import('../../shared/provider-quota.js').ProviderQuotaMeta | null;
  /** Codex pay-as-you-go usage credit balance — see shared/codex-credit-history.ts. */
  codexCreditsBalance?: string;
  codexCreditsHasCredits?: boolean;
  codexCreditsUnlimited?: boolean;
  effort?: import('../../shared/effort-levels.js').TransportEffortLevel;
  /**
   * Provider service tier for this session. Codex reports `priority` while its
   * Fast mode is on, which costs plan usage at 1.5x and is set on the thread --
   * so it survives every resume until something turns it back.
   */
  serviceTier?: string | null;
  contextNamespace?: SessionContextBootstrapState['contextNamespace'];
  contextNamespaceDiagnostics?: string[];
  transportConfig?: Record<string, unknown> | null;
  /** Minimal owner-authoritative projection exposed to shared-tab readers. */
  supervisionMode?: SupervisionMode | null;
  supervisionHeartbeat?: SupervisionHeartbeatSnapshot | null;
  taskPairEngineState?: 'pairs' | 'legacy' | 'off';
  taskPairEngineEnvDisabled?: boolean;
  transportPendingMessages?: string[];
  transportPendingMessageEntries?: import('./transport-queue.js').TransportPendingMessageEntry[];
  queueEpoch?: string;
  queueAuthorityId?: string;
  failedMessageEntries?: import('./transport-queue.js').TransportPendingMessageEntry[];
  /** Local queue settlement tombstones prevent equal-version stale snapshots from resurrecting sends. */
  transportPendingSettledMessageIds?: string[];
  /** Newest pending-queue version the UI has applied for this session.
   *  Used to drop stale out-of-order snapshots. See transport-queue.ts. */
  transportPendingMessageVersion?: number;
  /** Passive, share-scoped state supplied by share-aware server/bootstrap paths. */
  sharedState?: SharedStateSummary | null;
  /** DAEMON-AUTHORITATIVE: whether this session may serve as an execution-clone
   *  template. The UI renders this flag rather than recomputing eligibility. */
  executionTemplateEligible?: boolean;
  /** DAEMON-AUTHORITATIVE: ineligibility reason (meaningful only when
   *  `executionTemplateEligible === false`). */
  executionTemplateIneligibleReason?: string;
}

export interface ServerInfo {
  id: string;
  name: string;
  remark?: string | null;
  online: boolean;
  lastSeen?: number;
  accountUserId?: string;
  accountBadge?: string;
}

export type { TerminalDiff } from '../../src/shared/transport/terminal.js';
