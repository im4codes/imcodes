/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render } from '@testing-library/preact';
import { h } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildCollabInboundMessageText } from '../../../shared/cross-server-collab.js';
import type { TimelineEvent } from '../../src/ws-client.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: unknown) => {
      const opts = (typeof options === 'object' && options !== null ? options : undefined) as
        | Record<string, unknown>
        | undefined;
      if (opts?.target) return `${key}:${String(opts.target)}`;
      if (opts?.server) return `${key}:${String(opts.server)}`;
      return key;
    },
    i18n: { resolvedLanguage: 'en', language: 'en' },
  }),
}));

import { ChatView, __ChatEventForTests } from '../../src/components/ChatView.js';
import { dispatchCollabJump } from '../../src/util/collab-jump.js';

function makeCollabEvent(overrides: Partial<{
  eventId: string;
  sessionId: string;
  fromServerId: string;
  fromServerName: string;
  fromSession: string;
  fromProject: string;
  messageId: string;
  correlationId: string;
  body: string;
  textOverride: string;
}> = {}): TimelineEvent {
  const text = overrides.textOverride ?? buildCollabInboundMessageText({
    messageId: overrides.messageId ?? 'msg_collab_1',
    correlationId: overrides.correlationId ?? 'corr\t123\tid',
    replyToMessageId: null,
    fromServerId: overrides.fromServerId ?? 'srv_win_8435',
    fromServerName: overrides.fromServerName ?? '临平移动机房 (win)',
    fromSession: overrides.fromSession ?? 'deck_cd_brain',
    fromProject: overrides.fromProject ?? 'codedeck',
    toServerId: 'srv_linux_211',
    toSession: overrides.sessionId ?? 'deck_codedeck_brain',
    toProject: 'codedeck',
    body: overrides.body ?? '**Sync summary**\n\n- Verified build\n- Check [RemoteDesktop: WinHost | id=node_win_1]',
    createdAt: 1,
    expiresAt: 2,
  });
  return {
    eventId: overrides.eventId ?? 'evt-collab-1',
    sessionId: overrides.sessionId ?? 'deck_codedeck_brain',
    ts: 1700000000000,
    epoch: 1,
    seq: 1,
    source: 'daemon',
    confidence: 'high',
    type: 'user.message',
    payload: { text },
  };
}

