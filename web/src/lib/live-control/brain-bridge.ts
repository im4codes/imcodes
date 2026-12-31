/**
 * Standalone Live Control <-> Brain asynchronous task bridge.
 *
 * Reuses existing frontend WS session commands (`session.send`, urgent
 * `session.stop`, `subsession.stop`) and live event streams without adding
 * any new server routes or placing business logic in `App()`.
 *
 * Isolation invariants:
 * - Tracks a strict per-live-session whitelist keyed by `sessionEpoch` +
 *   `serverId`. Unrelated projects/sessions are silently ignored.
 * - Clears the whitelist and cancels all queued spoken reports immediately on
 *   disconnect, reconnect failure, or account reset.
 * - Truncates terminal spoken summaries to <= 150 characters and injects them
 *   only when `!isSpeaking() && !isPlaybackActive()`.
 */
import type { LiveControlTranscriptEntry } from './fleet-registry.js';

export const BRAIN_SUMMARY_MAX_CHARS = 150;
const SPOKEN_RETRY_INTERVAL_MS = 250;

export interface BrainSessionDescriptor {
  name: string;
  project?: string;
  state?: string;
  isSub?: boolean;
  label?: string;
}

export interface BrainHostAdapter {
  getSessions: () => BrainSessionDescriptor[];
  getActiveSessionName: () => string | null;
  getCurrentServerId?: () => string | null;
  sendMessage: (sessionName: string, text: string) => boolean;
  stopSession: (sessionName: string, isSub: boolean) => boolean;
}

export interface LiveBrainBinding {
  sessionEpoch: number;
  isSpeaking: () => boolean;
  isPlaybackActive: () => boolean;
  injectSpokenEvent: (text: string) => Promise<void>;
}

export interface TrackedBrainTask {
  taskRef: string;
  sessionName: string;
  project: string;
  isSub: boolean;
  serverId: string | null;
  instructionPreview: string;
  status: 'dispatched' | 'running' | 'completed' | 'error' | 'stopped';
  lastSummary: string;
  dispatchedAt: number;
  updatedAt: number;
  sessionEpoch: number;
  announcedTerminalStatus: string | null;
}

export interface BrainSessionEventInput {
  type: 'running' | 'text' | 'idle' | 'error';
  sessionName: string;
  serverId?: string | null;
  project?: string;
  text?: string;
  error?: string;
}

/** Collapse whitespace and truncate strictly to `maxChars` Unicode code points. */
export function truncateBrainSummary(raw: string, maxChars = BRAIN_SUMMARY_MAX_CHARS): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const limit = Math.max(1, maxChars);
  const chars = Array.from(normalized);
  if (chars.length <= limit) return normalized;
  if (limit === 1) return '…';
  return `${chars.slice(0, limit - 1).join('')}…`;
}

export class LiveControlBrainBridge {
  private host: BrainHostAdapter | null = null;
  private binding: LiveBrainBinding | null = null;
  private bridgeEpoch = 0;
  private taskSeq = 0;
  private readonly tasksByRef = new Map<string, TrackedBrainTask>();
  private readonly refBySession = new Map<string, string>();
  private readonly spokenQueue: string[] = [];
  private drainTimer: ReturnType<typeof setTimeout> | null = null;

  registerHost(adapter: BrainHostAdapter | null): void {
    this.host = adapter;
  }

  bindLiveSession(binding: LiveBrainBinding): void {
    this.clearDrainTimer();
    this.spokenQueue.length = 0;
    this.tasksByRef.clear();
    this.refBySession.clear();
    this.bridgeEpoch += 1;
    this.binding = binding;
  }

  unbindLiveSession(): void {
    this.clearDrainTimer();
    this.spokenQueue.length = 0;
    this.tasksByRef.clear();
    this.refBySession.clear();
    this.bridgeEpoch += 1;
    this.binding = null;
  }

  hasTrackedSessions(): boolean {
    return this.binding !== null && this.refBySession.size > 0;
  }

  listTrackedTasks(): TrackedBrainTask[] {
    return [...this.tasksByRef.values()];
  }

  private clearDrainTimer(): void {
    if (this.drainTimer !== null) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
  }

  private resolveTargetSession(args: Record<string, unknown>): {
    name: string;
    project: string;
    isSub: boolean;
  } | null {
    if (!this.host) return null;
    const sessions = this.host.getSessions();
    const explicitSession = typeof args.session_name === 'string' ? args.session_name.trim() : '';
    const explicitProject = typeof args.project === 'string' ? args.project.trim().toLowerCase() : '';

    if (explicitSession) {
      const matched = sessions.find((s) => s.name === explicitSession);
      return {
        name: explicitSession,
        project: matched?.project ?? '',
        isSub: matched?.isSub ?? explicitSession.startsWith('deck_sub_'),
      };
    }

    if (explicitProject) {
      const matched = sessions.find((s) => (s.project ?? '').trim().toLowerCase() === explicitProject)
        ?? sessions.find((s) => s.name.toLowerCase().includes(explicitProject) || (s.label ?? '').toLowerCase().includes(explicitProject));
      if (!matched) return null;
      return {
        name: matched.name,
        project: matched.project ?? '',
        isSub: matched.isSub ?? matched.name.startsWith('deck_sub_'),
      };
    }

    const active = this.host.getActiveSessionName()?.trim();
    if (!active) return null;
    const matched = sessions.find((s) => s.name === active);
    return {
      name: active,
      project: matched?.project ?? '',
      isSub: matched?.isSub ?? active.startsWith('deck_sub_'),
    };
  }

