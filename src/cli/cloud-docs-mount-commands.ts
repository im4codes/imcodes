/**
 * CLI subcommand registration for Knowledge Base mounts (`mount list|add|remove|outline|prefs`)
 * attached to the existing `imcodes cloud-docs` CLI / `cloud_docs` MCP tool.
 *
 * Adds ZERO new MCP tools and ZERO bytes to the MCP schema surface.
 */

import type { Command } from 'commander';
import {
  KNOWLEDGE_MOUNT_MODE_LIST,
  KNOWLEDGE_MOUNT_SCOPE_TYPES,
  KNOWLEDGE_MOUNT_SCOPE_TYPE_LIST,
  KNOWLEDGE_MOUNT_TARGET_TYPES,
  isKnowledgeMountMode,
  isKnowledgeMountScopeType,
  type KnowledgeMountMode,
  type KnowledgeMountScopeType,
  type KnowledgeMountTargetType,
} from '../../shared/knowledge-mounts.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import {
  deleteKnowledgeMountClient,
  fetchKnowledgeFolderOutlineClient,
  fetchKnowledgeMountOverviewClient,
  setKnowledgeScopePrefsClient,
  upsertKnowledgeMountClient,
  type KnowledgeMountsHttpCredentials,
} from '../daemon/knowledge-mounts-sync.js';
import type { CloudDocSearchCommandsDeps } from './cloud-docs-search-commands.js';

