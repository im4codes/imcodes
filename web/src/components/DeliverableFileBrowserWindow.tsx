import { createPortal } from 'preact/compat';
import { FloatingPanel } from './FloatingPanel.js';
import {
  FileBrowser as LazyFileBrowser,
  type FileBrowserPreviewRequest,
  type FileBrowserProps,
  type FileBrowserRevealRequest,
} from './file-browser-lazy.js';
import { getPathBasename } from './file-browser-tree-utils.js';
import { DESKTOP_WINDOW_IDS } from '../window-stack.js';
import type { WsClient } from '../ws-client.js';
import type { WorkspaceBounds } from '../desktop-window-maximize.js';

export interface DeliverableFileBrowserWindowProps {
  request: FileBrowserRevealRequest & { nonce: number };
  ws: WsClient;
  titleLabel: string;
  closeLabel: string;
  serverId?: string;
  sessionName?: string;
  changesRootPath?: string;
  scopeToSessionRoot: boolean;
  readOnly: boolean;
  canShare: boolean;
  isMobile: boolean;
  zIndex: number;
  isMaximized: boolean;
  desktopLayoutCapable: boolean;
  onFocus: () => void;
  onToggleMaximized: () => void;
  getMaximizeBounds?: () => WorkspaceBounds | null;
  onClose: () => void;
  onConfirm: (paths: string[]) => void;
  onPreviewFile?: (request: FileBrowserPreviewRequest) => void;
  onOpenNodeGroups?: () => void;
  /** Optional override for tests that bundle FileBrowser synchronously without dynamic import. */
  FileBrowserComponent?: (props: FileBrowserProps) => preact.JSX.Element;
}

export function DeliverableFileBrowserWindow({
  request,
  ws,
  titleLabel,
  closeLabel,
  serverId,
  sessionName,
  changesRootPath,
  scopeToSessionRoot,
  readOnly,
  canShare,
  isMobile,
  zIndex,
  isMaximized,
  desktopLayoutCapable,
  onFocus,
  onToggleMaximized,
  getMaximizeBounds,
  onClose,
  onConfirm,
  onPreviewFile,
  onOpenNodeGroups,
  FileBrowserComponent = LazyFileBrowser,
}: DeliverableFileBrowserWindowProps) {
  const targetName = getPathBasename(request.highlightPath ?? request.dir);
  const fullTitle = `📁 ${titleLabel}${targetName ? ` · ${targetName}` : ''}`;

  const browserEl = (
    <FileBrowserComponent
      key={`deliverable-reveal:${request.nonce}`}
      ws={ws}
      serverId={serverId}
      sessionName={sessionName}
      scopeToSessionRoot={scopeToSessionRoot}
      readOnly={readOnly}
      canShare={canShare}
      mode="file-single"
      layout="panel"
      initialPath={request.dir}
      highlightPath={request.highlightPath}
      changesRootPath={changesRootPath}
      defaultTab="files"
      forceDefaultTab
      hideFooter
      onConfirm={onConfirm}
      onPreviewFile={onPreviewFile}
      onClose={onClose}
      onOpenNodeGroups={onOpenNodeGroups}
    />
  );

  if (isMobile) {
    return createPortal(
      <div
        class="mobile-fb-overlay mobile-deliverable-fb-overlay"
        data-testid="deliverable-file-browser-window"
        style={{ zIndex }}
      >
        <div class="mobile-fb-header">
          <span style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {fullTitle}
          </span>
          <button class="fb-close" type="button" onClick={onClose} aria-label={closeLabel}>✕</button>
        </div>
        {browserEl}
      </div>,
      document.body,
    );
  }

  return (
    <FloatingPanel
      id={DESKTOP_WINDOW_IDS.deliverableFileBrowser}
      title={fullTitle}
      onClose={onClose}
      defaultW={520}
      defaultH={560}
      zIndex={zIndex}
      onFocus={onFocus}
      enableMaximize
      isMaximized={isMaximized}
      onToggleMaximized={onToggleMaximized}
      getMaximizeBounds={getMaximizeBounds}
      desktopLayoutCapable={desktopLayoutCapable}
    >
      {browserEl}
    </FloatingPanel>
  );
}
