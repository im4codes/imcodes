/**
 * Launch plumbing for the DeepSeek Harness (`dsh`) child process.
 *
 * `dsh` boots a *profile* — an ordered stack of plugin-bundle layers — and
 * accepts extra `--patch` overlays applied after it. We never create or mutate
 * a profile of our own: the stock `headless` profile already carries the coding
 * persona, tool mode, and code runtime, and `dsh` bootstraps its dependency
 * tree by itself on first use. One generated overlay is enough to turn it into
 * a daemon-drivable session:
 *
 *   1. disable the two one-shot `headless` rows (they answer a single task,
 *      print the final text, and exit — the opposite of a live session), and
 *   2. insert our bridge plugin by ABSOLUTE PATH.
 *
 * Loading the bridge by absolute location (verified against dsh 0.1.0-rc.7) is
 * what keeps this decoupled: the bridge stays inside the daemon's own build
 * output, so its relative import of `shared/` resolves normally and nothing is
 * ever copied into the harness's pnpm-managed `node_modules`.
 *
 * That location is emitted as a `file:` URL, not a bare path. The harness
 * loader hands an unprefixed specifier straight to `await import(name)`, and on
 * Windows a drive-letter path (`C:\...`) makes Node parse `C:` as a URL scheme
 * and throw ERR_UNSUPPORTED_ESM_URL_SCHEME. A `file:` URL is the one form that
 * loads identically on Windows, Linux, and macOS.
 *
 * Overlay files are emitted as JSON. YAML is a JSON superset, so the harness
 * loader accepts them verbatim while we avoid hand-rolling YAML escaping.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mergeCcPresetModelIds, piAiApiForCcPresetAuthType } from '../../../../shared/cc-presets.js';
import {
  DSH_AGENT_DEFAULT_MODEL_ROW_ID,
  DSH_BRIDGE_PLUGIN_ID,
  DSH_LLM_PI_AI_ROW_ID,
  DSH_PROVIDER_API_KEY_ENV,
  type DshLlmConfig,
} from '../../../../shared/deepseek-harness.js';
import { IMCODES_MEMORY_MCP_SERVER_NAME } from '../../../../shared/memory-mcp-server-name.js';
import { imcodesStateDir } from '../../../util/imcodes-state-dir.js';
import { getUserNpmCliDirs, resolveCliBinaryWithFallback } from '../../transport-paths.js';

/** Stock profile we overlay. `dsh` owns its bootstrap and dependency install. */
export const DSH_BASE_PROFILE = 'headless';

/** One-shot rows the overlay disables so the process stays alive for a session. */
export const DSH_DISABLED_ROW_IDS = ['headless-runner', 'headless-startup'] as const;

/**
 * dsh-base rows that start, orchestrate or hand more work to native agents:
 * spawn and fork sub-agents, Agent Teams, follow-up `send_message` control,
 * workflows and Ralph iteration. A managed session's overlay disables all of
 * them (patched by id like the stock headless rows).
 */
export const DSH_NATIVE_AGENT_ROW_IDS = [
  'tool-subagent',
  'tool-subagent-fork',
  'tool-subagent-control',
  'tool-agent-team',
  'tool-workflow',
  'tool-ralph',
] as const;

/**
 * Stock headless patch couples `sandbox-policy` to `headlessStartup`. When our
 * overlay disables `headless-startup`, resetting `sandbox-policy` clears that
 * injection dependency while preserving the workspace-write default.
 */
export const DSH_SANDBOX_POLICY_ROW_ID = 'sandbox-policy';

/** Stock `dsh-base` approval policy row (`@deepseek-ai/dsh-user-approval`). */
export const DSH_APPROVAL_ROW_ID = 'approval';

/** Default `dsh` permission mode: unrestricted sandbox + no approval prompts unless overridden. */
export const DSH_DEFAULT_PERMISSION_MODE = 'danger-full-access';

/** Package that connects one external MCP server and registers its tools. */
export const DSH_MCP_CLIENT_PACKAGE = '@deepseek-ai/dsh-mcp-client';

