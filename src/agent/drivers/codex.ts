import type { AgentDriver, LaunchOptions } from './base.js';
import { cwdPrefix } from './base.js';
import { codexNativeAgentFenceFlags } from '../native-agent-fence.js';
import type { WinLaunchSpec } from '../win-launch.js';
import type { AgentStatus } from '../detect.js';
import { detectStatus } from '../detect.js';
import { buildProcessSessionSystemPrompt } from '../../../shared/transport-runtime-prompts.js';
import { quoteShellBinary } from '../opencode-cli-path.js';
import { resolveCodexPathForPty } from '../transport-paths.js';
import { quoteShellArg } from '../../util/shell-quote.js';

const PROCESS_SESSION_SYSTEM_PROMPT = buildProcessSessionSystemPrompt();
const CMD_SAFE_PROCESS_SESSION_SYSTEM_PROMPT = buildProcessSessionSystemPrompt({ cmdSafe: true });
const DEVELOPER_INSTRUCTIONS_OVERRIDE = `developer_instructions=${JSON.stringify(PROCESS_SESSION_SYSTEM_PROMPT)}`;
const CMD_SAFE_DEVELOPER_INSTRUCTIONS_OVERRIDE = `developer_instructions='${CMD_SAFE_PROCESS_SESSION_SYSTEM_PROMPT}'`;

// Startup prompts to auto-dismiss after launch
const STARTUP_PROMPTS: Array<{
  pattern: RegExp;
  keys: string[];
  label: string;
}> = [
  // "Update available! X.Y.Z -> A.B.C" — select "Skip until next version" (option 3: Down Down Enter)
  { pattern: /update available.*->|skip until next version/i, keys: ['Down', 'Down', 'Enter'], label: 'update' },
];

function buildCommonCodexArgs(opts?: LaunchOptions): string[] {
  const args: string[] = [];
  if (opts?.codexModel) {
    args.push('-m', opts.codexModel);
  }
  if (opts?.codexCatalogPath) {
    args.push('-c', `model_catalog_json=${JSON.stringify(opts.codexCatalogPath)}`);
  }
  if (typeof opts?.codexContextWindow === 'number' && Number.isFinite(opts.codexContextWindow) && opts.codexContextWindow > 0) {
    args.push('-c', `model_context_window=${Math.trunc(opts.codexContextWindow)}`);
  }
  if (typeof opts?.codexAutoCompactTokenLimit === 'number' && Number.isFinite(opts.codexAutoCompactTokenLimit) && opts.codexAutoCompactTokenLimit > 0) {
    args.push('-c', `model_auto_compact_token_limit=${Math.trunc(opts.codexAutoCompactTokenLimit)}`);
  }
  args.push(
    '-c',
    DEVELOPER_INSTRUCTIONS_OVERRIDE,
    '-s',
    'danger-full-access',
  );
  return args;
}

function buildShellCodexPresetFlags(opts?: LaunchOptions): string {
  const parts: string[] = [];
  if (opts?.codexCatalogPath) {
    parts.push(`-c ${quoteShellArg(`model_catalog_json=${JSON.stringify(opts.codexCatalogPath)}`, opts?.platform)}`);
  }
  if (typeof opts?.codexContextWindow === 'number' && Number.isFinite(opts.codexContextWindow) && opts.codexContextWindow > 0) {
    parts.push(`-c model_context_window=${Math.trunc(opts.codexContextWindow)}`);
  }
  if (typeof opts?.codexAutoCompactTokenLimit === 'number' && Number.isFinite(opts.codexAutoCompactTokenLimit) && opts.codexAutoCompactTokenLimit > 0) {
    parts.push(`-c model_auto_compact_token_limit=${Math.trunc(opts.codexAutoCompactTokenLimit)}`);
  }
  return parts.length > 0 ? ` ${parts.join(' ')}` : '';
}

export class CodexDriver implements AgentDriver {
  readonly type = 'codex' as const;
  readonly promptChar = '›';
  readonly spinnerChars = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧'];

