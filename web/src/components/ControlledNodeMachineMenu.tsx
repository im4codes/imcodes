import { MachineGroupTabs } from './MachineGroupTabs.js';
import type { ComponentChildren } from 'preact';
import { createPortal } from 'preact/compat';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { MachineListItem } from '../api/machines.js';
import { filterMachines, useMachines } from '../hooks/useMachines.js';
import { canOpenRemoteDesktopMachine } from '../remote-desktop-profile.js';
import {
  canOpenMachineTerminal,
  resolveMachineTerminalDisabledReason,
} from '../controlled-node-terminal.js';
import {
  countScopedMachineStatuses,
  formatOtherGroupBadge,
  machineGroupsOf,
  resolveMachineGroup,
  searchMachinesAcrossGroups,
  useRememberedMachineGroup,
} from '../machine-grouping.js';
import { isControlledNodeId } from '@shared/controlled-node-identity.js';
import { MACHINE_IDENTITY_UNAVAILABLE } from '@shared/machine-reference.js';
import { tryBuildControlledNodeDirectLink } from '../util/direct-link.js';
import { copyToClipboard } from '../util/clipboard.js';

export interface ControlledNodeMachineMenuProps {
  /** Element the menu hangs from. Clicks inside it do not count as "outside". */
  anchorRef: { current: HTMLElement | null };
  /** Where focus goes back to when Escape closes the menu. Defaults to the anchor. */
  returnFocusRef?: { current: HTMLElement | null };
  open: boolean;
  onClose(): void;
  /** A selectable row was activated. The menu has already asked to close. */
  onSelect(machine: MachineListItem): void;
  /** Which rows can be picked. Defaults to remote-desktop eligibility. */
  isSelectable?(machine: MachineListItem): boolean;
  /** Tooltip for a row that cannot be picked. Defaults to offline / exec-off. */
  disabledReason?(machine: MachineListItem): string | undefined;
  /**
   * When given, every selectable row gets a second button on its right that
   * opens the machine in its own browser window instead. The menu has already
   * asked to close by the time it is called.
   */
  onOpenInWindow?(machine: MachineListItem): void;
  /** Optional quick-launch callback for interactive node terminal (`machine.terminal.v1`). */
  onOpenTerminal?(machine: MachineListItem): void;
  /** Optional quick-cite callback inserting `^^(nodeId)-(displayName)` into an active composer. */
  onCiteMachine?(machine: MachineListItem): void;
  /** Optional copy-direct-link callback (e.g. `https://app.im.codes/open?action=remote-desktop&target=<nodeId>`). */
  onCopyDirectLink?(machine: MachineListItem, url: string): void;
  /** Optional primary action centered in the menu title bar. */
  titleAction?: ComponentChildren;
  /** A status line shown above the list (e.g. a host limit). */
  notice?: string;
  /** Accessible label and heading. Defaults to controlled_nodes.machines_title. */
  label?: string;
  emptyText?: string;
  errorText?: string;
}

interface MenuPosition {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
}

const MENU_ITEM_SELECTOR = '[role="menuitem"]:not([aria-disabled="true"])';
type MachineStatusFilter = 'online' | 'offline' | 'all';

/**
 * The controlled-node machine dropdown, shared by the sidebar launcher and the
 * remote-desktop workspace "+" picker so both look and behave the same.
 *
 * Portalled with fixed positioning. Inside element fullscreen, anything outside
 * the fullscreen element is not painted, so the portal goes into the fullscreen
 * element when it holds the anchor.
 */
export function ControlledNodeMachineMenu(props: ControlledNodeMachineMenuProps) {
  if (!props.open || typeof document === 'undefined') return null;
  return <MachineMenuBody {...props} />;
}

function portalTarget(anchor: HTMLElement | null): Element {
  const fullscreen = document.fullscreenElement;
  if (fullscreen && anchor && fullscreen.contains(anchor)) return fullscreen;
  return document.body;
}

