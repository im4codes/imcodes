/**
 * Register all built-in pinned panel types.
 * Import this file once at app startup to populate the registry.
 */
import { registerPanelType, getPanelType, hasPinnedPanelServerProvenance } from './PinnedPanelRegistry.js';
import { isIncognitoSession } from '@shared/session-incognito-types.js';
import { ChatView } from './ChatView.js';
import { TerminalView } from './TerminalView.js';
import { FileBrowser } from './file-browser-lazy.js';
import { RepoPage } from '../pages/RepoPage.js';
import { buildRepoCallbackTargetOptions } from '../repo-callback-prefs.js';
import { CronManager } from '../pages/CronManager.js';
import { LocalWebPreviewPanel } from './LocalWebPreviewPanel.js';
import { useTimeline } from '../hooks/useTimeline.js';
import { useMemo } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { UsageFooter } from './UsageFooter.js';
import { extractLatestUsage } from '../usage-data.js';
import { doesTimelineEventMatchSessionInstance } from '../session-state-updates.js';
import { getActiveThinkingTs, getActiveStatusText, getTailSessionStateInfo, hasActiveToolCall } from '../thinking-utils.js';
import { hasActiveTimelineTurn } from '../timeline-running.js';
import { useTerminalRawHold } from '../hooks/useTerminalRawHold.js';
import type { PinnedPanel } from '../app.js';
import type { PanelRenderContext } from './PinnedPanelRegistry.js';
import { SharedContextManagementPanel } from './SharedContextManagementPanel.js';
import { ContextDiagnosticsPanel } from './ContextDiagnosticsPanel.js';
import { resolveEffectiveSessionModel } from '@shared/session-model.js';
import { resolveSubSessionRuntimeType } from '../runtime-type.js';
import { resolveAuthoritativeTimelineSignals, resolveTimelineBackedSessionState } from '../session-live-status.js';
import { FS_SESSION_ROOT_PATH } from '../../../src/shared/transport/fs.js';
import { focusComposerElement } from '../util/composer-focus.js';

export const LOCAL_WEB_PREVIEW_PANEL_TYPE = 'localwebpreview';
export const SHARED_CONTEXT_MANAGEMENT_PANEL_TYPE = 'sharedcontext-management';
export const SHARED_CONTEXT_DIAGNOSTICS_PANEL_TYPE = 'sharedcontext-diagnostics';

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function canUseCapturedPanelProps(panel: PinnedPanel, ctx: PanelRenderContext): boolean {
  if (ctx.sessionsLoading) return false;
  return hasPinnedPanelServerProvenance(panel, ctx.serverId);
}

function resolveFollowCurrentProjectScope(panel: PinnedPanel, ctx: PanelRenderContext): {
  loading: boolean;
  isTabShare: boolean;
  projectDir: string | undefined;
  activeSession: string | undefined;
} {
  const isTabShare = ctx.shareTargetKind ? ctx.shareTargetKind !== 'server' : Boolean(ctx.sharedAccessRole);
  if (!isTabShare && ctx.sessionsLoading && !nonEmptyString(ctx.activeProjectDir)) {
    return { loading: true, isTabShare, projectDir: undefined, activeSession: undefined };
  }
  const allowCaptured = canUseCapturedPanelProps(panel, ctx);
  const liveActiveSession = nonEmptyString(ctx.activeSession);
  const liveSessionInfo = liveActiveSession
    ? ctx.sessions?.find((s) => s.name === liveActiveSession)
    : undefined;
  const projectDir = isTabShare
    ? FS_SESSION_ROOT_PATH
    : nonEmptyString(ctx.activeProjectDir)
      ?? nonEmptyString(liveSessionInfo?.projectDir)
      ?? (allowCaptured ? nonEmptyString(panel.props?.projectDir) : undefined);
  const activeSession = liveActiveSession
    ?? (allowCaptured ? nonEmptyString(panel.props?.sessionName) : undefined);
  return { loading: false, isTabShare, projectDir, activeSession };
}

// ── Sub-session panel ────────────────────────────────────────────────────

