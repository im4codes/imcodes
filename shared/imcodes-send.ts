import { MCP_FEATURE_FLAGS_BY_NAME } from './memory-mcp-feature-flags.js';

export const IMCODES_SESSION_ENV = 'IMCODES_SESSION';
export const IMCODES_SESSION_LABEL_ENV = 'IMCODES_SESSION_LABEL';
export const IMCODES_EXTERNAL_CLI_SENDER = '__imcodes_external_cli__';
export const IMCODES_SEND_MCP_DISPATCH_FEATURE_FLAG = MCP_FEATURE_FLAGS_BY_NAME.sendDispatch;
export const IMCODES_SEND_CLI_PREFIX = 'imcodes send';

const SAFE_SHELL_TARGET_RE = /^[A-Za-z0-9_.:-]+$/;

/**
 * Format a copyable `imcodes send <sessionName>` CLI command.
 * Safe canonical session names are emitted verbatim; names with whitespace
 * or shell metacharacters are wrapped in POSIX single quotes.
 */
export function formatImcodesSendCommand(sessionName: string): string {
  const trimmed = sessionName.trim();
  if (!trimmed) return '';
  const target = SAFE_SHELL_TARGET_RE.test(trimmed)
    ? trimmed
    : `'${trimmed.replace(/'/g, `'\\''`)}'`;
  return `${IMCODES_SEND_CLI_PREFIX} ${target}`;
}