function MachineMenuBody({
  anchorRef,
  returnFocusRef,
  onClose,
  onSelect,
  onOpenInWindow,
  onOpenTerminal,
  onCiteMachine,
  onCopyDirectLink,
  isSelectable = canOpenRemoteDesktopMachine,
  disabledReason,
  titleAction,
  notice,
  label,
  emptyText,
  errorText,
}: ControlledNodeMachineMenuProps) {
  const { t } = useTranslation();
  const { machines, loaded, error, refetch } = useMachines();
  const [rememberedGroup, setGroup] = useRememberedMachineGroup();
  const [position, setPosition] = useState<MenuPosition | null>(null);
  const [container, setContainer] = useState<Element>(() => portalTarget(anchorRef.current));
  const [copiedLinkServerId, setCopiedLinkServerId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<MachineStatusFilter>('online');
  const menuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const groups = machineGroupsOf(machines);
  const group = resolveMachineGroup(rememberedGroup, machines);
  const trimmedSearch = searchQuery.trim();
  const scopedMatches = searchMachinesAcrossGroups(
    machines,
    group,
    searchQuery,
    filterMachines,
    t('controlled_nodes.group_direct'),
  );
  const statusCounts = countScopedMachineStatuses(scopedMatches);
  const visible = scopedMatches.filter(({ machine }) => (
    statusFilter === 'online'
      ? machine.online
      : statusFilter === 'offline'
        ? !machine.online
        : true
  ));
  const hasFilterNoMatch = machines.length > 0 && visible.length === 0 && (Boolean(trimmedSearch) || statusFilter !== 'all');
  const title = label ?? t('controlled_nodes.machines_title');

  const updatePosition = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const width = Math.min(360, Math.max(240, viewportWidth - 16));
    // Hang from the anchor's left edge; if that runs off the right side, align
    // the menu's right edge with the anchor's instead.
    let left = rect.left;
    if (left + width > viewportWidth - 8) left = rect.right - width;
    left = Math.max(8, Math.min(left, viewportWidth - width - 8));
    const top = Math.min(rect.bottom + 6, Math.max(8, viewportHeight - 176));
    setPosition({ left, top, width, maxHeight: Math.max(144, viewportHeight - top - 12) });
  }, [anchorRef]);

  useLayoutEffect(() => {
    updatePosition();
    void refetch().catch(() => {});
    // Refetch once per opening (this body only mounts while open), not per render.
  }, []);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (anchorRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      (returnFocusRef ?? anchorRef).current?.focus();
      onClose();
    };
    const reposition = () => updatePosition();
    const onFullscreenChange = () => {
      setContainer(portalTarget(anchorRef.current));
      updatePosition();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [anchorRef, onClose, returnFocusRef, updatePosition]);

  const moveFocus = (event: KeyboardEvent) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR) ?? []);
    if (items.length === 0) return;
    event.preventDefault();
    if (document.activeElement === searchInputRef.current) {
      if (event.key === 'ArrowDown') {
        const firstListItem = menuRef.current?.querySelector<HTMLElement>(`.controlled-node-quick-list ${MENU_ITEM_SELECTOR}`);
        (firstListItem ?? items[0])?.focus();
      } else {
        items[items.length - 1]?.focus();
      }
      return;
    }
    const index = items.indexOf(document.activeElement as HTMLElement);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    const next = index < 0 ? (step > 0 ? 0 : items.length - 1) : (index + step + items.length) % items.length;
    items[next]?.focus();
  };

  const reasonFor = (machine: MachineListItem): string => disabledReason?.(machine)
    ?? (machine.online ? t('controlled_nodes.exec_off') : t('controlled_nodes.offline'));

  if (!position) return null;

  return createPortal(
    <div
      ref={menuRef}
      class="controlled-node-quick-menu"
      role="menu"
      aria-label={title}
      onKeyDown={moveFocus}
      style={{
        left: position.left,
        top: position.top,
        width: position.width,
        maxHeight: position.maxHeight,
      }}
    >
      <div class="controlled-node-quick-menu-head" role="none">
        <span class="controlled-node-quick-menu-title">{title}</span>
        {titleAction && <div class="controlled-node-quick-menu-title-action" role="none">{titleAction}</div>}
        <span class="controlled-node-quick-count">{visible.length}</span>
      </div>
      {/* A team is a group you can share. Picking one here is the same act as
          picking one in the machines tab, so it is the same control. */}
      {groups.length > 0 && (
        <div class="controlled-node-quick-groups" role="none">
          <MachineGroupTabs machines={machines} group={group} onSelect={setGroup} testIdPrefix="controlled-node-quick-group" menu />
        </div>
      )}
      <div class="controlled-node-quick-search" role="none">
        <span class="controlled-node-quick-search-icon" aria-hidden="true">⌕</span>
        <input
          ref={searchInputRef}
          type="search"
          class="controlled-node-quick-search-input"
          value={searchQuery}
          placeholder={t('controlled_nodes.search_placeholder')}
          aria-label={t('controlled_nodes.search_placeholder')}
          onInput={(event) => setSearchQuery((event.target as HTMLInputElement).value)}
        />
        {searchQuery && (
          <button
            type="button"
            class="controlled-node-quick-search-clear"
            aria-label={t('controlled_nodes.search_clear')}
            title={t('controlled_nodes.search_clear')}
            onClick={() => {
              setSearchQuery('');
              searchInputRef.current?.focus();
            }}
          >×</button>
        )}
      </div>
      <div
        class="controlled-nodes-online-filter controlled-node-quick-status-filter"
        role="group"
        aria-label={t('controlled_nodes.filter_online')}
      >
        {([
          ['online', 'controlled_nodes.online', statusCounts.online],
          ['offline', 'controlled_nodes.offline', statusCounts.offline],
          ['all', 'controlled_nodes.filter_all', statusCounts.all],
        ] as const).map(([value, labelKey, count]) => (
          <button
            key={value}
            type="button"
            data-testid={`controlled-node-quick-status-${value}`}
            class={`controlled-nodes-filter-pill${statusFilter === value ? ' is-active' : ''}`}
            aria-pressed={statusFilter === value}
            onClick={() => setStatusFilter(value)}
          >
            <span class="controlled-nodes-filter-pill-label">{t(labelKey)}</span>
            <span class="controlled-nodes-filter-pill-count">{count}</span>
          </button>
        ))}
      </div>
      {notice && <div class="controlled-node-quick-notice" role="status">{notice}</div>}
      {!loaded && !error && <div class="controlled-node-quick-state">{t('common.loading')}</div>}
      {error != null && machines.length === 0 && (
        <div class="controlled-node-quick-state is-error" role="alert">{errorText ?? t('controlled_nodes.refresh_error')}</div>
      )}
      {loaded && visible.length === 0 && hasFilterNoMatch && (
        <div class="controlled-node-quick-state">{t('controlled_nodes.no_matching_machines')}</div>
      )}
      {loaded && visible.length === 0 && error == null && !hasFilterNoMatch && (
        <div class="controlled-node-quick-state">{emptyText ?? t('controlled_nodes.empty')}</div>
      )}
      {visible.length > 0 && (
        <ul class="controlled-node-quick-list" role="none">
          {visible.map(({ machine, isOtherGroup, groupLabels }) => {
            const selectable = isSelectable(machine);
            const otherGroupLabel = isOtherGroup ? formatOtherGroupBadge(groupLabels, t) : null;
            return (
              <li key={machine.serverId} role="none" class="controlled-node-quick-item">
                <button
                  type="button"
                  role="menuitem"
                  class={`controlled-node-quick-row${selectable ? '' : ' is-disabled'}${isOtherGroup ? ' is-other-group' : ''}`}
                  aria-disabled={selectable ? undefined : 'true'}
                  title={selectable ? undefined : reasonFor(machine)}
                  onClick={() => {
                    if (!selectable) return;
                    onClose();
                    onSelect(machine);
                  }}
                >
                  <span
                    class={`controlled-node-quick-presence ${machine.online ? 'is-online' : 'is-offline'}`}
                    aria-hidden="true"
                  />
                  <span class="controlled-node-quick-identity">
                    <span class="controlled-node-quick-title-row">
                      <strong>{machine.displayName}</strong>
                      {otherGroupLabel && (
                        <span
                          class="controlled-node-quick-other-group"
                          data-testid={`controlled-node-quick-other-group-${machine.serverId}`}
                          title={otherGroupLabel}
                        >
                          {otherGroupLabel}
                        </span>
                      )}
                    </span>
                    {machine.remark && (
                      <span class="controlled-node-quick-remark server-remark-subtitle" title={machine.remark}>
                        {machine.remark}
                      </span>
                    )}
                    <code>{machine.nodeId ?? MACHINE_IDENTITY_UNAVAILABLE}</code>
                  </span>
                </button>
                {onOpenTerminal && (() => {
                  const terminalAllowed = canOpenMachineTerminal(machine);
                  const terminalReason = resolveMachineTerminalDisabledReason(machine, t);
                  return (
                    <button
                      type="button"
                      role="menuitem"
                      data-testid={`controlled-node-quick-terminal-${machine.serverId}`}
                      class={`controlled-node-quick-terminal${terminalAllowed ? '' : ' is-disabled'}`}
                      aria-disabled={terminalAllowed ? undefined : 'true'}
                      aria-label={t('machine_terminal.open', { defaultValue: 'Terminal' })}
                      title={terminalAllowed ? t('machine_terminal.open', { defaultValue: 'Terminal' }) : terminalReason}
                      onClick={() => {
                        if (!terminalAllowed) return;
                        onClose();
                        onOpenTerminal(machine);
                      }}
                    >&gt;_</button>
                  );
                })()}
                {onOpenInWindow && (
                  <button
                    type="button"
                    role="menuitem"
                    class={`controlled-node-quick-window${selectable ? '' : ' is-disabled'}`}
                    aria-disabled={selectable ? undefined : 'true'}
                    aria-label={t('remote_desktop.open_new_window')}
                    title={selectable ? t('remote_desktop.open_new_window') : reasonFor(machine)}
                    onClick={() => {
                      if (!selectable) return;
                      onClose();
                      onOpenInWindow(machine);
                    }}
                  >↗</button>
                )}
                {onCiteMachine && (() => {
                  const canCite = Boolean(machine.nodeId && isControlledNodeId(machine.nodeId));
                  return (
                    <button
                      type="button"
                      role="menuitem"
                      class={`controlled-node-quick-cite${canCite ? '' : ' is-disabled'}`}
                      aria-disabled={canCite ? undefined : 'true'}
                      aria-label={t('controlled_nodes.cite_action', 'Cite node')}
                      title={canCite ? t('controlled_nodes.cite_action', 'Cite node') : t('controlled_nodes.identity_unavailable', 'Node ID unavailable')}
                      onClick={() => {
                        if (!canCite) return;
                        onClose();
                        onCiteMachine(machine);
                      }}
                    >^^</button>
                  );
                })()}
                {onCopyDirectLink && (() => {
                  const directUrl = tryBuildControlledNodeDirectLink(machine.nodeId, 'remote-desktop');
                  return (
                    <button
                      type="button"
                      role="menuitem"
                      class={`controlled-node-quick-copy-link${directUrl ? '' : ' is-disabled'}${copiedLinkServerId === machine.serverId ? ' is-copied' : ''}`}
                      aria-disabled={directUrl ? undefined : 'true'}
                      aria-label={copiedLinkServerId === machine.serverId ? t('common.copied') : t('controlled_nodes.copy_link_action', 'Copy direct link')}
                      title={copiedLinkServerId === machine.serverId ? t('common.copied') : (directUrl ? t('controlled_nodes.copy_link_action', 'Copy direct link') : t('controlled_nodes.identity_unavailable', 'Node ID unavailable'))}
                      onClick={() => {
                        if (!directUrl) return;
                        copyToClipboard(directUrl, () => {
                          setCopiedLinkServerId(machine.serverId);
                          setTimeout(() => {
                            setCopiedLinkServerId((cur) => (cur === machine.serverId ? null : cur));
                          }, 1500);
                          onCopyDirectLink(machine, directUrl);
                        });
                      }}
                    >{copiedLinkServerId === machine.serverId ? '✓' : '🔗'}</button>
                  );
                })()}
              </li>
            );
          })}
        </ul>
      )}
    </div>,
    container,
  );
}