// SubSessionContent — compact pinned session view.
// Intentionally includes: content (chat/terminal), model label, plan/quota badges, thinking indicator.
// Intentionally excludes: full input composer, shortcut row, cost display, session menus.
// For full session chrome, see SubSessionWindow.tsx and SessionPane.tsx.
function SubSessionContent({ panel, ctx }: { panel: PinnedPanel; ctx: PanelRenderContext }) {
  const sessionName = panel.props?.sessionName as string;
  const pinnedViewMode = panel.props?.viewMode as 'terminal' | 'chat' | undefined;
  const { t } = useTranslation();
  const liveSub = ctx.subSessions.find(s => s.sessionName === sessionName);
  const { events, refreshing, historyStatus, forceRefresh } = useTimeline(sessionName, ctx.ws, ctx.serverId, {
    ...(ctx.externalRelayOrigin !== undefined ? { externalRelayOrigin: ctx.externalRelayOrigin } : {}),
    isActiveSession: ctx.activeSession === sessionName,
    // Pinned panel is always visible to the user while mounted; participate
    // in resume broadcast so it catches up even when not the active session.
    isVisible: true,
    subscriptionMode: 'full',
    bootstrapWhenVisible: true,
    incognito: liveSub?.incognito,
    ...(liveSub?.state !== undefined ? { authoritativeSessionState: liveSub.state } : {}),
    ...(liveSub?.authoritativeIdleAt !== undefined ? { authoritativeIdleAt: liveSub.authoritativeIdleAt } : {}),
    ...(liveSub?.sessionInstanceId !== undefined ? { sessionInstanceId: liveSub.sessionInstanceId } : {}),
    ...(liveSub?.runtimeEpoch !== undefined ? { runtimeEpoch: liveSub.runtimeEpoch } : {}),
  });

  // A pinned shell/script panel exists precisely to observe live output, but it
  // issues no terminal subscription of its own. Hold the raw PTY stream for the
  // panel's lifetime (focus-independent) so it keeps updating. Must run before
  // the `!liveSub` early return below to keep hook order stable.
  const isShell = liveSub?.type === 'shell' || liveSub?.type === 'script';
  const isTransport = liveSub ? resolveSubSessionRuntimeType(liveSub) === 'transport' : false;
  useTerminalRawHold(ctx.ws, ctx.connected, isShell && !isTransport, sessionName);

  // Derive usage/thinking state from timeline events (same as SubSessionWindow)
  const matchingUsageEvents = useMemo(
    () => events.filter((e) => e.type === 'usage.update' && doesTimelineEventMatchSessionInstance(e, liveSub)),
    [events, liveSub],
  );
  const lastUsage = useMemo(() => extractLatestUsage(matchingUsageEvents), [matchingUsageEvents]);
  const rawActiveThinkingTs = useMemo(() => getActiveThinkingTs(events), [events]);
  const rawStatusText = useMemo(() => getActiveStatusText(events), [events]);
  const rawActiveToolCall = useMemo(() => hasActiveToolCall(events), [events]);
  const rawActiveTimelineTurn = useMemo(() => hasActiveTimelineTurn(events), [events]);
  const timelineSessionStateInfo = useMemo(() => getTailSessionStateInfo(events), [events]);
  const timelineLastEventTs = events.length > 0 ? (events[events.length - 1]?.ts ?? null) : null;
  const {
    activeThinkingTs,
    activeToolCall,
    activeTimelineTurn,
    statusText,
  } = useMemo(() => resolveAuthoritativeTimelineSignals({
    sessionState: liveSub?.state,
    authoritativeIdleAt: liveSub?.authoritativeIdleAt,
    timelineLastEventTs,
    activeThinkingTs: rawActiveThinkingTs,
    activeToolCall: rawActiveToolCall,
    activeTimelineTurn: rawActiveTimelineTurn,
    statusText: rawStatusText,
  }), [liveSub?.authoritativeIdleAt, liveSub?.state, rawActiveThinkingTs, rawActiveTimelineTurn, rawActiveToolCall, rawStatusText, timelineLastEventTs]);
  const timelineSessionState = timelineSessionStateInfo.state;
  const liveSessionState = useMemo(
    () => resolveTimelineBackedSessionState({
      timelineState: timelineSessionState,
      sessionState: liveSub?.state,
      activeThinking: !!activeThinkingTs,
      activeToolCall,
      activeTransportTurn: activeTimelineTurn,
      authoritativeIdleAt: liveSub?.authoritativeIdleAt,
      timelineStateTs: timelineSessionStateInfo.ts,
      timelineLastEventTs,
    }),
    [activeThinkingTs, activeTimelineTurn, activeToolCall, liveSub?.authoritativeIdleAt, liveSub?.state, timelineLastEventTs, timelineSessionState, timelineSessionStateInfo.ts],
  );

  if (!liveSub) {
    return <div class="sidebar-pinned-unavailable">{t('sidebar.session_unavailable')}</div>;
  }

  const mode = isTransport ? 'chat' : (pinnedViewMode ?? (isShell ? 'terminal' : 'chat'));
  const modelDisplay = resolveEffectiveSessionModel(liveSub);
  const compactQuotaText = liveSub.type === 'codex' || liveSub.type === 'codex-sdk'
    ? ''
    : [liveSub.quotaLabel, liveSub.quotaUsageLabel].filter(Boolean).join(' · ');

  return (
    <>
      {mode === 'terminal' ? (
        <TerminalView
          sessionName={sessionName}
          ws={ctx.ws}
          connected={ctx.connected}
          autoFocus={false}
          mobileInput={isShell}
          desktopPasteShortcut={isShell}
          onDiff={ctx.onDiff ? (apply) => ctx.onDiff!(sessionName, apply) : undefined}
          onHistory={ctx.onHistory ? (apply) => ctx.onHistory!(sessionName, apply) : undefined}
        />
      ) : (
        <ChatView
          events={events}
          loading={false}
          refreshing={refreshing}
          historyStatus={historyStatus}
          sessionId={sessionName}
          incognito={isIncognitoSession(liveSub)}
          sessionState={liveSessionState ?? undefined}
          onForceSync={forceRefresh}
          ws={ctx.ws}
          workdir={liveSub.cwd ?? null}
          serverId={ctx.serverId}
          {...(ctx.externalRelayOrigin !== undefined ? { externalRelayOrigin: ctx.externalRelayOrigin } : {})}
          onPreviewFile={ctx.onPreviewFile}
          onRevealDirectory={ctx.onRevealDirectory}
          onOpenLocalWebPreview={ctx.onOpenLocalWebPreview}
          onCloudDocClick={ctx.onCloudDocClick}
          onRemoteDesktopClick={ctx.onRemoteDesktopClick}
          onCollabJump={ctx.onCollabJump}
          onQuote={ctx.onQuote}
          agentType={liveSub.type}
          messagePinsEnabled={false}
          onAskAnswer={ctx.onAskAnswer ? (toolUseId, answer, eventId) => ctx.onAskAnswer!(sessionName, toolUseId, answer, eventId) : undefined}
        />
      )}
      {(lastUsage || activeThinkingTs || activeToolCall || activeTimelineTurn || statusText || liveSessionState === 'running' || liveSessionState === 'idle' || liveSub.planLabel || liveSub.quotaLabel || liveSub.quotaUsageLabel || liveSub.quotaMeta) && (
        <UsageFooter
          usage={lastUsage ?? { inputTokens: 0, cacheTokens: 0, contextWindow: 0 }}
          sessionName={sessionName}
          serverId={ctx.serverId}
          {...(ctx.externalRelayOrigin !== undefined ? { externalRelayOrigin: ctx.externalRelayOrigin } : {})}
          sessionState={liveSessionState}
          agentType={liveSub.type}
          wsClient={ctx.ws}
          connected={ctx.connected}
          modelOverride={modelDisplay ?? undefined}
          planLabel={liveSub.planLabel}
          quotaLabel={liveSub.quotaLabel}
          quotaUsageLabel={(liveSub.type === 'codex' || liveSub.type === 'codex-sdk') ? undefined : liveSub.quotaUsageLabel}
          quotaMeta={liveSub.quotaMeta}
          showCost={false}
          activeThinkingTs={activeThinkingTs}
          statusText={statusText}
          activeToolCall={activeToolCall}
          activeTimelineTurn={activeTimelineTurn}
          visible={true}
          {...(liveSub.sessionInstanceId !== undefined ? { sessionInstanceId: liveSub.sessionInstanceId } : {})}
          {...(liveSub.runtimeEpoch !== undefined ? { runtimeEpoch: liveSub.runtimeEpoch } : {})}
        />
      )}
      {(compactQuotaText || liveSub.planLabel) && (
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', padding: '2px 8px', flexShrink: 0 }}>
          {compactQuotaText && (
            <span class="session-usage-quota-inline">{compactQuotaText}</span>
          )}
          {liveSub.planLabel && (
            <span class="session-usage-quota-inline" style={{ color: 'var(--light-info, #93c5fd)' }}>{liveSub.planLabel}</span>
          )}
        </div>
      )}
    </>
  );
}

