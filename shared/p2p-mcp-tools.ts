import { getP2pMode, isValidP2pComboPipeline } from './p2p-modes.js';

export const P2P_MCP_TOOLS = {
  START: 'p2p_start',
  STATUS: 'p2p_status',
  LIST: 'p2p_list',
  CANCEL: 'p2p_cancel',
} as const;

export const P2P_MCP_TOOL_NAME_LIST = [
  P2P_MCP_TOOLS.START,
  P2P_MCP_TOOLS.STATUS,
  P2P_MCP_TOOLS.LIST,
  P2P_MCP_TOOLS.CANCEL,
] as const;

export type P2pMcpToolName = (typeof P2P_MCP_TOOL_NAME_LIST)[number];

export const P2P_DAEMON_RPC_PATH = '/p2p/tool' as const;

export const P2P_DAEMON_TOOL_NAMES = P2P_MCP_TOOL_NAME_LIST;

const P2P_DAEMON_TOOL_NAME_SET: ReadonlySet<string> = new Set(P2P_DAEMON_TOOL_NAMES);

export function isP2pDaemonToolName(value: unknown): value is P2pMcpToolName {
  return typeof value === 'string' && P2P_DAEMON_TOOL_NAME_SET.has(value);
}

export const P2P_MCP_LIMITS = Object.freeze({
  MAX_ROUNDS: 5,
  MAX_TARGETS: 5,
  AUTO_TARGET_CAP: 3,
  MAX_USER_TEXT_CHARS: 20_000,
  MAX_CONTEXT_SUMMARY_CHARS: 50_000,
  MAX_PRIOR_FILE_CHARS: 1024,
  MAX_LIST_LIMIT: 50,
  DEFAULT_LIST_LIMIT: 10,
  DEFAULT_MODE: 'audit',
});

export function isValidP2pMcpMode(mode: string): boolean {
  const trimmed = mode.trim();
  if (!trimmed) return false;
  return Boolean(getP2pMode(trimmed)) || isValidP2pComboPipeline(trimmed);
}
