import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  WORK_REPORT_ACCESS_ROLES,
  WORK_REPORT_LIMITS,
  WORK_REPORT_REVIEW_STATUSES,
  WORK_REPORT_VIEW_SCOPES,
  type WorkReportRecord,
} from '@shared/work-reports.js';
import { WORK_PLAN_SUBJECT_KIND } from '@shared/work-plans.js';
import {
  DELIVERABLE_ITEM_KINDS,
  isSafeDeliverableUrl,
  type DeliverableItem,
  type DeliverableRecord,
} from '@shared/deliverables.js';
import {
  downloadWorkReportsMarkdown,
  replyToWorkReportSession,
} from '../api/work-reports.js';
import { requestDeliverableOpenRemote } from '../deliverable-navigation.js';
import { DeliverableItemGlyph } from './DeliverableInlineCapsules.js';
import {
  formatWorkReportOriginLabel,
  formatWorkReportReadableSession,
} from '../util/work-report-origin.js';

export interface OpenWorkReportDeliverableCallbacks {
  onOpenCloudDoc?: (docId: string) => void;
  onOpenLocalDeliverable?: (item: DeliverableItem, deliverable: DeliverableRecord) => void;
  onDismissOverlay?: () => void;
}

export function openWorkReportDeliverableItem(
  item: DeliverableItem,
  deliverable: DeliverableRecord,
  callbacks: OpenWorkReportDeliverableCallbacks,
): void {
  if (item.kind === DELIVERABLE_ITEM_KINDS.URL) {
    const url = item.targetUrl?.trim() ?? '';
    if (!isSafeDeliverableUrl(url)) return;
    window.open(url, '_blank', 'noopener,noreferrer');
    return;
  }
  if (item.kind === DELIVERABLE_ITEM_KINDS.CLOUD_DOC) {
    if (item.cloudDocId) callbacks.onOpenCloudDoc?.(item.cloudDocId);
    return;
  }
  if (!item.serverId || !item.targetPath?.trim()) return;
  if (callbacks.onOpenLocalDeliverable) {
    callbacks.onOpenLocalDeliverable(item, deliverable);
    return;
  }
  requestDeliverableOpenRemote({
    serverId: item.serverId,
    item,
    deliverable,
    mode: 'preview',
  });
  // Always dismiss the opaque overlay so the opened preview window is visible.
  callbacks.onDismissOverlay?.();
}

export interface WorkReportDetailDrawerProps {
  open: boolean;
  report: WorkReportRecord | null;
  busy?: boolean;
  onClose: () => void;
  onDismissOverlay?: () => void;
  onUpdate: (id: string, patch: { reviewStatus?: WorkReportRecord['reviewStatus']; starred?: boolean; userNote?: string }) => Promise<WorkReportRecord | null>;
  onDelete: (id: string) => Promise<boolean>;
  onReportReplaced: (next: WorkReportRecord) => void;
  onJumpToSession?: (serverId: string, sessionName: string, title?: string) => void;
  onOpenWorkPlan?: (planId: string) => void;
  onOpenCloudDoc?: (docId: string) => void;
  onOpenLocalDeliverable?: (item: DeliverableItem, deliverable: DeliverableRecord) => void;
}

function formatFullTimestamp(ts: number): string {
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return '';
  }
}

interface WorkReportDetailDrawerBodyProps {
  report: WorkReportRecord;
  busy: boolean;
  onClose: () => void;
  onDismissOverlay?: () => void;
  onUpdate: WorkReportDetailDrawerProps['onUpdate'];
  onDelete: WorkReportDetailDrawerProps['onDelete'];
  onReportReplaced: WorkReportDetailDrawerProps['onReportReplaced'];
  onJumpToSession?: WorkReportDetailDrawerProps['onJumpToSession'];
  onOpenWorkPlan?: WorkReportDetailDrawerProps['onOpenWorkPlan'];
  onOpenCloudDoc?: WorkReportDetailDrawerProps['onOpenCloudDoc'];
  onOpenLocalDeliverable?: WorkReportDetailDrawerProps['onOpenLocalDeliverable'];
}

/**
 * Keyed strictly by `report.id` inside the persistent backdrop so switching
 * reports structurally isolates note/reply drafts and cancels stale UI updates.
 */