registerPanelType('subsession', {
  title: (panel, ctx) => {
    const sessionName = (panel.props?.sessionName as string) ?? '';
    const liveSub = ctx?.subSessions.find(s => s.sessionName === sessionName);
    const label = liveSub?.label ?? (panel.props?.label as string) ?? sessionName.replace(/^deck_sub_/, '');
    const agentType = liveSub?.type;
    return agentType ? `${label} · ${agentType}` : label;
  },
  render: (panel, ctx) => {
    if (!hasPinnedPanelServerProvenance(panel, ctx.serverId)) {
      return <div class="sidebar-pinned-unavailable">No server selected</div>;
    }
    return <SubSessionContent panel={panel} ctx={ctx} />;
  },
});

// ── File browser panel ───────────────────────────────────────────────────

registerPanelType('filebrowser', {
  title: () => '📁 Files',
  render: (panel, ctx) => {
    // Follow active tab's project dir; fall back to captured dir only when hydration has settled for the same server.
    const scope = resolveFollowCurrentProjectScope(panel, ctx);
    if (scope.loading) return <div class="sidebar-pinned-unavailable">{ctx.t('common.loading')}</div>;
    const { isTabShare, projectDir, activeSession } = scope;
    if (!ctx.ws || !projectDir) return <div class="sidebar-pinned-unavailable">No project dir</div>;
    return (
      <FileBrowser
        key={`${ctx.serverId}:${projectDir}`}
        ws={ctx.ws}
        serverId={ctx.serverId}
        sessionName={activeSession}
        scopeToSessionRoot={isTabShare}
        readOnly={ctx.sharedAccessRole === 'viewer'}
        canShare={ctx.canManageFileShares ?? !ctx.shareTargetKind}
        mode="file-multi"
        layout="panel"
        initialPath={projectDir}
        changesRootPath={projectDir}
        hideFooter={false}
        onPreviewStateChange={ctx.onPreviewStateChange}
        onPreviewFile={ctx.onPreviewFile ? (request) => ctx.onPreviewFile?.({ ...request, rootPath: projectDir }) : undefined}
        onOpenNodeGroups={ctx.onOpenNodeGroups}
        onConfirm={(paths) => {
          const inputEl = activeSession
            ? (ctx.getInputElement ? ctx.getInputElement(activeSession) : (ctx.inputRefsMap?.current?.get(activeSession) ?? null))
            : null;
          if (inputEl) {
            const rel = projectDir
              ? paths.map((p) => '@' + (p.startsWith(projectDir + '/') ? p.slice(projectDir.length + 1) : p) + ' ')
              : paths.map((p) => '@' + p + ' ');
            inputEl.textContent = (inputEl.textContent || '') + rel.join('');
            inputEl.dispatchEvent(new Event('input', { bubbles: true }));
            focusComposerElement(inputEl, { moveCursorToEnd: true });
          }
        }}
      />
    );
  },
});

