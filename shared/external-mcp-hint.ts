import type {
  RemoteMcpExtensionCatalogResponse,
  RemoteMcpToolTargetMachine,
} from './mcp-extensions.js';
import { stripNonWhitespaceControlChars } from './text-sanitize.js';

export const EXTERNAL_MCP_EXTENSIONS_TAG = 'external-mcp-extensions' as const;
export const STARTUP_EXTERNAL_MCP_EXTENSIONS_HEADER = '# External MCP extensions (discover on demand)';
export const EXTERNAL_MCP_UNGROUPED_GROUP_ID = 'remote-extensions';

export const EXTERNAL_MCP_HINT_MAX_GROUPS = 16;
export const EXTERNAL_MCP_HINT_MAX_MACHINES_PER_GROUP = 8;
export const EXTERNAL_MCP_PREVIEW_MAX_TOOLS_PER_GROUP = 8;
export const EXTERNAL_MCP_HINT_MAX_SUMMARY_CHARS = 120;
export const EXTERNAL_MCP_HINT_MAX_LABEL_CHARS = 64;
export const EXTERNAL_MCP_HINT_MAX_CHARS = 3_200;
export const EXTERNAL_MCP_HINT_CACHE_TTL_MS = 30_000;
export const EXTERNAL_MCP_HINT_FETCH_TIMEOUT_MS = 1_500;
export const EXTERNAL_MCP_HINT_EMPTY_FINGERPRINT_SENTINEL = '__empty__';

export interface ExternalMcpExtensionsHintMachine {
  serverId: string;
  nodeId?: string;
  name?: string;
  sourceId?: string;
}

export interface ExternalMcpExtensionsHintGroup {
  id: string;
  summary: string;
  toolCount: number;
  aliases?: string[];
  targetMachines: ExternalMcpExtensionsHintMachine[];
  serverHosted?: boolean;
  /** True when targetMachines was truncated at EXTERNAL_MCP_HINT_MAX_MACHINES_PER_GROUP. */
  machinesTruncated?: boolean;
  totalMachines?: number;
}

export interface ExternalMcpExtensionsHintCatalog {
  groups: ExternalMcpExtensionsHintGroup[];
  totalGroups: number;
  totalTools: number;
  truncated: boolean;
}

export interface ExternalMcpExtensionsHintBinding {
  actorKind: 'owner' | 'participant';
  authorityDigest: string;
  epoch?: string;
}

const EXTERNAL_MCP_HINT_FOOTER =
  'Activate via mcp_tool_search({ query: "group:<id>" }) (in lazy call_mcp_tool hosts when mcp_tool_search is listed in <mcp_servers>, invoke call_mcp_tool with ToolName="mcp_tool_search").';

const EXTERNAL_MCP_HINT_REVOCATION_TEXT =
  'Catalog update: previously available external MCP extension groups are now empty or inaccessible. Ignore earlier <external-mcp-extensions> entries from prior turns.';

const EXTERNAL_MCP_HINT_SUPERSEDE_TEXT =
  'Catalog update: this list supersedes any earlier <external-mcp-extensions> catalog in prior turns.';

export function normalizeExternalMcpGroupId(rawGroupId?: string | null): string {
  const trimmed = typeof rawGroupId === 'string' ? rawGroupId.trim() : '';
  return trimmed || EXTERNAL_MCP_UNGROUPED_GROUP_ID;
}

