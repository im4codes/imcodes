import { useCallback, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { MachineListItem } from '../api/machines.js';
import { openRemoteDesktopWindow } from '../remote-desktop-window.js';
import { ControlledNodeMachineMenu } from './ControlledNodeMachineMenu.js';
import { liveControlSessionHub } from '../lib/live-control/session-hub.js';
import { canUseLocalLiveControl } from '../lib/live-control/capabilities.js';

interface ControlledNodeQuickMenuProps {
  onOpenRemoteDesktop?(machine: MachineListItem): void;
  onOpenTerminal?(machine: MachineListItem): void;
  onOpenRemoteDesktopWall?(): void;
  onConnectById?(): void;
  onCiteMachine?(machine: MachineListItem): void;
  onCopyDirectLink?(machine: MachineListItem, url: string): void;
  /** Desktop sidebars allow popping a host into its own browser window; mobile bars hide it. */
  allowStandaloneWindow?: boolean;
}

/**
 * Compact controlled-node launcher for the desktop sidebar and mobile header bar.
 *
 * The management button remains responsible for enrollment/settings. This
 * split-button menu is deliberately read-only: it lists every accessible node
 * and jumps straight into remote control without opening the management panel.
 */
export function ControlledNodeQuickMenu({
  onOpenRemoteDesktop,
  onOpenTerminal,
  onOpenRemoteDesktopWall,
  onConnectById,
  onCiteMachine,
  onCopyDirectLink,
  allowStandaloneWindow = true,
}: ControlledNodeQuickMenuProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);

  return (
    <>
      <div ref={rootRef} class="controlled-nodes-shortcut">
        <button
          ref={triggerRef}
          type="button"
          class="btn controlled-nodes-quick-trigger"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t('controlled_nodes.machines_title')}
          title={t('controlled_nodes.machines_title')}
          onClick={() => setOpen((current) => !current)}
        >
          <span aria-hidden="true">▾</span>
        </button>
      </div>
      <ControlledNodeMachineMenu
        anchorRef={rootRef}
        returnFocusRef={triggerRef}
        open={open}
        onClose={close}
        onSelect={(machine) => onOpenRemoteDesktop?.(machine)}
        onOpenTerminal={onOpenTerminal}
        onOpenInWindow={allowStandaloneWindow
          ? (machine) => { openRemoteDesktopWindow(machine.serverId); }
          : undefined}
        onCiteMachine={onCiteMachine}
        onCopyDirectLink={onCopyDirectLink}
        titleAction={<>
          {onConnectById && <button type="button" class="controlled-node-quick-wall" role="menuitem" onClick={() => { close(); onConnectById(); }}>
            {t('remote_desktop.connect_by_id')}
          </button>}
          {onOpenRemoteDesktopWall && <button type="button" class="controlled-node-quick-wall" role="menuitem" aria-label={t('remote_desktop.wall_short_title')} onClick={() => { close(); onOpenRemoteDesktopWall(); }}>
            {t('remote_desktop.wall_short_title')}
          </button>}
          {canUseLocalLiveControl() && (
            <button type="button" class="controlled-node-quick-wall" role="menuitem" onClick={() => { close(); liveControlSessionHub.openDock('local', undefined, { entryContext: 'local' }); }}>
              {t('live_control.local_entry')}
            </button>
          )}
        </>}
      />
    </>
  );
}