function WorkReportDetailDrawerBody({
  report,
  busy,
  onClose,
  onDismissOverlay,
  onUpdate,
  onDelete,
  onReportReplaced,
  onJumpToSession,
  onOpenWorkPlan,
  onOpenCloudDoc,
  onOpenLocalDeliverable,
}: WorkReportDetailDrawerBodyProps) {
  const { t } = useTranslation();
  const [noteDraft, setNoteDraft] = useState(report.userNote ?? '');
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteStatus, setNoteStatus] = useState<'idle' | 'saved' | 'error'>('idle');
  const [replyDraft, setReplyDraft] = useState('');
  const [replySending, setReplySending] = useState(false);
  const [replyFeedback, setReplyFeedback] = useState<{ kind: 'ok' | 'warn' | 'error'; text: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const noteDirtyRef = useRef(false);
  const noteDraftRef = useRef(noteDraft);
  noteDraftRef.current = noteDraft;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Only mirror server-updated userNote into the editor when the user has no unsaved local note draft.
  // Never reset `replyDraft` when `userNote` changes.
  useEffect(() => {
    if (!noteDirtyRef.current) {
      setNoteDraft(report.userNote ?? '');
    }
  }, [report.userNote]);

  const isOwner = report.accessRole === WORK_REPORT_ACCESS_ROLES.OWNER;
  const hasOriginSession = Boolean(report.serverId && report.sessionName);
  const body = report.structuredBody ?? {};
  const metrics = body.metrics ?? [];
  const highlights = body.highlights ?? [];
  const risks = body.risksOrDecisions ?? [];
  const nextSteps = body.nextSteps ?? [];
  const originLabel = formatWorkReportOriginLabel({
    serverName: report.serverName,
    projectName: report.projectName,
    sessionLabel: report.sessionLabel,
    sessionName: report.sessionName,
  });
  const readableSession = formatWorkReportReadableSession({
    sessionLabel: report.sessionLabel,
    projectName: report.projectName,
    sessionName: report.sessionName,
  });

  const handleSaveNote = async () => {
    if (!isOwner || noteSaving) return;
    const savedValue = noteDraftRef.current;
    setNoteSaving(true);
    setNoteStatus('idle');
    try {
      const updated = await onUpdate(report.id, { userNote: savedValue });
      if (!mountedRef.current) return;
      if (updated) {
        if (noteDraftRef.current === savedValue) {
          noteDirtyRef.current = false;
          setNoteDraft(updated.userNote ?? savedValue);
        }
        setNoteStatus('saved');
      } else {
        setNoteStatus('error');
      }
    } catch {
      if (mountedRef.current) setNoteStatus('error');
    } finally {
      if (mountedRef.current) setNoteSaving(false);
    }
  };

  const handleSendReply = async () => {
    if (!isOwner || !hasOriginSession || replySending) return;
    const trimmed = replyDraft.trim();
    if (!trimmed) return;
    const sentReportId = report.id;
    setReplySending(true);
    setReplyFeedback(null);
    try {
      const res = await replyToWorkReportSession({ report, instruction: trimmed });
      if (res.updatedReport) {
        onReportReplaced(res.updatedReport);
      }
      if (!mountedRef.current || report.id !== sentReportId) return;
      setReplyDraft((prev) => (prev.trim() === trimmed ? '' : prev));
      if (res.updatedReport && !noteDirtyRef.current) {
        setNoteDraft(res.updatedReport.userNote);
      }
      if (res.noteError) {
        setReplyFeedback({ kind: 'warn', text: t('workReports.replySentNoteFailed') });
      } else {
        setReplyFeedback({ kind: 'ok', text: t('workReports.replySent') });
      }
    } catch (err) {
      if (!mountedRef.current || report.id !== sentReportId) return;
      setReplyFeedback({
        kind: 'error',
        text: err instanceof Error && err.message ? err.message : t('workReports.replyFailed'),
      });
    } finally {
      if (mountedRef.current && report.id === sentReportId) {
        setReplySending(false);
      }
    }
  };

  const handleExportSingle = async () => {
    if (exporting) return;
    setExporting(true);
    setExportError(null);
    try {
      await downloadWorkReportsMarkdown({
        ids: [report.id],
        title: report.title,
        filter: { scope: WORK_REPORT_VIEW_SCOPES.ALL },
      });
    } catch (err) {
      if (mountedRef.current) {
        setExportError(err instanceof Error && err.message ? err.message : t('workReports.actionFailed'));
      }
    } finally {
      if (mountedRef.current) setExporting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!isOwner) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    const deleted = await onDelete(report.id);
    if (deleted && mountedRef.current) {
      setConfirmDelete(false);
      onClose();
    }
  };

  return (
    <>
      <header class="work-report-drawer-header">
        <div class="work-report-drawer-head-main">
          <div class="work-report-badges-row">
            <span class={`work-report-outcome is-${report.outcome}`}>
              {t(`workReports.outcome_${report.outcome}`)}
            </span>
            <span class="work-report-category-pill">
              {t(`workReports.category_${report.category}`)}
            </span>
            {!isOwner && (
              <span class="work-report-viewer-pill" data-testid="work-report-viewer-badge">
                {report.ownerDisplayName || report.groupName || t('workReports.readOnly')}
              </span>
            )}
          </div>
          <h2 class="work-report-drawer-title">{report.title}</h2>
          <div class="work-report-drawer-meta">
            {originLabel && <span>{originLabel}</span>}
            <span>{formatFullTimestamp(report.reportedAt)}</span>
          </div>
        </div>
        <button
          type="button"
          class="work-report-icon-btn"
          data-testid="work-report-drawer-close"
          aria-label={t('common.close')}
          onClick={onClose}
        >
          ✕
        </button>
      </header>

      <div class="work-report-drawer-toolbar">
        {isOwner && (
          <>
            <button
              type="button"
              class="work-report-btn"
              data-testid="work-report-drawer-toggle-read"
              disabled={busy}
              onClick={() => {
                const nextStatus = report.reviewStatus === WORK_REPORT_REVIEW_STATUSES.UNREAD
                  ? WORK_REPORT_REVIEW_STATUSES.READ
                  : WORK_REPORT_REVIEW_STATUSES.UNREAD;
                void onUpdate(report.id, { reviewStatus: nextStatus });
              }}
            >
              {report.reviewStatus === WORK_REPORT_REVIEW_STATUSES.UNREAD
                ? t('workReports.markRead')
                : t('workReports.markUnread')}
            </button>
            <button
              type="button"
              class={`work-report-btn${report.starred ? ' is-starred' : ''}`}
              data-testid="work-report-drawer-toggle-star"
              disabled={busy}
              onClick={() => { void onUpdate(report.id, { starred: !report.starred }); }}
            >
              {report.starred ? `★ ${t('workReports.unstar')}` : `☆ ${t('workReports.star')}`}
            </button>
            <button
              type="button"
              class="work-report-btn"
              data-testid="work-report-drawer-archive"
              disabled={busy || report.reviewStatus === WORK_REPORT_REVIEW_STATUSES.ARCHIVED}
              onClick={() => {
                void onUpdate(report.id, { reviewStatus: WORK_REPORT_REVIEW_STATUSES.ARCHIVED });
              }}
            >
              {t('workReports.archive')}
            </button>
          </>
        )}
        {report.subjectKind === WORK_PLAN_SUBJECT_KIND && report.subjectId && onOpenWorkPlan && (
          <button
            type="button"
            class="work-report-plan-link-pill"
            data-testid="work-report-drawer-open-plan"
            onClick={() => onOpenWorkPlan(report.subjectId!)}
          >
            {t('workPlans.viewParentPlan')}
          </button>
        )}
        <button
          type="button"
          class="work-report-btn"
          data-testid="work-report-drawer-export-md"
          disabled={exporting}
          onClick={() => { void handleExportSingle(); }}
        >
          {t('workReports.exportSingleMd')}
        </button>
        {isOwner && hasOriginSession && onJumpToSession && (
          <button
            type="button"
            class="work-report-btn"
            data-testid="work-report-drawer-jump"
            onClick={() => onJumpToSession(report.serverId!, report.sessionName!, report.title)}
          >
            {t('workReports.jumpToSession')}
          </button>
        )}
        {isOwner && (
          <button
            type="button"
            class={`work-report-btn is-danger${confirmDelete ? ' is-confirming' : ''}`}
            data-testid="work-report-drawer-delete"
            disabled={busy}
            onClick={() => { void handleConfirmDelete(); }}
          >
            {confirmDelete ? t('workReports.confirmDelete') : t('workReports.delete')}
          </button>
        )}
      </div>

      {exportError && (
        <div class="work-reports-notice is-error" role="alert">
          <span>{exportError}</span>
        </div>
      )}

      <div class="work-report-drawer-body">
        {/* Section 1: Summary & Key Metrics */}
        <section class="work-report-section" data-testid="work-report-section-summary">
          <h3 class="work-report-section-title">{t('workReports.sectionSummary')}</h3>
          {report.summary.trim() ? (
            <p class="work-report-summary-text">{report.summary}</p>
          ) : (
            <p class="work-report-muted">{t('workReports.noSummary')}</p>
          )}
          {metrics.length > 0 && (
            <div class="work-report-metrics-grid">
              {metrics.map((m, idx) => (
                <div key={`${m.label}-${idx}`} class={`work-report-metric-tile is-${m.tone ?? 'neutral'}`}>
                  <span class="work-report-metric-label">{m.label}</span>
                  <span class="work-report-metric-value">{m.value}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Section 2: Highlights */}
        <section class="work-report-section" data-testid="work-report-section-highlights">
          <h3 class="work-report-section-title">{t('workReports.sectionHighlights')}</h3>
          {highlights.length > 0 ? (
            <ul class="work-report-bullet-list">
              {highlights.map((item, idx) => <li key={idx}>{item}</li>)}
            </ul>
          ) : (
            <p class="work-report-muted">{t('workReports.sectionEmpty')}</p>
          )}
        </section>

        {/* Section 3: Risks & Decisions */}
        <section
          class={`work-report-section${risks.length > 0 ? ' is-risk-callout' : ''}`}
          data-testid="work-report-section-risks"
        >
          <h3 class="work-report-section-title">{t('workReports.sectionRisks')}</h3>
          {risks.length > 0 ? (
            <ul class="work-report-bullet-list">
              {risks.map((item, idx) => <li key={idx}>{item}</li>)}
            </ul>
          ) : (
            <p class="work-report-muted">{t('workReports.sectionEmpty')}</p>
          )}
        </section>

        {/* Section 4: Next Steps */}
        <section class="work-report-section" data-testid="work-report-section-next-steps">
          <h3 class="work-report-section-title">{t('workReports.sectionNextSteps')}</h3>
          {nextSteps.length > 0 ? (
            <ul class="work-report-bullet-list">
              {nextSteps.map((item, idx) => <li key={idx}>{item}</li>)}
            </ul>
          ) : (
            <p class="work-report-muted">{t('workReports.sectionEmpty')}</p>
          )}
        </section>

        {body.detailsMarkdown?.trim() && (
          <section class="work-report-section">
            <h3 class="work-report-section-title">{t('workReports.sectionDetails')}</h3>
            <pre class="work-report-details-pre">{body.detailsMarkdown}</pre>
          </section>
        )}

        {/* Linked Deliverables */}
        {report.linkedDeliverables.length > 0 && (
          <section class="work-report-section" data-testid="work-report-section-deliverables">
            <h3 class="work-report-section-title">{t('workReports.linkedDeliverables')}</h3>
            <div class="work-report-deliverables-list">
              {report.linkedDeliverables.map((del) => (
                <div key={del.id} class="work-report-deliverable-card">
                  <div class="work-report-deliverable-title">{del.title}</div>
                  <div class="work-report-deliverable-items">
                    {del.items.map((item) => {
                      const isUrl = item.kind === DELIVERABLE_ITEM_KINDS.URL;
                      const isUnsafeUrl = isUrl && !(item.targetUrl && isSafeDeliverableUrl(item.targetUrl));
                      const isLocal = item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_FILE
                        || item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_DIR;
                      const missingServer = isLocal && !item.serverId;
                      const disabled = isUnsafeUrl || missingServer;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          class="work-report-deliverable-chip"
                          data-testid={`work-report-deliverable-item-${item.id}`}
                          disabled={disabled}
                          onClick={() => openWorkReportDeliverableItem(item, del, {
                            onOpenCloudDoc,
                            onOpenLocalDeliverable,
                            onDismissOverlay,
                          })}
                        >
                          <DeliverableItemGlyph item={item} />
                          <span>{item.name}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Tags */}
        {report.tags.length > 0 && (
          <section class="work-report-section">
            <div class="work-report-tags">
              {report.tags.map((tag) => (
                <span key={tag} class="work-report-tag">#{tag}</span>
              ))}
            </div>
          </section>
        )}

        {/* Owner Note Editor (hidden for viewer) */}
        {isOwner ? (
          <section class="work-report-section" data-testid="work-report-note-section">
            <h3 class="work-report-section-title">{t('workReports.personalNote')}</h3>
            <textarea
              class="work-report-textarea"
              data-testid="work-report-note-input"
              rows={3}
              maxLength={WORK_REPORT_LIMITS.MAX_USER_NOTE_CHARS}
              placeholder={t('workReports.notePlaceholder')}
              value={noteDraft}
              onInput={(e) => {
                const next = (e.currentTarget as HTMLTextAreaElement).value;
                noteDirtyRef.current = next !== (report.userNote ?? '');
                setNoteDraft(next);
                setNoteStatus('idle');
              }}
            />
            <div class="work-report-note-actions">
              <button
                type="button"
                class="work-report-btn is-primary"
                data-testid="work-report-note-save"
                disabled={noteSaving || noteDraft === report.userNote}
                onClick={() => { void handleSaveNote(); }}
              >
                {noteSaving ? t('common.saving') : t('workReports.saveNote')}
              </button>
              {noteStatus === 'saved' && (
                <span class="work-report-inline-ok">{t('workReports.noteSaved')}</span>
              )}
              {noteStatus === 'error' && (
                <span class="work-report-inline-err">{t('workReports.noteSaveFailed')}</span>
              )}
            </div>
          </section>
        ) : (
          <section class="work-report-section">
            <p class="work-report-muted" data-testid="work-report-readonly-hint">
              {t('workReports.viewerReadOnlyHint')}
            </p>
          </section>
        )}
      </div>

      {/* Phase 2: Direct Reply Box (owner + valid origin session only) */}
      {isOwner && (
        <footer class="work-report-drawer-footer" data-testid="work-report-reply-footer">
          {hasOriginSession ? (
            <>
              <div class="work-report-reply-label">
                {t('workReports.replyToOrigin', {
                  session: readableSession,
                })}
              </div>
              <div class="work-report-reply-row">
                <textarea
                  class="work-report-textarea work-report-reply-input"
                  data-testid="work-report-reply-input"
                  rows={2}
                  placeholder={t('workReports.replyPlaceholder')}
                  value={replyDraft}
                  disabled={replySending}
                  onInput={(e) => setReplyDraft((e.currentTarget as HTMLTextAreaElement).value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                      e.preventDefault();
                      void handleSendReply();
                    }
                  }}
                />
                <button
                  type="button"
                  class="work-report-btn is-primary work-report-reply-send"
                  data-testid="work-report-reply-send"
                  disabled={replySending || !replyDraft.trim()}
                  onClick={() => { void handleSendReply(); }}
                >
                  {replySending ? t('workReports.replySending') : t('workReports.replySend')}
                </button>
              </div>
              {replyFeedback && (
                <div
                  class={`work-report-reply-feedback is-${replyFeedback.kind}`}
                  data-testid="work-report-reply-feedback"
                >
                  {replyFeedback.text}
                </div>
              )}
            </>
          ) : (
            <p class="work-report-muted">{t('workReports.noOriginSession')}</p>
          )}
        </footer>
      )}
    </>
  );
}

export function WorkReportDetailDrawer({
  open,
  report,
  busy = false,
  onClose,
  onDismissOverlay,
  onUpdate,
  onDelete,
  onReportReplaced,
  onJumpToSession,
  onOpenWorkPlan,
  onOpenCloudDoc,
  onOpenLocalDeliverable,
}: WorkReportDetailDrawerProps) {
  const { t } = useTranslation();
  const isVisible = open && Boolean(report);

  return (
    <div
      class={`work-report-drawer-backdrop${isVisible ? ' is-open' : ''}`}
      data-testid="work-report-detail-drawer"
      aria-hidden={!isVisible}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        class="work-report-drawer-panel"
        role="dialog"
        aria-modal="true"
        aria-label={report?.title || t('workReports.detailTitle')}
      >
        {report && (
          <WorkReportDetailDrawerBody
            key={report.id}
            report={report}
            busy={busy}
            onClose={onClose}
            onDismissOverlay={onDismissOverlay}
            onUpdate={onUpdate}
            onDelete={onDelete}
            onReportReplaced={onReportReplaced}
            onJumpToSession={onJumpToSession}
            onOpenWorkPlan={onOpenWorkPlan}
            onOpenCloudDoc={onOpenCloudDoc}
            onOpenLocalDeliverable={onOpenLocalDeliverable}
          />
        )}
      </aside>
    </div>
  );
}