export function sanitizeExternalMcpHintText(raw: string | undefined, maxChars: number): string {
  if (!raw || maxChars <= 0) return '';
  return stripNonWhitespaceControlChars(raw)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[<>[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

function normalizeHintMachine(target: RemoteMcpToolTargetMachine): ExternalMcpExtensionsHintMachine | null {
  const serverId = sanitizeExternalMcpHintText(target.serverId, EXTERNAL_MCP_HINT_MAX_LABEL_CHARS);
  if (!serverId) return null;
  const nodeId = sanitizeExternalMcpHintText(target.nodeId, EXTERNAL_MCP_HINT_MAX_LABEL_CHARS);
  const name = sanitizeExternalMcpHintText(target.name, EXTERNAL_MCP_HINT_MAX_LABEL_CHARS);
  const sourceId = sanitizeExternalMcpHintText(target.sourceId, EXTERNAL_MCP_HINT_MAX_LABEL_CHARS);
  return {
    serverId,
    ...(nodeId ? { nodeId } : {}),
    ...(name ? { name } : {}),
    ...(sourceId ? { sourceId } : {}),
  };
}

function compareHintMachines(a: ExternalMcpExtensionsHintMachine, b: ExternalMcpExtensionsHintMachine): number {
  return (a.name ?? a.nodeId ?? a.serverId).localeCompare(b.name ?? b.nodeId ?? b.serverId)
    || (a.nodeId ?? '').localeCompare(b.nodeId ?? '')
    || a.serverId.localeCompare(b.serverId)
    || (a.sourceId ?? '').localeCompare(b.sourceId ?? '');
}

export function buildExternalMcpExtensionsHintCatalog(
  rawCatalog: RemoteMcpExtensionCatalogResponse,
): ExternalMcpExtensionsHintCatalog {
  const groupsMeta = new Map(
    (Array.isArray(rawCatalog.groups) ? rawCatalog.groups : [])
      .filter((group) => group && typeof group.id === 'string' && group.id.trim().length > 0)
      .map((group) => [group.id.trim(), group]),
  );

  interface GroupAccumulator {
    id: string;
    summary: string;
    aliases: string[];
    aliasSeen: Set<string>;
    toolNames: Set<string>;
    machines: Map<string, ExternalMcpExtensionsHintMachine>;
    serverHosted: boolean;
  }

  const accById = new Map<string, GroupAccumulator>();
  const allToolNames = new Set<string>();

  for (const tool of Array.isArray(rawCatalog.tools) ? rawCatalog.tools : []) {
    if (!tool || typeof tool.name !== 'string') continue;
    const toolName = tool.name.trim();
    if (!toolName) continue;
    allToolNames.add(toolName);

    const groupId = normalizeExternalMcpGroupId(tool.groupId);
    const declared = groupsMeta.get(groupId);
    let acc = accById.get(groupId);
    if (!acc) {
      const rawSummary = declared?.summary || tool.groupSummary || `Remote MCP extension group: ${groupId}`;
      acc = {
        id: groupId,
        summary: sanitizeExternalMcpHintText(rawSummary, EXTERNAL_MCP_HINT_MAX_SUMMARY_CHARS)
          || `Remote MCP extension group: ${sanitizeExternalMcpHintText(groupId, EXTERNAL_MCP_HINT_MAX_LABEL_CHARS)}`,
        aliases: [],
        aliasSeen: new Set(),
        toolNames: new Set(),
        machines: new Map(),
        serverHosted: false,
      };
      accById.set(groupId, acc);
    }
    acc.toolNames.add(toolName);

    for (const rawAlias of [...(declared?.aliases ?? []), ...(tool.groupAliases ?? [])]) {
      if (typeof rawAlias !== 'string') continue;
      const cleaned = sanitizeExternalMcpHintText(rawAlias, EXTERNAL_MCP_HINT_MAX_LABEL_CHARS);
      if (!cleaned) continue;
      const lower = cleaned.toLowerCase();
      if (!acc.aliasSeen.has(lower) && acc.aliases.length < 6) {
        acc.aliasSeen.add(lower);
        acc.aliases.push(cleaned);
      }
    }

    const targets = Array.isArray(tool.targetMachines) ? tool.targetMachines : [];
    if (targets.length === 0) {
      acc.serverHosted = true;
    } else {
      for (const rawTarget of targets) {
        if (!rawTarget || typeof rawTarget !== 'object') continue;
        const normalized = normalizeHintMachine(rawTarget);
        if (!normalized) continue;
        const key = `${normalized.serverId}|${normalized.nodeId ?? ''}|${normalized.sourceId ?? ''}`;
        if (!acc.machines.has(key)) {
          acc.machines.set(key, normalized);
        }
      }
    }
  }

  const sortedIds = [...accById.keys()].sort((a, b) => a.localeCompare(b));
  const totalGroups = sortedIds.length;
  const groups: ExternalMcpExtensionsHintGroup[] = [];
  let truncated = totalGroups > EXTERNAL_MCP_HINT_MAX_GROUPS;

  for (const groupId of sortedIds.slice(0, EXTERNAL_MCP_HINT_MAX_GROUPS)) {
    const acc = accById.get(groupId)!;
    const sortedMachines = [...acc.machines.values()].sort(compareHintMachines);
    const machinesTruncated = sortedMachines.length > EXTERNAL_MCP_HINT_MAX_MACHINES_PER_GROUP;
    if (machinesTruncated) truncated = true;
    groups.push({
      id: acc.id,
      summary: acc.summary,
      toolCount: acc.toolNames.size,
      ...(acc.aliases.length > 0 ? { aliases: acc.aliases } : {}),
      targetMachines: sortedMachines.slice(0, EXTERNAL_MCP_HINT_MAX_MACHINES_PER_GROUP),
      ...(acc.serverHosted ? { serverHosted: true } : {}),
      ...(machinesTruncated ? { machinesTruncated: true, totalMachines: sortedMachines.length } : {}),
    });
  }

  return {
    groups,
    totalGroups,
    totalTools: allToolNames.size,
    truncated,
  };
}

function formatHostTarget(machine: ExternalMcpExtensionsHintMachine): string {
  const canonicalId = machine.nodeId ?? machine.serverId;
  if (machine.name && machine.name !== canonicalId) {
    return `${machine.name} (${canonicalId})`;
  }
  return canonicalId;
}

function formatExternalMcpGroupLine(group: ExternalMcpExtensionsHintGroup, summaryOverride?: string): string {
  const safeId = sanitizeExternalMcpHintText(group.id, EXTERNAL_MCP_HINT_MAX_LABEL_CHARS) || EXTERNAL_MCP_UNGROUPED_GROUP_ID;
  const countLabel = `${group.toolCount} tool${group.toolCount === 1 ? '' : 's'}`;
  const hostParts: string[] = [];
  if (group.serverHosted) hostParts.push('[server]');
  for (const machine of group.targetMachines.slice(0, EXTERNAL_MCP_HINT_MAX_MACHINES_PER_GROUP)) {
    hostParts.push(formatHostTarget(machine));
  }
  const omittedMachines = group.machinesTruncated && typeof group.totalMachines === 'number'
    ? Math.max(0, group.totalMachines - Math.min(group.targetMachines.length, EXTERNAL_MCP_HINT_MAX_MACHINES_PER_GROUP))
    : 0;
  const hostsText = hostParts.length > 0
    ? `${hostParts.join(', ')}${omittedMachines > 0 ? `, +${omittedMachines} more` : ''}`
    : '[server]';
  const summary = summaryOverride !== undefined
    ? sanitizeExternalMcpHintText(summaryOverride, EXTERNAL_MCP_HINT_MAX_SUMMARY_CHARS)
    : sanitizeExternalMcpHintText(group.summary, EXTERNAL_MCP_HINT_MAX_SUMMARY_CHARS);
  return `- group:${safeId} (${countLabel}) on ${hostsText}${summary ? `: ${summary}` : ''}`;
}

function renderEnvelope(lines: readonly string[], options?: { replacePrevious?: boolean; empty?: boolean }): string {
  const notice = options?.replacePrevious
    ? (options.empty ? EXTERNAL_MCP_HINT_REVOCATION_TEXT : EXTERNAL_MCP_HINT_SUPERSEDE_TEXT)
    : undefined;
  return [
    STARTUP_EXTERNAL_MCP_EXTENSIONS_HEADER,
    `<${EXTERNAL_MCP_EXTENSIONS_TAG} advisory="true">`,
    ...(notice ? [notice] : []),
    ...lines,
    ...(options?.empty ? [] : [EXTERNAL_MCP_HINT_FOOTER]),
    `</${EXTERNAL_MCP_EXTENSIONS_TAG}>`,
  ].join('\n');
}

export function buildExternalMcpExtensionsHintText(
  catalog: ExternalMcpExtensionsHintCatalog | null | undefined,
  options?: { replacePrevious?: boolean },
): string {
  if (!catalog) return '';
  const replacePrevious = options?.replacePrevious === true;
  if (!Array.isArray(catalog.groups) || catalog.groups.length === 0) {
    return replacePrevious ? renderEnvelope([], { replacePrevious: true, empty: true }) : '';
  }

  const keptLines: string[] = [];
  const totalGroups = Math.max(catalog.totalGroups, catalog.groups.length);
  const moreLineFor = (omittedCount: number): string => (
    omittedCount > 0
      ? `(+${omittedCount} more group${omittedCount === 1 ? '' : 's'}; search "extensions" via mcp_tool_search)`
      : ''
  );

  for (let i = 0; i < catalog.groups.length; i += 1) {
    const group = catalog.groups[i]!;
    const line = formatExternalMcpGroupLine(group);
    const remaining = Math.max(0, totalGroups - (keptLines.length + 1));
    const candidateLines = remaining > 0 ? [...keptLines, line, moreLineFor(remaining)] : [...keptLines, line];
    const candidateText = renderEnvelope(candidateLines, { replacePrevious });
    if (candidateText.length <= EXTERNAL_MCP_HINT_MAX_CHARS) {
      keptLines.push(line);
      continue;
    }
    if (keptLines.length === 0) {
      const minimalLine = formatExternalMcpGroupLine(group, '');
      const minimalOmitted = Math.max(0, totalGroups - 1);
      const minimalLines = minimalOmitted > 0 ? [minimalLine, moreLineFor(minimalOmitted)] : [minimalLine];
      keptLines.push(...minimalLines);
      return renderEnvelope(keptLines, { replacePrevious }).slice(0, EXTERNAL_MCP_HINT_MAX_CHARS);
    }
    break;
  }

  const omitted = Math.max(0, totalGroups - keptLines.length);
  if (omitted > 0) {
    const moreLine = moreLineFor(omitted);
    while (keptLines.length > 0 && renderEnvelope([...keptLines, moreLine], { replacePrevious }).length > EXTERNAL_MCP_HINT_MAX_CHARS) {
      keptLines.pop();
    }
    const finalOmitted = Math.max(0, totalGroups - keptLines.length);
    if (finalOmitted > 0) {
      keptLines.push(moreLineFor(finalOmitted));
    }
  }

  return renderEnvelope(keptLines, { replacePrevious });
}