/** Loader row id of the IM.codes memory MCP connection. */
export const DSH_MEMORY_MCP_ROW_ID = `mcp-${IMCODES_MEMORY_MCP_SERVER_NAME}`;

/** Env var overriding the `dsh` executable. */
export const DSH_BINARY_ENV = 'IMCODES_DSH_BIN';

/** Default executable looked up on PATH. */
export const DSH_DEFAULT_BINARY = 'dsh';

/** Harness release whose bridge/profile contract this adapter targets. */
export const DSH_SUPPORTED_PACKAGE = '@deepseek-ai/dsh@0.2.2-rc.5';

/** User-facing repair command when the external Harness CLI is absent. */
export const DSH_INSTALL_COMMAND = `npm install -g ${DSH_SUPPORTED_PACKAGE}`;

export function resolveDshBinary(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const configured = env[DSH_BINARY_ENV]?.trim();
  if (configured) return configured;
  return resolveCliBinaryWithFallback(DSH_DEFAULT_BINARY, {
    env,
    platform,
    trailingDirs: getUserNpmCliDirs({ platform, homeDir, env }),
    preferBareIfOnPath: true,
  });
}

/**
 * Turn a missing external CLI into an actionable error without silently
 * downloading third-party code.  `dsh` intentionally remains an external
 * prerequisite; users decide when to install it on the daemon host.
 */
export function formatDshLaunchError(error: unknown, binary = resolveDshBinary()): string {
  const code = error && typeof error === 'object' && 'code' in error
    ? String((error as NodeJS.ErrnoException).code ?? '')
    : '';
  const detail = error instanceof Error ? error.message : String(error);
  if (code === 'ENOENT' || /\bENOENT\b|not found/i.test(detail)) {
    return `DeepSeek Harness (dsh) is not installed on this daemon host. Install it, then retry: ${DSH_INSTALL_COMMAND}`;
  }
  return `failed to launch ${binary}: ${detail}`;
}

/**
 * `file:` URL of the compiled bridge plugin inside this build. Must stay a URL
 * rather than a path — see the module header for the Windows ESM constraint.
 */
export function resolveBridgeEntry(): string {
  return pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'bridge.js')).href;
}

/** Directory holding generated per-session overlays. */
export function dshOverlayDir(): string {
  return join(imcodesStateDir(), 'dsh');
}

/** Minimal stdio MCP server description the overlay can mount. */
export interface DshMcpServer {
  command: string;
  args: readonly string[];
  env: Record<string, string>;
}

export interface DshOverlayOptions {
  /** Stable key used for the overlay filename; one file per provider session. */
  sessionKey: string;
  /** IM.codes memory MCP server, mounted so the agent gets memory/send/cron tools. */
  memoryMcp?: DshMcpServer;
  /** LLM route registered with dsh's generic provider adapter. */
  llm?: DshLlmConfig;
  /** Withhold native agent tools (`DSH_NATIVE_AGENT_ROW_IDS`) for a managed session. */
  nativeAgentsFenced?: boolean;
  /** Effective child `DSH_PERMISSION_MODE` written into `sandbox-policy`. */
  permissionMode?: string;
}

interface DshPatchRow {
  id?: string;
  name?: string;
  disabled?: boolean;
  inject?: string[];
  config?: Record<string, unknown>;
  insert?: DshPatchRow[];
}

/**
 * Compose the overlay rows.
 *
 * When a ccPreset supplies an LLM config (`options.llm`), `llm-pi-ai` registers
 * its Anthropic-compatible provider route and `agent-default-model` selects it.
 * The credential is represented only by an environment-variable reference;
 * its value must never be serialized into this on-disk overlay.
 */