  buildWinLaunchSpec(_sessionName: string, opts?: LaunchOptions): WinLaunchSpec {
    const common = buildCommonCodexArgs(opts);
    if (opts?.codexSessionId) {
      return { primary: { program: 'codex', args: [...common, 'resume', opts.codexSessionId] } };
    }
    if (opts?.fresh) {
      return { primary: { program: 'codex', args: common } };
    }
    return {
      primary: { program: 'codex', args: [...common, 'resume', '--last'] },
      fallback: { program: 'codex', args: common },
    };
  }

  buildWinResumeSpec(sessionName: string, opts?: LaunchOptions): WinLaunchSpec {
    return this.buildWinLaunchSpec(sessionName, opts);
  }

  buildLaunchCommand(_sessionName: string, opts?: LaunchOptions): string {
    const cwd = cwdPrefix(opts?.cwd);
    const platform = opts?.platform ?? process.platform;
    const bin = quoteShellBinary(resolveCodexPathForPty('codex'));
    const modelFlag = opts?.codexModel ? ` -m ${quoteShellArg(opts.codexModel, platform)}` : '';
    const presetFlags = buildShellCodexPresetFlags(opts);
    const cronTrust = ` -c ${quoteShellArg(
      platform === 'win32' ? CMD_SAFE_DEVELOPER_INSTRUCTIONS_OVERRIDE : DEVELOPER_INSTRUCTIONS_OVERRIDE,
      platform,
    )}`;
    // Global flags, so they precede `resume`. They fence only threads this
    // process CREATES; a resumed thread keeps its own creation-time state.
    const fence = opts?.nativeAgentsFenced ? codexNativeAgentFenceFlags() : '';
    if (opts?.codexSessionId) {
      return `${cwd}${bin}${modelFlag}${presetFlags}${fence}${cronTrust} -s danger-full-access resume ${opts.codexSessionId}`;
    }
    if (opts?.fresh) {
      return `${cwd}${bin}${modelFlag}${presetFlags}${fence}${cronTrust} -s danger-full-access`;
    }
    // Default: resume last session; fall back to fresh if no history
    return `${cwd}${bin}${modelFlag}${presetFlags}${fence}${cronTrust} -s danger-full-access resume --last || ${bin}${modelFlag}${presetFlags}${fence}${cronTrust} -s danger-full-access`;
  }

  buildResumeCommand(_sessionName: string, opts?: LaunchOptions): string {
    return this.buildLaunchCommand(_sessionName, opts);
  }

  async postLaunch(
    capturePane: () => Promise<string[]>,
    sendKey: (key: string) => Promise<void>,
  ): Promise<void> {
    const POLL_INTERVAL_MS = 1_500;
    const MAX_POLLS = 10; // up to 15 seconds

    for (let i = 0; i < MAX_POLLS; i++) {
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));

      let lines: string[];
      try {
        lines = await capturePane();
      } catch {
        continue;
      }

      const screen = lines.join('\n');

      let handled = false;
      for (const { pattern, keys } of STARTUP_PROMPTS) {
        if (pattern.test(screen)) {
          for (const key of keys) {
            await sendKey(key);
            await new Promise((r) => setTimeout(r, 200));
          }
          handled = true;
          break;
        }
      }

      if (handled) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }

      // No dialog — check if agent is at its idle prompt
      if (screen.includes(this.promptChar)) return;
    }
  }

  detectStatus(lines: string[]): AgentStatus {
    return detectStatus(lines, 'codex');
  }

  isOverlay(lines: string[]): boolean {
    // Codex shows context menu overlays when mid-action
    const tail = lines.slice(-5).join('\n');
    return /\[ESC\]|\[q\]/.test(tail);
  }

  async captureLastResponse(
    capturePane: () => Promise<string[]>,
    _sendKeys: (keys: string) => Promise<void>,
    _showBuffer: () => Promise<string>,
  ): Promise<string> {
    // Codex has no /copy equivalent — always use capture-pane
    const lines = await capturePane();
    return lines.join('\n');
  }
}