describe('CollabMessageCard via ChatView', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders cross-machine envelope via ChatView as a formatted card with Markdown, collapsed protocol details, copy-ignore chrome, and clickable jump + preserved RemoteDesktop citation', () => {
    const onCollabJump = vi.fn();
    const onRemoteDesktopClick = vi.fn();
    const event = makeCollabEvent();

    const view = render(
      <ChatView
        visible
        events={[event]}
        loading={false}
        sessionId="deck_codedeck_brain"
        serverId="srv_linux_211"
        onCollabJump={onCollabJump}
        onRemoteDesktopClick={onRemoteDesktopClick}
      />,
    );

    const wrapper = view.container.querySelector('.chat-event.chat-user.chat-user-collab.chat-user-origin-agent');
    expect(wrapper).toBeTruthy();
    const card = wrapper?.querySelector('.chat-collab-card');
    expect(card).toBeTruthy();

    // Header badge & jump pill ignore copy and display readable peer identity without raw protocol header text
    const header = card?.querySelector('.chat-collab-card-header');
    expect(header?.getAttribute('data-copy-ignore')).toBe('true');
    expect(view.queryByText(/\[From machine:/u)).toBeNull();
    expect(view.queryByText(/Reply via collab_send/u)).toBeNull();
    expect(view.queryByText('msg_collab_1')).toBeNull();

    const jumpBtn = card?.querySelector('.chat-collab-card-jump') as HTMLButtonElement | null;
    expect(jumpBtn).toBeTruthy();
    expect(jumpBtn?.disabled).toBe(false);
    expect(jumpBtn?.textContent).toBe('临平移动机房 (win) · codedeck');
    expect(jumpBtn?.textContent).not.toContain('deck_cd_brain');

    fireEvent.click(jumpBtn!);
    expect(onCollabJump).toHaveBeenCalledTimes(1);
    expect(onCollabJump).toHaveBeenCalledWith({
      serverId: 'srv_win_8435',
      serverName: '临平移动机房 (win)',
      sessionName: 'deck_cd_brain',
      project: 'codedeck',
    });

    // Body renders Markdown and preserves [RemoteDesktop: ...] behavior untouched
    const bodyEl = card?.querySelector('.chat-collab-card-body');
    expect(bodyEl?.getAttribute('data-copy-ignore')).toBeNull();
    expect(bodyEl?.querySelector('strong')?.textContent).toBe('Sync summary');
    const rdChip = bodyEl?.querySelector('[data-testid="chat-remote-desktop-link"]') as HTMLButtonElement | null;
    expect(rdChip).toBeTruthy();
    fireEvent.click(rdChip!);
    expect(onRemoteDesktopClick).toHaveBeenCalledWith('node_win_1');
    expect(onCollabJump).toHaveBeenCalledTimes(1);

    // Footer toggle has data-copy-ignore and expands exact metadata + raw envelope
    const footer = card?.querySelector('.chat-collab-card-footer');
    expect(footer?.getAttribute('data-copy-ignore')).toBe('true');
    const toggleBtn = card?.querySelector('.chat-collab-card-toggle') as HTMLButtonElement;
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    const detailsEl = card?.querySelector('.chat-collab-card-details');
    expect(detailsEl?.getAttribute('data-copy-ignore')).toBe('true');
    expect(detailsEl?.textContent).toContain('srv_win_8435');
    expect(detailsEl?.textContent).toContain('msg_collab_1');
    expect(detailsEl?.textContent).toContain('corr\t123\tid');
    expect(detailsEl?.querySelector('.chat-collab-card-raw')?.textContent).toContain('[From machine: 临平移动机房 (win) (srv_win_8435)');

    fireEvent.click(toggleBtn);
    expect(card?.querySelector('.chat-collab-card-details')).toBeNull();
  });

  it('folds long multi-line cross-machine bodies with expand/collapse toggle', () => {
    const longBody = Array.from({ length: 14 }, (_, idx) => `- Bullet line ${idx + 1}`).join('\n');
    const event = makeCollabEvent({ body: longBody });
    const view = render(h(__ChatEventForTests as never, { event, onCollabJump: vi.fn() } as never));

    const foldBtn = view.container.querySelector('.chat-collab-card-footer .chat-user-message-fold-toggle') as HTMLButtonElement | null;
    expect(foldBtn).toBeTruthy();
    expect(foldBtn?.textContent).toBe('chat.user_message_expand');
    expect(view.container.querySelector('.chat-collab-card-body-wrap.is-folded')).toBeTruthy();

    fireEvent.click(foldBtn!);
    expect(foldBtn?.textContent).toBe('chat.user_message_collapse');
    expect(view.container.querySelector('.chat-collab-card-body-wrap.is-folded')).toBeNull();
  });

  it('disables jump safely in preview mode or when onCollabJump is omitted', () => {
    const event = makeCollabEvent();
    const view = render(
      <ChatView
        visible
        preview
        events={[event]}
        loading={false}
        sessionId="deck_codedeck_brain"
        serverId="srv_linux_211"
        onCollabJump={vi.fn()}
      />,
    );

    const jumpBtn = view.container.querySelector('.chat-collab-card-jump') as HTMLButtonElement | null;
    expect(jumpBtn).toBeTruthy();
    expect(jumpBtn?.disabled).toBe(true);
    expect(jumpBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(() => fireEvent.click(jumpBtn!)).not.toThrow();
  });

  it('does not render truncated, unquoted, or mismatched-server collab headers as clickable cards', () => {
    const truncated = makeCollabEvent({
      eventId: 'evt-trunc',
      textOverride: '[From machine: Host A (srv_a) · session: deck_a_brain · project: proj | messageId=m1 correlationId=c1]\nReply via collab_send(targetServer="srv_a"\n\nTruncated payload',
    });
    const mismatched = makeCollabEvent({
      eventId: 'evt-mismatch',
      textOverride: '[From machine: Host A (srv_a) · session: deck_a_brain · project: proj | messageId=m1 correlationId=c1]\nReply via collab_send(targetServer="srv_evil", targetSession="deck_a_brain", correlationId="c1", replyToMessageId="m1", message=...)\n\nMismatched server',
    });
    const unquoted = makeCollabEvent({
      eventId: 'evt-unquoted',
      textOverride: '[From machine: Host A (srv_a) · session: deck_a_brain · project: proj | messageId=m1 correlationId=c1]\nReply via collab_send(targetServer=srv_a, targetSession="deck_a_brain", correlationId="c1", replyToMessageId="m1", message=...)\n\nUnquoted payload',
    });

    const view = render(
      <ChatView
        visible
        events={[truncated, mismatched, unquoted]}
        loading={false}
        sessionId="deck_codedeck_brain"
        serverId="srv_linux_211"
        onCollabJump={vi.fn()}
      />,
    );

    expect(view.container.querySelector('.chat-collab-card')).toBeNull();
    expect(view.container.querySelector('.chat-collab-card-jump')).toBeNull();
    expect(view.container.textContent).toContain('Truncated payload');
    expect(view.container.textContent).toContain('Mismatched server');
    expect(view.container.textContent).toContain('Unquoted payload');
  });

  it('preserves full project name with delimiter substrings and falls back from invalid deck_bad to replyTargetSession on jump', () => {
    const onCollabJump = vi.fn();
    const raw = buildCollabInboundMessageText({
      messageId: 'msg_sep_ui',
      correlationId: 'sync | messageId=42',
      replyToMessageId: null,
      replyToSession: 'deck_cd_brain',
      fromServerId: 'srv_win_8435',
      fromServerName: '临平移动机房 (win)',
      fromSession: 'deck_bad',
      fromProject: 'Ops · project: 华东',
      toServerId: 'srv_linux_211',
      toSession: 'deck_codedeck_brain',
      toProject: 'codedeck',
      body: 'Cross-machine delimiter test',
      createdAt: 1,
      expiresAt: 2,
    });
    const view = render(
      <ChatView
        visible
        events={[makeCollabEvent({ eventId: 'evt-sep-ui', textOverride: raw })]}
        loading={false}
        sessionId="deck_codedeck_brain"
        serverId="srv_linux_211"
        onCollabJump={onCollabJump}
      />,
    );

    const jumpBtn = view.container.querySelector('.chat-collab-card-jump') as HTMLButtonElement | null;
    expect(jumpBtn).toBeTruthy();
    expect(jumpBtn?.textContent).toBe('临平移动机房 (win) · Ops · project: 华东');
    expect(jumpBtn?.textContent).not.toContain('deck_cd_brain');
    fireEvent.click(jumpBtn!);
    expect(onCollabJump).toHaveBeenCalledWith({
      serverId: 'srv_win_8435',
      serverName: '临平移动机房 (win)',
      sessionName: 'deck_cd_brain',
      project: 'Ops · project: 华东',
    });
  });

  it('decodes Unicode-escaped Chinese session slugs and hides raw deck_* IDs in header while preserving exact jump target', () => {
    const onCollabJump = vi.fn();
    const chineseSession = 'deck_u8463_u4e8b_u957f_u529e_u516c_u5ba4_brain';
    const event = makeCollabEvent({
      eventId: 'evt-zh-slug',
      fromServerName: 'k1-srv',
      fromSession: chineseSession,
      fromProject: 'u8463_u4e8b_u957f_u529e_u516c_u5ba4',
    });
    const view = render(
      <ChatView
        visible
        events={[event]}
        loading={false}
        sessionId="deck_codedeck_brain"
        serverId="srv_linux_211"
        onCollabJump={onCollabJump}
      />,
    );

    const jumpBtn = view.container.querySelector('.chat-collab-card-jump') as HTMLButtonElement | null;
    expect(jumpBtn?.textContent).toBe('k1-srv · 董事长办公室');
    expect(jumpBtn?.textContent).not.toContain('deck_u8463');
    expect(jumpBtn?.getAttribute('title')).not.toContain('deck_u8463');

    fireEvent.click(jumpBtn!);
    expect(onCollabJump).toHaveBeenCalledWith({
      serverId: 'srv_win_8435',
      serverName: 'k1-srv',
      sessionName: chineseSession,
      project: 'u8463_u4e8b_u957f_u529e_u516c_u5ba4',
    });
  });

  it('dispatches known remote server navigation, rejects invalid session names, and handles missing servers gracefully', () => {
    const navigateToTargetServerAndSession = vi.fn();
    const notifyUnavailable = vi.fn();

    expect(dispatchCollabJump(
      { serverId: 'srv_win_8435', serverName: '临平移动机房 (win)', sessionName: 'deck_cd_brain', project: 'codedeck' },
      { servers: [{ id: 'srv_win_8435' }, { id: 'srv_linux_211' }], navigateToTargetServerAndSession, notifyUnavailable },
    )).toBe(true);
    expect(navigateToTargetServerAndSession).toHaveBeenCalledWith('srv_win_8435', 'deck_cd_brain');
    expect(notifyUnavailable).not.toHaveBeenCalled();

    navigateToTargetServerAndSession.mockClear();
    expect(dispatchCollabJump(
      { serverId: 'srv_win_8435', serverName: '临平移动机房 (win)', sessionName: 'deck_bad', project: 'codedeck' },
      { servers: [{ id: 'srv_win_8435' }], navigateToTargetServerAndSession, notifyUnavailable },
    )).toBe(true);
    expect(navigateToTargetServerAndSession).toHaveBeenCalledWith('srv_win_8435', null);

    expect(dispatchCollabJump(
      { serverId: 'srv_missing', serverName: 'Offline Box', sessionName: 'deck_cd_brain', project: 'codedeck' },
      { servers: [{ id: 'srv_linux_211' }], navigateToTargetServerAndSession, notifyUnavailable },
    )).toBe(false);
    expect(notifyUnavailable).toHaveBeenCalledWith('Offline Box');
  });

  it('prefers switching aggregate tab inside Aggregate Workspace and falls back cleanly for misses, invalid names, sub-sessions, and single-server mode', () => {
    const navigateToTargetServerAndSession = vi.fn();
    const notifyUnavailable = vi.fn();
    const trySelectAggregateTab = vi.fn((sid: string, session: string) => sid === 'srv_k1' && session === 'deck_cd_brain');

    // 1. In Aggregate Workspace, pinned main session switches tab directly without calling server navigation
    expect(dispatchCollabJump(
      { serverId: 'srv_k1', serverName: 'k1-srv', sessionName: 'deck_cd_brain', project: 'cd' },
      {
        servers: [{ id: 'srv_k1' }, { id: 'srv_mini' }],
        isAggregateViewActive: true,
        trySelectAggregateTab,
        navigateToTargetServerAndSession,
        notifyUnavailable,
      },
    )).toBe(true);
    expect(trySelectAggregateTab).toHaveBeenCalledWith('srv_k1', 'deck_cd_brain');
    expect(navigateToTargetServerAndSession).not.toHaveBeenCalled();
    expect(notifyUnavailable).not.toHaveBeenCalled();

    // 2. In Aggregate Workspace, unpinned main session falls back to single-server navigation (no preferWorkspaceAggregate)
    trySelectAggregateTab.mockClear();
    navigateToTargetServerAndSession.mockClear();
    expect(dispatchCollabJump(
      { serverId: 'srv_mini', serverName: 'mini', sessionName: 'deck_other_brain', project: 'other' },
      {
        servers: [{ id: 'srv_k1' }, { id: 'srv_mini' }],
        isAggregateViewActive: true,
        trySelectAggregateTab,
        navigateToTargetServerAndSession,
        notifyUnavailable,
      },
    )).toBe(true);
    expect(trySelectAggregateTab).toHaveBeenCalledWith('srv_mini', 'deck_other_brain');
    expect(navigateToTargetServerAndSession).toHaveBeenCalledWith('srv_mini', 'deck_other_brain');

    // 3. In Aggregate Workspace, invalid sessionName falls back to server navigation with null session
    trySelectAggregateTab.mockClear();
    navigateToTargetServerAndSession.mockClear();
    expect(dispatchCollabJump(
      { serverId: 'srv_k1', serverName: 'k1-srv', sessionName: 'deck_bad', project: 'cd' },
      {
        servers: [{ id: 'srv_k1' }],
        isAggregateViewActive: true,
        trySelectAggregateTab,
        navigateToTargetServerAndSession,
        notifyUnavailable,
      },
    )).toBe(true);
    expect(trySelectAggregateTab).not.toHaveBeenCalled();
    expect(navigateToTargetServerAndSession).toHaveBeenCalledWith('srv_k1', null);

    // 4. In Aggregate Workspace, sub-session routes with preferWorkspaceAggregate + requirePinnedParent
    trySelectAggregateTab.mockClear();
    navigateToTargetServerAndSession.mockClear();
    expect(dispatchCollabJump(
      { serverId: 'srv_k1', serverName: 'k1-srv', sessionName: 'deck_sub_worker1', project: 'cd' },
      {
        servers: [{ id: 'srv_k1' }],
        isAggregateViewActive: true,
        trySelectAggregateTab,
        navigateToTargetServerAndSession,
        notifyUnavailable,
      },
    )).toBe(true);
    expect(trySelectAggregateTab).not.toHaveBeenCalled();
    expect(navigateToTargetServerAndSession).toHaveBeenCalledWith('srv_k1', 'deck_sub_worker1', {
      preferWorkspaceAggregate: true,
      requirePinnedParent: true,
    });

    // 4b. In Aggregate Workspace, shared-in sub-session absent from deps.servers proceeds when canResolveAggregateServer hits
    navigateToTargetServerAndSession.mockClear();
    notifyUnavailable.mockClear();
    const canResolveShared = vi.fn((sid: string) => sid === 'srv_shared');
    expect(dispatchCollabJump(
      { serverId: 'srv_shared', serverName: 'Shared Box', sessionName: 'deck_sub_shared1', project: 'shared' },
      {
        servers: [{ id: 'srv_k1' }],
        isAggregateViewActive: true,
        trySelectAggregateTab,
        canResolveAggregateServer: canResolveShared,
        navigateToTargetServerAndSession,
        notifyUnavailable,
      },
    )).toBe(true);
    expect(canResolveShared).toHaveBeenCalledWith('srv_shared');
    expect(navigateToTargetServerAndSession).toHaveBeenCalledWith('srv_shared', 'deck_sub_shared1', {
      preferWorkspaceAggregate: true,
      requirePinnedParent: true,
    });
    expect(notifyUnavailable).not.toHaveBeenCalled();

    // 4c. In Aggregate Workspace, unauthorized/missing server sub-session reports unavailable without navigating
    navigateToTargetServerAndSession.mockClear();
    notifyUnavailable.mockClear();
    expect(dispatchCollabJump(
      { serverId: 'srv_ghost', serverName: 'Ghost Box', sessionName: 'deck_sub_ghost1', project: 'ghost' },
      {
        servers: [{ id: 'srv_k1' }],
        isAggregateViewActive: true,
        trySelectAggregateTab,
        canResolveAggregateServer: canResolveShared,
        navigateToTargetServerAndSession,
        notifyUnavailable,
      },
    )).toBe(false);
    expect(navigateToTargetServerAndSession).not.toHaveBeenCalled();
    expect(notifyUnavailable).toHaveBeenCalledWith('Ghost Box');

    // 5. Outside Aggregate Workspace, pinned target still uses single-server navigation and never touches aggregate tab switcher
    trySelectAggregateTab.mockClear();
    navigateToTargetServerAndSession.mockClear();
    expect(dispatchCollabJump(
      { serverId: 'srv_k1', serverName: 'k1-srv', sessionName: 'deck_cd_brain', project: 'cd' },
      {
        servers: [{ id: 'srv_k1' }],
        isAggregateViewActive: false,
        trySelectAggregateTab,
        navigateToTargetServerAndSession,
        notifyUnavailable,
      },
    )).toBe(true);
    expect(trySelectAggregateTab).not.toHaveBeenCalled();
    expect(navigateToTargetServerAndSession).toHaveBeenCalledWith('srv_k1', 'deck_cd_brain');

    // 6. In Aggregate Workspace, missing server not in aggregate tabs reports unavailable
    trySelectAggregateTab.mockClear();
    navigateToTargetServerAndSession.mockClear();
    expect(dispatchCollabJump(
      { serverId: 'srv_ghost', serverName: 'Ghost Box', sessionName: 'deck_cd_brain', project: 'cd' },
      {
        servers: [{ id: 'srv_k1' }],
        isAggregateViewActive: true,
        trySelectAggregateTab,
        navigateToTargetServerAndSession,
        notifyUnavailable,
      },
    )).toBe(false);
    expect(trySelectAggregateTab).toHaveBeenCalledWith('srv_ghost', 'deck_cd_brain');
    expect(navigateToTargetServerAndSession).not.toHaveBeenCalled();
    expect(notifyUnavailable).toHaveBeenCalledWith('Ghost Box');

    // 7. In Aggregate Workspace, shared-in server absent from deps.servers still succeeds when trySelectAggregateTab hits an available tab
    const hitSharedAgg = vi.fn((sid: string, session: string) => sid === 'srv_shared' && session === 'deck_shared_brain');
    notifyUnavailable.mockClear();
    navigateToTargetServerAndSession.mockClear();
    expect(dispatchCollabJump(
      { serverId: 'srv_shared', serverName: 'Shared Box', sessionName: 'deck_shared_brain', project: 'shared' },
      {
        servers: [{ id: 'srv_k1' }],
        isAggregateViewActive: true,
        trySelectAggregateTab: hitSharedAgg,
        navigateToTargetServerAndSession,
        notifyUnavailable,
      },
    )).toBe(true);
    expect(hitSharedAgg).toHaveBeenCalledWith('srv_shared', 'deck_shared_brain');
    expect(navigateToTargetServerAndSession).not.toHaveBeenCalled();
    expect(notifyUnavailable).not.toHaveBeenCalled();
  });
});