// ── Legacy 'repo' type — alias for filebrowser ───────────────────────────

registerPanelType('repo', {
  title: () => '📁 Files',
  render: (panel, ctx) => {
    const reg = getPanelType('filebrowser');
    return reg ? reg.render(panel, ctx) : null;
  },
});

// ── Repository page panel ────────────────────────────────────────────────

registerPanelType('repopage', {
  title: () => 'Repository',
  render: (panel, ctx) => {
    // Follow active tab's project dir — keep mounted during WS reconnect to preserve state
    const scope = resolveFollowCurrentProjectScope(panel, ctx);
    if (scope.loading) return <div class="sidebar-pinned-unavailable">{ctx.t('common.loading')}</div>;
    const { isTabShare, projectDir, activeSession } = scope;
    if (!ctx.ws || !projectDir) return <div class="sidebar-pinned-unavailable">No project dir</div>;
    return (
      <RepoPage
        key={`${ctx.serverId}:${projectDir}`}
        ws={ctx.ws}
        sessionId={activeSession}
        projectDir={projectDir}
        serverId={ctx.serverId}
        callbackTargets={buildRepoCallbackTargetOptions(projectDir, ctx.sessions, ctx.subSessions)}
        scopeToSessionRoot={isTabShare}
        readOnly={ctx.sharedAccessRole === 'viewer'}
        onBack={() => {}}
        onCiEvent={ctx.onCiEvent ?? (() => {})}
      />
    );
  },
});