  dispatchToBrain(args: Record<string, unknown>): Record<string, unknown> {
    if (!this.binding) {
      return { ok: false, error: 'live_session_inactive' };
    }
    if (!this.host) {
      return { ok: false, error: 'brain_host_unavailable' };
    }
    const instruction = typeof args.instruction === 'string' ? args.instruction.trim() : '';
    if (!instruction) {
      return { ok: false, error: 'invalid_instruction' };
    }
    const target = this.resolveTargetSession(args);
    if (!target) {
      return { ok: false, error: 'target_session_not_found' };
    }

    const sent = this.host.sendMessage(target.name, instruction);
    if (!sent) {
      return { ok: false, error: 'brain_send_failed' };
    }

    this.taskSeq += 1;
    const taskRef = `bt_${this.taskSeq}`;
    const now = Date.now();
    const task: TrackedBrainTask = {
      taskRef,
      sessionName: target.name,
      project: target.project,
      isSub: target.isSub,
      serverId: this.host.getCurrentServerId?.() ?? null,
      instructionPreview: truncateBrainSummary(instruction, 80),
      status: 'dispatched',
      lastSummary: '',
      dispatchedAt: now,
      updatedAt: now,
      sessionEpoch: this.binding.sessionEpoch,
      announcedTerminalStatus: null,
    };
    this.tasksByRef.set(taskRef, task);
    this.refBySession.set(target.name, taskRef);
    return {
      ok: true,
      taskRef,
      sessionName: target.name,
      project: target.project,
      status: task.status,
    };
  }

  private lookupTrackedTask(args: Record<string, unknown>): TrackedBrainTask | null {
    const taskRef = typeof args.task_ref === 'string' ? args.task_ref.trim() : '';
    if (taskRef) {
      return this.tasksByRef.get(taskRef) ?? null;
    }
    const sessionName = typeof args.session_name === 'string' ? args.session_name.trim() : '';
    if (sessionName) {
      const ref = this.refBySession.get(sessionName);
      return ref ? (this.tasksByRef.get(ref) ?? null) : null;
    }
    const all = [...this.tasksByRef.values()];
    return all.length > 0 ? all[all.length - 1]! : null;
  }

  queryTaskStatus(args: Record<string, unknown>): Record<string, unknown> {
    if (!this.binding) {
      return { ok: false, error: 'live_session_inactive' };
    }
    const task = this.lookupTrackedTask(args);
    if (!task) {
      return { ok: false, error: 'task_not_tracked' };
    }
    return {
      ok: true,
      taskRef: task.taskRef,
      sessionName: task.sessionName,
      project: task.project,
      status: task.status,
      summary: task.lastSummary,
      updatedAt: task.updatedAt,
    };
  }

  stopTask(args: Record<string, unknown>): Record<string, unknown> {
    if (!this.binding) {
      return { ok: false, error: 'live_session_inactive' };
    }
    if (!this.host) {
      return { ok: false, error: 'brain_host_unavailable' };
    }
    const task = this.lookupTrackedTask(args);
    if (!task) {
      return { ok: false, error: 'task_not_tracked' };
    }
    const stopped = this.host.stopSession(task.sessionName, task.isSub);
    if (!stopped) {
      return { ok: false, error: 'brain_stop_failed' };
    }
    task.status = 'stopped';
    task.updatedAt = Date.now();
    task.announcedTerminalStatus = 'stopped';
    return {
      ok: true,
      taskRef: task.taskRef,
      sessionName: task.sessionName,
      status: task.status,
    };
  }

  ingestTimelineEvent(
    event: { type?: string; sessionId?: string; payload?: Record<string, unknown> },
    serverId?: string | null,
  ): void {
    const sessionName = typeof event?.sessionId === 'string' ? event.sessionId : '';
    if (!sessionName || !this.refBySession.has(sessionName)) return;
    const type = typeof event.type === 'string' ? event.type : '';
    const payload = event.payload;
    if (type === 'session.state') {
      const state = typeof payload?.state === 'string' ? payload.state : '';
      if (state === 'running') {
        this.ingestSessionEvent({ type: 'running', sessionName, serverId });
      } else if (state === 'idle') {
        this.ingestSessionEvent({
          type: 'idle',
          sessionName,
          serverId,
          text: typeof payload?.text === 'string' ? payload.text : undefined,
        });
      } else if (state === 'error') {
        this.ingestSessionEvent({
          type: 'error',
          sessionName,
          serverId,
          error: typeof payload?.error === 'string' ? payload.error : (typeof payload?.message === 'string' ? payload.message : undefined),
        });
      }
      return;
    }
    if (type === 'assistant.text') {
      const text = typeof payload?.text === 'string' ? payload.text : '';
      if (text) this.ingestSessionEvent({ type: 'text', sessionName, serverId, text });
      return;
    }
    if (type === 'error' || type === 'session.error' || type === 'agent.error') {
      const error = typeof payload?.error === 'string'
        ? payload.error
        : (typeof payload?.message === 'string' ? payload.message : (typeof payload?.text === 'string' ? payload.text : 'Task failed'));
      this.ingestSessionEvent({ type: 'error', sessionName, serverId, error });
    }
  }

