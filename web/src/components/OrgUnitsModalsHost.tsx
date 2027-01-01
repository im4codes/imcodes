import { useCallback, useMemo } from 'preact/hooks';
import { extractSessionOrgProjectKeys } from '@shared/org-units.js';
import { OrgUnitsManagerModal, type OrgManagerSessionOption } from './OrgUnitsManagerModal.js';
import { OrgQuickInitModal, type OrgQuickInitServerOption } from './OrgQuickInitModal.js';
import { OpcHubModal } from './opc/OpcHubModal.js';
import {
  closeOrgUnitsModals,
  openOpcHub,
  openOrgQuickInit,
  openOrgUnitsManager,
  useOrgUnitsModalState,
} from '../stores/org-units-modal-store.js';
import { formatLabel } from '../format-label.js';
import { doesWsMatchTarget } from '../ws-target-guard.js';
import type { SessionInfo } from '../types.js';
import type { WsClient } from '../ws-client.js';

export interface OrgUnitsHostServerLike {
  id: string;
  name: string;
  online?: boolean;
  status?: string;
}

export interface OrgUnitsModalsHostProps {
  accountUserId?: string | null;
  selectedServerId: string | null;
  activeSession?: string | null;
  servers: readonly OrgUnitsHostServerLike[];
  sessions: readonly SessionInfo[];
  ws: WsClient | null;
  getServerWs?: (serverId: string) => WsClient | null;
  acquireServerWs?: (serverId: string) => Promise<{ ws: WsClient | null; release: () => void }>;
}

/**
 * Isolated leaf host for OrgUnitsManagerModal and OrgQuickInitModal.
 * Subscribes only to org-units-modal-store so App() never re-renders on modal toggles.
 */
export function OrgUnitsModalsHost({
  accountUserId,
  selectedServerId,
  activeSession = null,
  servers,
  sessions,
  ws,
  getServerWs,
  acquireServerWs,
}: OrgUnitsModalsHostProps) {
  const modalState = useOrgUnitsModalState();

  const resolveServerWs = useCallback((serverId: string): WsClient | null => {
    const cleanId = serverId.trim();
    if (!cleanId) return null;
    if (getServerWs) {
      const resolved = getServerWs(cleanId);
      if (resolved && doesWsMatchTarget(resolved, cleanId)) {
        return resolved;
      }
      return null;
    }
    if (ws && selectedServerId === cleanId && doesWsMatchTarget(ws, cleanId)) {
      return ws;
    }
    return null;
  }, [getServerWs, selectedServerId, ws]);

  const serverNamesById = useMemo<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    for (const srv of servers) {
      if (srv.id && srv.name) map[srv.id] = srv.name;
    }
    return map;
  }, [servers]);

  const knownMainSessions = useMemo<OrgManagerSessionOption[]>(() => {
    if (!modalState.managerOpen || !selectedServerId) return [];
    const server = servers.find((s) => s.id === selectedServerId);
    const serverName = server?.name;
    const serverOnline = server ? (server.online ?? server.status === 'online') : null;
    return sessions
      .filter((s) => s.role === 'brain' && !s.name.startsWith('deck_sub_'))
      .map((s) => ({
        serverId: selectedServerId,
        ...(serverName ? { serverName } : {}),
        sessionKey: s.name,
        label: s.label ? formatLabel(s.label) : s.project,
        project: s.project,
        online: serverOnline === null ? null : (serverOnline && s.state !== 'stopped'),
      }));
  }, [modalState.managerOpen, selectedServerId, servers, sessions]);

  const knownProjects = useMemo(() => {
    if (!modalState.managerOpen) return [];
    const seen = new Map<string, string>();
    for (const s of sessions) {
      const { projectKey, canonicalProjectKey } = extractSessionOrgProjectKeys(s);
      const preferredKey = canonicalProjectKey || projectKey;
      if (!preferredKey || seen.has(preferredKey)) continue;
      const label = canonicalProjectKey && projectKey && canonicalProjectKey !== projectKey
        ? `${projectKey} (${canonicalProjectKey})`
        : preferredKey;
      seen.set(preferredKey, label);
    }
    return [...seen.entries()].map(([key, label]) => ({ key, label }));
  }, [modalState.managerOpen, sessions]);

  const onlineServers = useMemo<OrgQuickInitServerOption[]>(() => {
    if (!modalState.quickInitOpen && !modalState.opcHubOpen) return [];
    return servers.map((s) => ({
      id: s.id,
      name: s.name,
      online: s.online ?? s.status === 'online',
    }));
  }, [modalState.opcHubOpen, modalState.quickInitOpen, servers]);

  const knownProjectNamesByServer = useMemo(() => {
    if ((!modalState.quickInitOpen && !modalState.opcHubOpen) || !selectedServerId) return undefined;
    const names = new Set<string>();
    for (const s of sessions) {
      if (s.project?.trim()) names.add(s.project.trim());
    }
    return { [selectedServerId]: [...names] };
  }, [modalState.opcHubOpen, modalState.quickInitOpen, selectedServerId, sessions]);

  if (modalState.opcHubOpen) {
    return (
      <OpcHubModal
        accountUserId={accountUserId}
        selectedServerId={selectedServerId}
        onlineServers={onlineServers}
        sessions={sessions}
        ws={selectedServerId ? resolveServerWs(selectedServerId) : ws}
        resolveServerWs={resolveServerWs}
        acquireServerWs={acquireServerWs}
        existingProjectNamesByServer={knownProjectNamesByServer}
        onOpenAdvancedManager={() => openOrgUnitsManager()}
        onClose={closeOrgUnitsModals}
      />
    );
  }

  if (modalState.managerOpen) {
    return (
      <OrgUnitsManagerModal
        accountUserId={accountUserId}
        activeServerId={selectedServerId}
        activeSessionKey={activeSession}
        serverNamesById={serverNamesById}
        initialUnitId={modalState.managerInitialUnitId}
        knownMainSessions={knownMainSessions}
        knownProjects={knownProjects}
        onClose={closeOrgUnitsModals}
        onOpenQuickInit={openOrgQuickInit}
      />
    );
  }

  if (modalState.quickInitOpen) {
    return (
      <OrgQuickInitModal
        accountUserId={accountUserId}
        selectedServerId={selectedServerId}
        onlineServers={onlineServers}
        resolveServerWs={resolveServerWs}
        existingProjectNamesByServer={knownProjectNamesByServer}
        onClose={closeOrgUnitsModals}
        onCompleted={() => {
          // Keep wizard open so user can inspect per-unit session results or retry failures.
        }}
      />
    );
  }

  return null;
}

export { openOpcHub, openOrgUnitsManager, openOrgQuickInit, closeOrgUnitsModals };