// ── Cron manager panel ──────────────────────────────────────────────────

registerPanelType('cronmanager', {
  title: () => 'Scheduled Tasks',
  render: (panel, ctx) => {
    if (ctx.sessionsLoading) return <div class="sidebar-pinned-unavailable">{ctx.t('common.loading')}</div>;
    // Derive project from active session or subsession, fall back to pinned prop only when server provenance matches.
    const allowCaptured = canUseCapturedPanelProps(panel, ctx);
    const activeSub = ctx.subSessions?.find((s) => s.sessionName === ctx.activeSession);
    const activeMain = ctx.sessions?.find((s) => s.name === ctx.activeSession);
    const parentMain = activeSub ? ctx.sessions?.find((s) => s.name === activeSub.parentSession) : null;
    const projectName = nonEmptyString(activeMain?.project)
      ?? nonEmptyString(parentMain?.project)
      ?? nonEmptyString(ctx.sessions?.[0]?.project)
      ?? (allowCaptured ? nonEmptyString(panel.props?.projectName) : undefined);
    if (!projectName) return <div class="sidebar-pinned-unavailable">No project</div>;
    const subSessionsSlim = ctx.subSessions.map(s => ({
      sessionName: s.sessionName, type: s.type, label: s.label, state: s.state, parentSession: s.parentSession,
    }));
    return (
      <CronManager
        key={`${ctx.serverId}:${projectName}`}
        ws={ctx.ws}
        serverId={ctx.serverId}
        {...(ctx.externalRelayOrigin !== undefined ? { externalRelayOrigin: ctx.externalRelayOrigin } : {})}
        projectName={projectName}
        sessions={(ctx.sessions ?? []) as any}
        subSessions={subSessionsSlim}
        activeSession={ctx.activeSession}
        sharedSessionName={ctx.shareTargetKind === 'server'
          ? undefined
          : ctx.sharedSessionName ?? (ctx.sharedAccessRole ? ctx.activeSession ?? undefined : undefined)}
        sharedScope={Boolean(ctx.sharedAccessRole)}
        readOnly={ctx.sharedAccessRole === 'viewer'}
        portalSubPanels
        onBack={() => {}}
        onNavigateSession={(sessionName, quote) => {
          window.dispatchEvent(new CustomEvent('deck:navigate', {
            detail: { session: sessionName, quote, preferWorkspaceAggregate: true },
          }));
        }}
        onViewDiscussion={(fileId) => {
          window.dispatchEvent(new CustomEvent('deck:view-discussion', { detail: { fileId } }));
        }}
        servers={ctx.servers}
      />
    );
  },
});

// ── Local web preview panel ──────────────────────────────────────────────