function toMountCreds(creds: {
  serverUrl: string;
  serverId: string;
  token: string;
  sharedMachineAuthority?: string | null;
  refreshSharedMachineAuthority?: KnowledgeMountsHttpCredentials['refreshSharedMachineAuthority'];
  sessionName?: string;
  actorHistoryIsolated?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): KnowledgeMountsHttpCredentials {
  return {
    serverUrl: creds.serverUrl,
    serverId: creds.serverId,
    token: creds.token,
    sharedMachineAuthority: creds.sharedMachineAuthority,
    refreshSharedMachineAuthority: creds.refreshSharedMachineAuthority,
    sessionName: creds.sessionName,
    actorHistoryIsolated: creds.actorHistoryIsolated,
    fetchImpl: creds.fetchImpl,
    timeoutMs: creds.timeoutMs,
  };
}

function normalizeTargetType(raw: string): KnowledgeMountTargetType | null {
  const clean = raw.trim().toLowerCase();
  if (clean === 'doc' || clean === 'cloud_doc') return KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC;
  if (clean === 'folder' || clean === 'cloud_folder') return KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER;
  return null;
}

export interface CloudDocMountCommandsOptions {
  resolveDefaultMountScope?: () => Promise<{
    orgUnitIds?: string[];
    projectKey?: string | null;
    sharedSession?: boolean;
  } | null> | {
    orgUnitIds?: string[];
    projectKey?: string | null;
    sharedSession?: boolean;
  } | null;
}

export function registerCloudDocMountCommands(
  deps: CloudDocSearchCommandsDeps,
  options: CloudDocMountCommandsOptions = {},
): void {
  const { program, addAuthAndFormatOptions, configureCmd, extractCommonFlags, acquireCreds, fail, succeed } = deps;

  const resolveScopeDefaults = async () => {
    if (!options.resolveDefaultMountScope) return null;
    try {
      return await options.resolveDefaultMountScope();
    } catch {
      return null;
    }
  };

  const mountCmd = configureCmd(
    program
      .command('mount')
      .description('Manage 3-layer Knowledge Base mounts (list | add | remove | outline | prefs)'),
  );

  // mount list
  addAuthAndFormatOptions(
    configureCmd(
      mountCmd
        .command('list')
        .description('List own, inherited, and effective knowledge mounts for a scope'),
    ),
  )
    .option('--scope <scopeType>', `Scope: ${KNOWLEDGE_MOUNT_SCOPE_TYPE_LIST.join(' | ')}`, KNOWLEDGE_MOUNT_SCOPE_TYPES.USER)
    .option('--scope-id <id>', 'Scope identifier (orgUnitId or projectKey)')
    .option('--org-unit-ids <csv>', 'Comma-separated org unit ancestor IDs')
    .option('--project-key <key>', 'Project key for inheritance resolution')
    .action(async (opts: { scope?: string; scopeId?: string; orgUnitIds?: string; projectKey?: string }, cmd: Command) => {
      const flags = extractCommonFlags(cmd);
      const rawScope = (opts.scope ?? KNOWLEDGE_MOUNT_SCOPE_TYPES.USER).trim();
      if (!isKnowledgeMountScopeType(rawScope)) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, `--scope must be one of ${KNOWLEDGE_MOUNT_SCOPE_TYPE_LIST.join(', ')}`, { json: flags.json });
      }
      const ctx = await acquireCreds(cmd);
      if (!ctx) return;
      const explicitOrg = opts.orgUnitIds !== undefined;
      const explicitProj = opts.projectKey !== undefined;
      const defaults = (!explicitOrg || !explicitProj) ? await resolveScopeDefaults() : null;
      const orgUnitIds = explicitOrg
        ? opts.orgUnitIds!.split(',').map((s) => s.trim()).filter(Boolean)
        : (defaults?.orgUnitIds ?? []);
      const projectKey = explicitProj
        ? (opts.projectKey ?? null)
        : (defaults?.projectKey ?? null);
      const res = await fetchKnowledgeMountOverviewClient(toMountCreds(ctx.creds), {
        scopeType: rawScope as KnowledgeMountScopeType,
        scopeId: opts.scopeId ?? '',
        orgUnitIds,
        projectKey,
        ...(defaults?.sharedSession ? { sharedSession: true } : {}),
      });
      if (!res.ok) {
        return fail(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, res.error, { json: ctx.flags.json });
      }
      const own = Array.isArray(res.data.ownMounts) ? res.data.ownMounts : [];
      const inherited = Array.isArray(res.data.inheritedMounts) ? res.data.inheritedMounts : [];
      const l0 = res.data.effectiveL0 as { effectiveDocCount?: number; foldedFolderCount?: number; renderedBlock?: string } | undefined;
      const lines = [
        `Knowledge Mounts [${rawScope}${opts.scopeId ? `:${opts.scopeId}` : ''}] (own=${own.length}, inherited=${inherited.length}, effectiveDocs=${l0?.effectiveDocCount ?? 0}, foldedFolders=${l0?.foldedFolderCount ?? 0}, inheritUserMounts=${String(res.data.inheritUserMounts ?? true)})`,
      ];
      if (l0?.renderedBlock) {
        lines.push('', l0.renderedBlock);
      }
      succeed(res.data, lines.join('\n'), ctx.flags.json);
    });

  // mount add
  addAuthAndFormatOptions(
    configureCmd(
      mountCmd
        .command('add')
        .description('Mount or exclude a Cloud Doc or folder at user, org_unit, or project scope'),
    ),
  )
    .requiredOption('--target-type <type>', 'Target type: doc | folder | cloud_doc | cloud_folder')
    .requiredOption('--target-id <id>', 'Target Cloud Doc or folder ID')
    .option('--scope <scopeType>', `Scope: ${KNOWLEDGE_MOUNT_SCOPE_TYPE_LIST.join(' | ')}`, KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT)
    .option('--scope-id <id>', 'Scope identifier (orgUnitId or projectKey)')
    .option('--mode <mode>', `Mode: ${KNOWLEDGE_MOUNT_MODE_LIST.join(' | ')}`, 'active')
    .option('--note <note>', 'Optional mount note')
    .action(async (opts: { targetType: string; targetId: string; scope?: string; scopeId?: string; mode?: string; note?: string }, cmd: Command) => {
      const flags = extractCommonFlags(cmd);
      const targetType = normalizeTargetType(opts.targetType);
      if (!targetType) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, '--target-type must be doc, folder, cloud_doc, or cloud_folder', { json: flags.json });
      }
      const rawScope = (opts.scope ?? KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT).trim();
      if (!isKnowledgeMountScopeType(rawScope)) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, `--scope must be one of ${KNOWLEDGE_MOUNT_SCOPE_TYPE_LIST.join(', ')}`, { json: flags.json });
      }
      const rawMode = (opts.mode ?? 'active').trim();
      if (!isKnowledgeMountMode(rawMode)) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, `--mode must be one of ${KNOWLEDGE_MOUNT_MODE_LIST.join(', ')}`, { json: flags.json });
      }
      const ctx = await acquireCreds(cmd);
      if (!ctx) return;
      const res = await upsertKnowledgeMountClient(toMountCreds(ctx.creds), {
        scopeType: rawScope as KnowledgeMountScopeType,
        scopeId: opts.scopeId ?? '',
        targetType,
        targetId: opts.targetId.trim(),
        mountMode: rawMode as KnowledgeMountMode,
        ...(opts.note ? { note: opts.note } : {}),
      });
      if (!res.ok) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, res.error, { json: ctx.flags.json });
      }
      const mount = res.data.mount as { id?: string; scopeType?: string; scopeId?: string; targetType?: string; targetId?: string; mountMode?: string };
      succeed(
        res.data,
        `Mounted ${mount.targetType}:${mount.targetId} -> ${mount.scopeType}${mount.scopeId ? `:${mount.scopeId}` : ''} (${mount.mountMode}, id=${mount.id})`,
        ctx.flags.json,
      );
    });

  // mount remove
  addAuthAndFormatOptions(
    configureCmd(
      mountCmd
        .command('remove <mountId>')
        .description('Remove a knowledge mount by ID'),
    ),
  )
    .action(async (mountId: string, _opts: Record<string, unknown>, cmd: Command) => {
      const ctx = await acquireCreds(cmd);
      if (!ctx) return;
      const res = await deleteKnowledgeMountClient(toMountCreds(ctx.creds), mountId.trim());
      if (!res.ok) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, res.error, { json: ctx.flags.json });
      }
      succeed(res.data, `Removed knowledge mount ${mountId.trim()}`, ctx.flags.json);
    });

  // mount outline
  addAuthAndFormatOptions(
    configureCmd(
      mountCmd
        .command('outline <folderId>')
        .description('Fetch real-time ACL-filtered zero-LLM L1 outline for a Cloud Docs folder'),
    ),
  )
    .option('--org-unit-ids <csv>', 'Comma-separated org unit ancestor IDs')
    .option('--project-key <key>', 'Project key for scoped filtering')
    .option('--shared-session', 'Restrict outline to mutually authorized shared-session docs')
    .action(async (
      folderId: string,
      opts: { orgUnitIds?: string; projectKey?: string; sharedSession?: boolean },
      cmd: Command,
    ) => {
      const ctx = await acquireCreds(cmd);
      if (!ctx) return;
      const explicitOrg = opts.orgUnitIds !== undefined;
      const explicitProj = opts.projectKey !== undefined;
      const explicitShared = opts.sharedSession !== undefined;
      const defaults = (!explicitOrg || !explicitProj || !explicitShared) ? await resolveScopeDefaults() : null;
      const orgUnitIds = explicitOrg
        ? opts.orgUnitIds!.split(',').map((s) => s.trim()).filter(Boolean)
        : (defaults?.orgUnitIds ?? []);
      const projectKey = explicitProj
        ? (opts.projectKey ?? null)
        : (defaults?.projectKey ?? null);
      const sharedSession = explicitShared
        ? Boolean(opts.sharedSession)
        : Boolean(defaults?.sharedSession);
      const res = await fetchKnowledgeFolderOutlineClient(toMountCreds(ctx.creds), folderId.trim(), {
        orgUnitIds,
        projectKey,
        sharedSession,
      });
      if (!res.ok) {
        return fail(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, res.error, { json: ctx.flags.json });
      }
      succeed(res.data, res.data.markdown || `${res.data.folderName} (${res.data.docCount} docs)`, ctx.flags.json);
    });

  // mount prefs
  addAuthAndFormatOptions(
    configureCmd(
      mountCmd
        .command('prefs')
        .description('Configure inheritUserMounts for an org_unit or project scope'),
    ),
  )
    .requiredOption('--scope <scopeType>', 'Scope: org_unit | project')
    .requiredOption('--scope-id <id>', 'Scope identifier (orgUnitId or projectKey)')
    .requiredOption('--inherit-user-mounts <bool>', 'true or false')
    .action(async (opts: { scope: string; scopeId: string; inheritUserMounts: string }, cmd: Command) => {
      const flags = extractCommonFlags(cmd);
      const rawScope = opts.scope.trim();
      if (rawScope !== KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT && rawScope !== KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, '--scope must be org_unit or project', { json: flags.json });
      }
      const rawBool = opts.inheritUserMounts.trim().toLowerCase();
      if (rawBool !== 'true' && rawBool !== 'false') {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, '--inherit-user-mounts must be true or false', { json: flags.json });
      }
      const ctx = await acquireCreds(cmd);
      if (!ctx) return;
      const res = await setKnowledgeScopePrefsClient(toMountCreds(ctx.creds), {
        scopeType: rawScope as KnowledgeMountScopeType,
        scopeId: opts.scopeId.trim(),
        inheritUserMounts: rawBool === 'true',
      });
      if (!res.ok) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, res.error, { json: ctx.flags.json });
      }
      succeed(res.data, `Updated ${rawScope}:${opts.scopeId.trim()} inheritUserMounts=${rawBool}`, ctx.flags.json);
    });
}