  ingestSessionEvent(event: BrainSessionEventInput): void {
    if (!this.binding || !event.sessionName) return;
    const taskRef = this.refBySession.get(event.sessionName);
    if (!taskRef) return;
    const task = this.tasksByRef.get(taskRef);
    if (!task) return;
    if (task.sessionEpoch !== this.binding.sessionEpoch) return;
    if (task.serverId !== null && event.serverId && task.serverId !== event.serverId) {
      return;
    }

    const now = Date.now();
    if (event.type === 'running') {
      task.status = 'running';
      task.updatedAt = now;
      return;
    }

    if (event.type === 'text') {
      if (typeof event.text === 'string' && event.text.trim()) {
        task.lastSummary = truncateBrainSummary(event.text, BRAIN_SUMMARY_MAX_CHARS);
        task.updatedAt = now;
      }
      return;
    }

    if (event.type === 'error') {
      const summary = truncateBrainSummary(event.error || event.text || task.lastSummary || 'Task failed', BRAIN_SUMMARY_MAX_CHARS);
      task.status = 'error';
      task.lastSummary = summary;
      task.updatedAt = now;
      if (task.announcedTerminalStatus !== 'error') {
        task.announcedTerminalStatus = 'error';
        this.enqueueSpokenReport(`Task update (${task.sessionName}, failed): ${summary}`);
      }
      return;
    }

    if (event.type === 'idle') {
      if (task.status === 'stopped') return;
      const summary = truncateBrainSummary(event.text || task.lastSummary || 'Task completed', BRAIN_SUMMARY_MAX_CHARS);
      task.status = 'completed';
      task.lastSummary = summary;
      task.updatedAt = now;
      if (task.announcedTerminalStatus !== 'completed') {
        task.announcedTerminalStatus = 'completed';
        this.enqueueSpokenReport(`Task update (${task.sessionName}, done): ${summary}`);
      }
    }
  }

  private enqueueSpokenReport(text: string): void {
    if (!this.binding) return;
    const clipped = truncateBrainSummary(text, BRAIN_SUMMARY_MAX_CHARS);
    if (!clipped) return;
    this.spokenQueue.push(clipped);
    this.scheduleSpokenDrain();
  }

  /** Trigger drain immediately when assistant speech finishes or is interrupted. */
  notifyAudioIdle(): void {
    if (this.spokenQueue.length > 0) {
      this.scheduleSpokenDrain();
    }
  }

  private scheduleSpokenDrain(): void {
    if (!this.binding || this.spokenQueue.length === 0) return;
    if (this.drainTimer !== null) return;
    const expectedEpoch = this.bridgeEpoch;
    const attempt = () => {
      this.drainTimer = null;
      if (!this.binding || this.bridgeEpoch !== expectedEpoch || this.spokenQueue.length === 0) {
        return;
      }
      if (this.binding.isSpeaking() || this.binding.isPlaybackActive()) {
        this.drainTimer = setTimeout(attempt, SPOKEN_RETRY_INTERVAL_MS);
        return;
      }
      const nextText = this.spokenQueue.shift();
      if (!nextText) return;
      void this.binding.injectSpokenEvent(nextText).catch(() => {});
      if (this.spokenQueue.length > 0) {
        this.drainTimer = setTimeout(attempt, SPOKEN_RETRY_INTERVAL_MS);
      }
    };
    this.drainTimer = setTimeout(attempt, 0);
  }

  buildReconnectContextSummary(
    viewMode: string,
    focusedTargetName: string | null,
    transcript: readonly LiveControlTranscriptEntry[],
  ): string {
    const parts: string[] = [
      `Session context after rolling reconnect: view=${viewMode}${focusedTargetName ? `, target=${focusedTargetName}` : ''}.`,
    ];
    const recent = transcript.slice(-3).map((t) => `${t.role}: ${truncateBrainSummary(t.text, 80)}`);
    if (recent.length > 0) {
      parts.push(`Recent turns: ${recent.join(' | ')}`);
    }
    const activeTasks = [...this.tasksByRef.values()].slice(-3);
    if (activeTasks.length > 0) {
      parts.push(`Tracked tasks: ${activeTasks.map((t) => `${t.taskRef}(${t.sessionName}:${t.status})`).join(', ')}`);
    }
    return parts.join(' ');
  }
}

export const liveControlBrainBridge = new LiveControlBrainBridge();