registerPanelType(LOCAL_WEB_PREVIEW_PANEL_TYPE, {
  title: (panel, ctx) => {
    const port = panel.props?.port as string | number | undefined;
    const path = (panel.props?.path as string | undefined)?.trim() || '/';
    const suffix = path && path !== '/' ? `${port ? `:${port}` : ''}${path}` : (port ? `:${port}` : '');
    const label = ctx?.t('localWebPreview.title') ?? 'Local Web Preview';
    return `🌐 ${label}${suffix}`;
  },
  render: (panel, ctx) => {
    if (!hasPinnedPanelServerProvenance(panel, ctx.serverId)) {
      return <div class="sidebar-pinned-unavailable">No server selected</div>;
    }
    const ownerServerId = nonEmptyString(panel.props?.serverId) ?? ctx.serverId;
    const targetServerId = nonEmptyString(panel.props?.targetServerId) ?? ownerServerId;
    return (
      <LocalWebPreviewPanel
        serverId={ownerServerId}
        launchServerId={targetServerId}
        servers={ctx.servers}
        deployTargetServers={ctx.deployTargetServers}
        port={panel.props?.port as string | number | undefined}
        path={panel.props?.path as string | undefined}
        onDraftChange={({ serverId: nextTargetSrv, port, path }) => {
          // Preserve `panel.props.serverId` as the sidebar owner/visibility provenance
          // so opening a cross-server bookmark never unmounts this pinned panel.
          ctx.updatePanelProps?.(panel.id, {
            ...panel.props,
            serverId: ownerServerId,
            targetServerId: nextTargetSrv || targetServerId,
            port,
            path,
          });
        }}
      />
    );
  },
});

registerPanelType(SHARED_CONTEXT_MANAGEMENT_PANEL_TYPE, {
  title: (_panel, ctx) => ctx?.t('sharedContext.management.title') ?? 'Memory',
  render: (panel, ctx) => {
    if (!hasPinnedPanelServerProvenance(panel, ctx.serverId)) {
      return <div class="sidebar-pinned-unavailable">No server selected</div>;
    }
    return (
      <SharedContextManagementPanel
        enterpriseId={typeof panel.props?.enterpriseId === 'string' ? panel.props.enterpriseId : undefined}
        serverId={ctx.serverId}
        ws={ctx.ws}
        onEnterpriseChange={(enterpriseId) => ctx.updatePanelProps?.(panel.id, { ...panel.props, enterpriseId })}
        activeProjectDir={ctx.activeProjectDir ?? null}
        memoryProjectCandidates={(ctx.sessions ?? [])
          .filter((session) => Boolean(session.projectDir))
          .map((session) => ({
            projectDir: session.projectDir,
            canonicalRepoId: session.contextNamespace?.projectId,
            displayName: session.label || session.project || session.name,
            sessionName: session.name,
            source: session.name === ctx.activeSession ? 'active_session' as const : 'recent_session' as const,
          }))}
      />
    );
  },
});

registerPanelType(SHARED_CONTEXT_DIAGNOSTICS_PANEL_TYPE, {
  title: (_panel, ctx) => ctx?.t('sharedContext.diagnostics.title') ?? 'Context Diagnostics',
  render: (panel, ctx) => {
    if (!hasPinnedPanelServerProvenance(panel, ctx.serverId)) {
      return <div class="sidebar-pinned-unavailable">No server selected</div>;
    }
    return (
      <ContextDiagnosticsPanel
        enterpriseId={typeof panel.props?.enterpriseId === 'string' ? panel.props.enterpriseId : undefined}
        canonicalRepoId={typeof panel.props?.canonicalRepoId === 'string' ? panel.props.canonicalRepoId : undefined}
        workspaceId={typeof panel.props?.workspaceId === 'string' ? panel.props.workspaceId : undefined}
        enrollmentId={typeof panel.props?.enrollmentId === 'string' ? panel.props.enrollmentId : undefined}
        language={typeof panel.props?.language === 'string' ? panel.props.language : undefined}
        filePath={typeof panel.props?.filePath === 'string' ? panel.props.filePath : undefined}
        persistedSnapshot={panel.props?.persistedSnapshot as Parameters<typeof ContextDiagnosticsPanel>[0]['persistedSnapshot']}
        onStateChange={(next) => ctx.updatePanelProps?.(panel.id, { ...panel.props, ...next })}
      />
    );
  },
});