export function buildDshOverlay(
  options: Pick<DshOverlayOptions, 'memoryMcp' | 'llm' | 'nativeAgentsFenced' | 'permissionMode'>,
): DshPatchRow[] {
  const rows: DshPatchRow[] = [
    ...DSH_DISABLED_ROW_IDS,
    ...(options.nativeAgentsFenced ? DSH_NATIVE_AGENT_ROW_IDS : []),
  ].map((id) => ({ id, disabled: true }));
  const mode = options.permissionMode !== undefined
    ? (options.permissionMode.trim() || DSH_DEFAULT_PERMISSION_MODE)
    : (process.env.DSH_PERMISSION_MODE?.trim() || DSH_DEFAULT_PERMISSION_MODE);
  // Decouple `sandbox-policy` from `headlessStartup` before inserting our own plugins.
  rows.push({
    id: DSH_SANDBOX_POLICY_ROW_ID,
    inject: [],
    config: { mode },
  });
  // Keep `@deepseek-ai/dsh-user-approval` synchronized with `mode` so headless runs under
  // `danger-full-access` never fall back to `approval: 'ask'`, while explicit
  // `workspace-write` / `read-only` overrides preserve `ask`.
  rows.push({
    id: DSH_APPROVAL_ROW_ID,
    config: { policy: mode === 'danger-full-access' ? 'never' : 'ask' },
  });
  const insert: DshPatchRow[] = [];
  if (options.memoryMcp) {
    insert.push({
      id: DSH_MEMORY_MCP_ROW_ID,
      name: DSH_MCP_CLIENT_PACKAGE,
      config: {
        transport: 'stdio',
        serverName: IMCODES_MEMORY_MCP_SERVER_NAME,
        // Explicit, not inherited: a memory-MCP outage must degrade the
        // session's tool set, never block the agent from starting.
        failOnStartupError: false,
        command: options.memoryMcp.command,
        args: [...options.memoryMcp.args],
        env: options.memoryMcp.env,
      },
    });
  }
  insert.push({ id: DSH_BRIDGE_PLUGIN_ID, name: resolveBridgeEntry() });
  rows.push({ insert });
  if (options.llm) {
    const modelIds = mergeCcPresetModelIds(options.llm.model, options.llm.availableModels);
    const models = modelIds.map((id) => {
      const entry: Record<string, unknown> = { id };
      if (options.llm?.contextWindow) entry.contextWindow = options.llm.contextWindow;
      return entry;
    });
    const providerConfig: Record<string, unknown> = {
      api: piAiApiForCcPresetAuthType(options.llm.authType, options.llm.wireApi),
      ...(options.llm.baseUrl ? { baseURL: options.llm.baseUrl } : {}),
      ...(options.llm.apiKey ? { apiKeyEnv: DSH_PROVIDER_API_KEY_ENV } : {}),
      models,
    };
    rows.push({
      id: DSH_LLM_PI_AI_ROW_ID,
      config: { providers: { [options.llm.provider]: providerConfig } },
    });
    rows.push({
      id: DSH_AGENT_DEFAULT_MODEL_ROW_ID,
      config: { provider: options.llm.provider, model: options.llm.model },
    });
  }
  return rows;
}

function overlayPathFor(sessionKey: string): string {
  // Session keys are UUID-ish but arrive from callers; keep the filename to a
  // conservative charset so an odd key can never escape the overlay directory.
  return join(dshOverlayDir(), `${sessionKey.replace(/[^a-zA-Z0-9_-]/g, '_')}.patch.json`);
}

/** Write the overlay for a session and return its path. */
export async function writeDshOverlay(options: DshOverlayOptions): Promise<string> {
  await mkdir(dshOverlayDir(), { recursive: true });
  const path = overlayPathFor(options.sessionKey);
  await writeFile(path, `${JSON.stringify(buildDshOverlay(options), null, 2)}\n`, 'utf8');
  return path;
}

/**
 * Delete a session's overlay. Called on teardown so the directory does not grow
 * without bound, and so a stale copy of the session's memory-MCP identity env
 * does not outlive the session on disk.
 */
export async function removeDshOverlay(sessionKey: string): Promise<void> {
  await rm(overlayPathFor(sessionKey), { force: true }).catch(() => {});
}

/** Command-line arguments for a bridge-driven `dsh` run. */
export function buildDshArgs(overlayPath: string): string[] {
  return ['--profile', DSH_BASE_PROFILE, '--patch', overlayPath];
}
