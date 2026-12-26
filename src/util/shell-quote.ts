import type { RemoteExecShell } from '../../shared/remote-exec.js';

/** Quote `value` as one POSIX shell word (single quotes; an embedded `'` becomes `'\''`). */
export function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/** Quote one literal CLI argument for the target platform shell so special characters cannot expand or split. */
export function quoteShellArg(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    const escaped = value
      .replace(/(\\*)"/g, '$1$1\\"')
      .replace(/(\\+)$/, '$1$1')
      .replace(/%/g, '%%');
    return `"${escaped}"`;
  }
  return shellQuote(value);
}

/**
 * Format positional command tokens for the target remote-exec shell.
 * - Single token (e.g. `"ls -la | wc -l"`): kept verbatim as shell script text.
 * - Multiple tokens (e.g. `['grep', '-rn', 'two words', '']`): quoted per target
 *   shell so argv boundaries (spaces, empty strings, quotes, metacharacters) are preserved.
 */
export function formatRemoteCommandForShell(
  parts: readonly string[],
  shell: RemoteExecShell,
): string {
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0]!;

  if (shell === 'powershell') {
    const quotePs = (value: string): string => `'${value.replace(/'/g, "''")}'`;
    const formatPsArg = (value: string): string => (
      /^[A-Za-z0-9_./:=,@+-]+$/.test(value) ? value : quotePs(value)
    );
    const cmd0 = parts[0]!;
    const head = /^[A-Za-z0-9_.-]+$/.test(cmd0) ? cmd0 : `& ${quotePs(cmd0)}`;
    const tail = parts.slice(1).map(formatPsArg);
    return [head, ...tail].join(' ');
  }

  if (shell === 'cmd') {
    return parts
      .map((part) => (/^[A-Za-z0-9_./:=,@+-]+$/.test(part) ? part : quoteShellArg(part, 'win32')))
      .join(' ');
  }

  // POSIX sh / bash
  return parts
    .map((part) => (/^[A-Za-z0-9_./:=,@%+-]+$/.test(part) ? part : shellQuote(part)))
    .join(' ');
}
