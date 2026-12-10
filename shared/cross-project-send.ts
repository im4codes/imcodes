/**
 * Explicit cross-project override (`force=true` / `--force`) for inter-agent
 * messaging (`send_message`, `send_im_message`, `imcodes send`, hook `/send` &
 * `/send-command`). Cross-project sends stay blocked by default; the rejection
 * tells the caller about `--force` / `force=true` and reminds them it should
 * only be used with a sufficient reason. No separate `reason` parameter is
 * accepted or validated.
 */

export const CROSS_PROJECT_FORCE_FIELD = 'force' as const;
export const CROSS_PROJECT_FORCE_CLI_FLAG = '--force' as const;

export const CROSS_PROJECT_FORCE_DESCRIPTION =
  'Allow sending to an exact live target in another project; use only with a sufficient reason.' as const;

export const CROSS_PROJECT_REJECTION_HINT_MCP =
  'target is outside the caller project; pass force=true only if you have a sufficient reason to send across projects' as const;

export function crossProjectRejectionHintCli(target: string): string {
  return `target "${target}" is outside the caller project; pass --force only if you have a sufficient reason to send across projects`;
}
