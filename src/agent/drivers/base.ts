import type { AgentStatus, AgentType } from '../detect.js';
import type { WinLaunchSpec } from '../win-launch.js';

export type DeleteBufferFn = () => Promise<void>;

export interface LaunchOptions {
  cwd?: string;
  /** Custom shell/script binary path for `shell` and `script` drivers. */
  shellBin?: string;
  /** When true, start a fresh session without resuming the last conversation. */
  fresh?: boolean;
  /** CC session UUID for --session-id / --resume (CC sub-sessions only) */
  ccSessionId?: string;
  /** Codex session UUID for `codex resume <UUID>`. */
  codexSessionId?: string;
  /** Codex model override — passed as `-m MODEL` flag on launch. */
  codexModel?: string;
  /** Codex BYOK preset context window (for `-c model_context_window=...`). */
  codexContextWindow?: number;
  /** Codex BYOK auto-compact threshold (for `-c model_auto_compact_token_limit=...`). */
  codexAutoCompactTokenLimit?: number;
  /** Path to content-hashed Codex `model_catalog_json` (for `-c model_catalog_json=...`). */
  codexCatalogPath?: string;
  /** Requested model override for Claude CLI `--model <MODEL>`. */
  requestedModel?: string;
  /** OpenCode session ID for `opencode -s <ID>`. */
  opencodeSessionId?: string;
  /** Optional OpenCode CLI resolution overrides (used cleanly in tests). */
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  isElevated?: boolean;
  /**
   * Launch this agent process with native agent tools withheld (an IM.codes
   * managed session). Genuinely unmanaged launches omit it and keep defaults.
   */
  nativeAgentsFenced?: boolean;
}

/** Build a cd prefix for shell commands. Uses Windows syntax on win32. */
export function cwdPrefix(cwd?: string): string {
  if (!cwd) return '';
  if (process.platform === 'win32') return `cd /d "${cwd}" && `;
  return `cd ${JSON.stringify(cwd)} && `;
}

export interface AgentDriver {
  readonly type: AgentType;
  /** Primary idle prompt character(s) */
  readonly promptChar: string;
  /** Spinner characters used while active */
  readonly spinnerChars: string[];

  /** Build the shell command to launch the agent (fresh start). */
  buildLaunchCommand(sessionName: string, opts?: LaunchOptions): string;

  /**
   * Build the shell command to resume the most recent session.
   * Returns null if this agent does not support resume.
   */
  buildResumeCommand(sessionName: string, opts?: LaunchOptions): string | null;

  /** Build direct argv launch spec for ConPTY on Windows (avoids `cmd.exe /c` model parsing). */
  buildWinLaunchSpec?(sessionName: string, opts?: LaunchOptions): WinLaunchSpec;

  /** Build direct argv resume spec for ConPTY on Windows (avoids `cmd.exe /c` model parsing). */
  buildWinResumeSpec?(sessionName: string, opts?: LaunchOptions): WinLaunchSpec;

  /**
   * Detect the current status from captured pane lines.
   * May use agent-specific heuristics on top of the shared detect.ts logic.
   */
  detectStatus(lines: string[]): AgentStatus;

  /**
   * Returns true if the pane is currently showing an overlay (e.g. CC permission dialog,
   * Codex context menu). When true, the agent is not idle.
   */
  isOverlay(lines: string[]): boolean;

  /**
   * Optional: Called after session launch to auto-dismiss startup prompts
   * (trust folder, settings errors, update dialogs, etc.).
   * Should return once the agent is ready (idle prompt visible) or after timeout.
   */
  postLaunch?(
    capturePane: () => Promise<string[]>,
    sendKey: (key: string) => Promise<void>,
  ): Promise<void>;

  /**
   * Capture the last agent response cleanly.
   * CC: send /copy and read tmux buffer. Others: use capture-pane.
   * @param capturePane - function to get current pane lines
   * @param sendKeys - function to send keys to the session
   * @param showBuffer - function to read tmux paste buffer
   */
  /**
   * @param deleteBuffer - optional fn to clear tmux buffer after reading (task 12.15 clipboard cleanup)
   */
  captureLastResponse(
    capturePane: () => Promise<string[]>,
    sendKeys: (keys: string) => Promise<void>,
    showBuffer: () => Promise<string>,
    deleteBuffer?: DeleteBufferFn,
  ): Promise<string>;
}
