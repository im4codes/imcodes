/**
 * PinnedPanelRegistry — generic registry for pinnable panel types.
 *
 * Each panel type registers:
 *   - title: how to derive the panel header title
 *   - render: how to render the panel content given stored props + runtime context
 *
 * To add a new pinnable window type:
 *   1. Register it here with a unique type key
 *   2. Pass `onPin` to its FloatingPanel with the correct type + props
 *   That's it — no other files need changing.
 */
import type { ComponentChildren } from 'preact';
import type { TFunction } from 'i18next';
import type { WsClient } from '../ws-client.js';
import type { PinnedPanel } from '../app.js';
import type { SubSession } from '../hooks/useSubSessions.js';
import type { FileBrowserPreviewRequest, FileBrowserPreviewUpdate, FileBrowserRevealRequest } from './FileBrowser.js';
import type { SessionContextBootstrapState } from '@shared/session-context-bootstrap.js';
import type { ChatLocalWebPreviewOpenHandler } from './ChatLoopbackLink.js';
import type { CollabJumpTarget } from '@shared/cross-server-collab-markers.js';
import type { TerminalDiff } from '../types.js';

export interface PanelRenderContext {
  ws: WsClient | null;
  connected: boolean;
  serverId: string;
  /** Explicit external relay origin (null = primary relay) independent of WS connected state. */
  externalRelayOrigin?: string | null;
  /** Register a terminal diff handler for pinned non-shell terminal views. */
  onDiff?: (sessionName: string, apply: (d: TerminalDiff) => void) => void | (() => void);
  /** Register a terminal history handler for pinned terminal views. */
  onHistory?: (sessionName: string, apply: (c: string) => void) => void | (() => void);
  /** All live sub-sessions — for sub-session panel type */
  subSessions: SubSession[];
  /** Input refs map for file insertion */
  inputRefsMap?: { current: Map<string, HTMLElement> };
  /** Scoped composer input lookup (relay + server + session) preferred over bare `inputRefsMap`. */
  getInputElement?: (sessionName: string) => HTMLElement | null;
  /** For repo/file browser CI events */
  onCiEvent?: (run: { name: string; status: string; conclusion?: string | null }) => void;
  /** Open a file preview in a large floating window (used by pinned file browser) */
  onPreviewFile?: (request: FileBrowserPreviewRequest) => void;
  /** Open a deliverable file or directory in a standalone file browser window. */
  onRevealDirectory?: (request: FileBrowserRevealRequest) => void;
  /** Open a loopback URL in the shared local-web-preview host. */
  onOpenLocalWebPreview?: ChatLocalWebPreviewOpenHandler;
  /** Open a Cloud Docs preview by document ID. */
  onCloudDocClick?: (docId: string) => void;
  /** Open a Remote Desktop window by nodeId or serverId. */
  onRemoteDesktopClick?: (targetId: string) => void;
  /** Jump to the source server and project session from a cross-machine collab card. */
  onCollabJump?: (target: CollabJumpTarget) => void;
  /** Sync preview state from a source FileBrowser into the floating preview host/cache. */
  onPreviewStateChange?: (update: FileBrowserPreviewUpdate) => void;
  /** Current active session name — for file browser to follow tab switches */
  activeSession?: string | null;
  /** Current active session's project directory — follows tab switches */
  activeProjectDir?: string;
  /** True while the active server's initial/switched session list is still loading. */
  sessionsLoading?: boolean;
  /** Present only while connected through a received share entry. */
  sharedAccessRole?: 'viewer' | 'participant' | null;
  /** Share target kind: 'server' for whole-server share, 'main' or 'subsession' for tab share */
  shareTargetKind?: 'main' | 'subsession' | 'server' | null;
  /** Whether the current actor can open/manage server DocShare controls. */
  canManageFileShares?: boolean;
  /** Canonical session name for shared scope authorization */
  sharedSessionName?: string;
  /** Quote callback — adds quoted text to the main session's input */
  onQuote?: (text: string) => void;
  /** Main sessions list — for panels that need session info (e.g., cron manager) */
  sessions?: Array<{ name: string; project: string; role: string; agentType: string; label?: string | null; state: string; runtimeType?: string; projectDir?: string; contextNamespace?: SessionContextBootstrapState['contextNamespace'] }>;
  /** All servers — for cron manager cross-server view */
  servers?: Array<{ id: string; name: string; online?: boolean }>;
  /** Authoritative online owner-bound standard Daemon servers eligible for remote Mini-App deploy. */
  deployTargetServers?: Array<{ id: string; name: string; online?: boolean }>;
  /** Translation function for panel headers and status copy. */
  t: TFunction;
  /** Persist declarative pinned-panel props updates. */
  updatePanelProps?: (panelId: string, props: Record<string, unknown>) => void;
  /** Submit an inline AskQuestion answer for a session. */
  onAskAnswer?: (sessionName: string, toolUseId: string, answer: string, eventId?: string) => boolean | void;
  /** Open the Controlled Nodes management dialog/tab (e.g. from DocShareDialog when no groups exist). */
  onOpenNodeGroups?: () => void;
}

export interface PanelTypeRegistration {
  title: (panel: PinnedPanel, ctx?: PanelRenderContext) => string;
  render: (panel: PinnedPanel, ctx: PanelRenderContext) => ComponentChildren;
}

/** Return the non-empty serverId stamped onto a pinned panel's props, if any. */
export function getPinnedPanelServerId(panel: { props?: Record<string, unknown> }): string | undefined {
  const raw = panel.props?.serverId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/**
 * Positive server-provenance check for pinned panels.
 * Returns true only when both the panel and target server carry matching non-empty server IDs.
 */
export function hasPinnedPanelServerProvenance(
  panel: { props?: Record<string, unknown> },
  serverId: string | null | undefined,
): boolean {
  const panelServerId = getPinnedPanelServerId(panel);
  const currentServerId = typeof serverId === 'string' && serverId.trim() ? serverId.trim() : undefined;
  return Boolean(panelServerId && currentServerId && panelServerId === currentServerId);
}

const registry = new Map<string, PanelTypeRegistration>();

export function registerPanelType(type: string, reg: PanelTypeRegistration): void {
  registry.set(type, reg);
}

export function getPanelType(type: string): PanelTypeRegistration | undefined {
  return registry.get(type);
}

export function getPanelTitle(panel: PinnedPanel, ctx?: PanelRenderContext): string {
  const reg = registry.get(panel.type);
  return reg ? reg.title(panel, ctx) : panel.type;
}

export function renderPanelContent(panel: PinnedPanel, ctx: PanelRenderContext): ComponentChildren {
  const reg = registry.get(panel.type);
  if (!reg) return null;
  return reg.render(panel, ctx);
}
